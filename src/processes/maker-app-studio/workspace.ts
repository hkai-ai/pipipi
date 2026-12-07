/** 管理单回合的内存文件，用编译通过的快照与冻结基线生成补丁。 */
import type { CompileResult } from "./callbacks.js";

type Files = ReadonlyMap<string, string>;

export function workspaceLimit(files: Files) {
    if (files.size > 32) return "工作区最多容纳 32 个文件";
    let total = 0;
    for (const content of files.values()) {
        const bytes = Buffer.byteLength(content);
        if (bytes > 128 * 1024) return "单文件超过 128 KiB";
        total += bytes;
    }
    if (total > 512 * 1024) return "工作区总量超过 512 KiB";
}

function differs(a: Files, b: Files) {
    return (
        a.size !== b.size ||
        [...a].some(([path, content]) => content !== b.get(path))
    );
}

export class StudioWorkspace {
    private readonly current: Map<string, string>;
    get files(): Files {
        return this.current;
    }
    private rounds = 0;
    private lastGoodWorkspace?: { files: Files; bundleHash: string };

    constructor(
        private readonly baseline: Files,
        private readonly slug: string,
        private readonly maxCompiles: number,
        private readonly compileFiles: (
            files: Record<string, string>,
        ) => Promise<CompileResult>,
    ) {
        this.current = new Map(baseline);
    }

    private editable(path: string) {
        if (path === "maker.app.json") return true;
        // 新源码位于 src/，兼容已有草稿的根级脚本和样式入口。
        const source =
            /^(?:[\p{L}\p{N}_-][\p{L}\p{N}._-]*\/)*[\p{L}\p{N}_-][\p{L}\p{N}._-]*\.(?:[mc]?[jt]s|[jt]sx|css|json)$/u;
        return (
            source.test(path) &&
            !path.split("/").includes("node_modules") &&
            (path.startsWith("src/") ||
                (!path.includes("/") &&
                    !path.endsWith(".json") &&
                    this.baseline.has(path)))
        );
    }

    write(path: string, content: string) {
        if (!this.editable(path))
            return { ok: false, message: "文件路径不在可编辑范围内" };
        if (path === "maker.app.json") {
            try {
                const manifest = JSON.parse(content);
                if (
                    manifest?.slug !== this.slug ||
                    manifest?.vendorVersion !== "v1.1.0"
                )
                    return {
                        ok: false,
                        message: "须保留应用 slug 和 vendorVersion v1.1.0",
                    };
            } catch {
                return { ok: false, message: "应用清单须为有效 JSON" };
            }
        }
        const limit = workspaceLimit(new Map(this.current).set(path, content));
        if (limit) return { ok: false, message: limit };
        this.current.set(path, content);
        return { ok: true };
    }

    delete(path: string) {
        if (path === "maker.app.json" || !this.editable(path))
            return { ok: false, message: "此路径不允许删除" };
        return this.current.delete(path)
            ? { ok: true }
            : { ok: false, message: "文件不存在" };
    }

    async compile() {
        if (this.rounds >= this.maxCompiles)
            return {
                ok: false,
                code: "BUDGET_REACHED",
                instruction: "编译额度已用完，请结束本轮并返回答复。",
            } as const;
        const files = new Map(this.files);
        this.rounds++;
        const result = await this.compileFiles(Object.fromEntries(files));
        if (result.status === "OK")
            this.lastGoodWorkspace = { files, bundleHash: result.bundleHash };
        return result;
    }

    private hasPendingChanges() {
        return differs(
            this.files,
            this.lastGoodWorkspace?.files ?? this.baseline,
        );
    }

    async finish() {
        if (this.rounds < this.maxCompiles && this.hasPendingChanges())
            await this.compile();
    }

    private compiledPatch() {
        const good = this.lastGoodWorkspace;
        if (!good) return {};
        const entries = [...good.files].filter(
            ([path, content]) => this.baseline.get(path) !== content,
        );
        entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        const deleted = [...this.baseline.keys()]
            .filter((path) => !good.files.has(path))
            .sort();
        if (!entries.length && !deleted.length) return {};
        return {
            filePatch: {
                files: Object.fromEntries(entries),
                ...(deleted.length ? { deleteFiles: deleted } : {}),
            },
            lastCompiledBundleHash: good.bundleHash,
        };
    }

    report(notes: string[]) {
        return {
            ...this.compiledPatch(),
            qaReport: {
                compilePassed: Boolean(this.lastGoodWorkspace),
                rounds: this.rounds,
                notes: this.hasPendingChanges()
                    ? [...notes, "已丢弃未通过编译的改动。"]
                    : notes,
            },
        };
    }
}
