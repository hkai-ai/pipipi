import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import {
    AgentExecutionFailure,
    AgentJsonSyntaxError,
} from "../src/agent-runtime/failure.js";
import {
    type PiTooledAgent,
    ToolCallBudgetExceeded,
    type TooledAgentRequest,
} from "../src/agent-runtime/tooled.js";
import { createProcessingApplication } from "../src/api/application.js";
import { recordKnownCost } from "../src/process-runtime/cost.js";
import { createProcessExecutor } from "../src/processes/catalog.js";
import { StudioBudget } from "../src/processes/maker-app-studio/budget.js";
import { StudioCallbacks } from "../src/processes/maker-app-studio/callbacks.js";
import { createStudioRegistration } from "../src/processes/maker-app-studio/registration.js";

const turnId = "cm0123456789abcdefghijklm";
const origin = "https://studio.example";
const secret = "test-only-studio-secret-000000000000";
const request = {
    process: "maker-app-studio-turn",
    version: "v1",
    input: {
        turnId,
        app: { appId: "app1", slug: "demo", title: "示例" },
        message: "这个应用有哪些文件",
        history: [],
        workspaceSummary: {
            vendorVersion: "v1.1.0",
            fileCount: 1,
            totalBytes: 9,
        },
        limits: {
            maxNewAssets: 0,
            maxCompiles: 6,
            maxVisualChecks: 0,
            maxUsdCents: 200,
        },
    },
};
function workspace(files: Record<string, string> = { "src/app.ts": "演示页" }) {
    return Response.json({ revision: 1, files, assets: [] });
}
function setup(fetcher: typeof fetch, run: PiTooledAgent["run"] = answer) {
    const registration = createStudioRegistration({
        callbacks: new StudioCallbacks(origin, secret, fetcher),
        agent: { run },
        skillVersion: "v1",
    });
    const executor = createProcessExecutor({ registrations: [registration] });
    return { registration, execute: () => executor.execute(request), executor };
}
async function answer({ tools, prompt, signal }: TooledAgentRequest) {
    expect(prompt).toContain("这个应用有哪些文件");
    expect(tools.map((t) => t.name)).toEqual([
        "list_files",
        "read_file",
        "write_file",
        "delete_file",
        "compile",
    ]);
    const [list, read] = tools;
    if (!list || !read) throw new Error("缺少工具");
    const listed = await list.execute("1", {}, signal, undefined, {} as never);
    if (listed.content[0]?.type !== "text")
        throw new Error("文件列表必须是文本");
    const paths: string[] = JSON.parse(listed.content[0].text);
    const file = await read.execute(
        "2",
        { path: paths[0] },
        signal,
        undefined,
        {} as never,
    );
    if (file.content[0]?.type !== "text") throw new Error("源码必须是文本");
    return {
        output: { reply: `${paths[0]} 包含${file.content[0].text}`, notes: [] },
        modelId: "script",
        toolCalls: 2,
    };
}

it("通过 /execute 列出并读取本回合的基线文件，回复不含补丁", async () => {
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
        expect(new Headers(init?.headers).get("authorization")).toBe(
            `Bearer ${secret}`,
        );
        if (init?.method === "POST") return new Response(null, { status: 204 });
        expect(String(url)).toBe(
            `${origin}/maker-studio/turns/${turnId}/workspace`,
        );
        return workspace();
    });
    const { executor, registration } = setup(fetcher);
    expect(registration.timeoutMs).toBe(600_000);
    const app = createProcessingApplication({ executor });
    try {
        const { url } = await app.listen();
        const response = await fetch(`${url}/execute`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(request),
        });
        expect(response.status).toBe(200);
        expect((await response.json()).output).toEqual({
            reply: "src/app.ts 包含演示页",
            qaReport: { compilePassed: false, rounds: 0, notes: [] },
            evidence: {
                serviceVersion: expect.any(String),
                skillVersion: "v1",
                modelsUsed: { agent: ["script"] },
                toolCalls: 2,
            },
        });
    } finally {
        await app.close();
    }
});

it.each([
    Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`${i}.ts`, ""])),
    { "a.ts": "汉".repeat(43_691) },
    Object.fromEntries(
        Array.from({ length: 5 }, (_, i) => [`${i}.ts`, "a".repeat(110_000)]),
    ),
])("按实际文件数与 UTF-8 字节拒绝超限基线，模型不会启动", async (files) => {
    const agent = vi.fn(answer);
    const result = await setup(async () => workspace(files), agent).execute();
    expect(result).toMatchObject({
        status: "failed",
        error: { code: "DEPENDENCY_FAILURE" },
    });
    expect(agent).not.toHaveBeenCalled();
});

it.each([401, 409])("基线回调 %s 立即结束，不转发错误正文", async (status) => {
    const fetcher = vi.fn<typeof fetch>(
        async () => new Response("私有响应", { status }),
    );
    expect(await setup(fetcher).execute()).toMatchObject({
        status: "failed",
        error: {
            code: "DEPENDENCY_FAILURE",
            message: "无法读取 Studio 工作区",
        },
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
});

it("工作区读取遇到断网和 503，用相同地址有限重试后完成", async () => {
    const fetcher = vi
        .fn<typeof fetch>(async (_url, init) =>
            init?.method === "POST"
                ? new Response(null, { status: 204 })
                : workspace(),
        )
        .mockRejectedValueOnce(new TypeError("断网"))
        .mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect(await setup(fetcher).execute()).toMatchObject({
        status: "succeeded",
    });
    expect(fetcher.mock.calls.slice(0, 3).map(([url]) => String(url))).toEqual(
        Array(3).fill(`${origin}/maker-studio/turns/${turnId}/workspace`),
    );
});

it("持续 503 在第三次请求后返回受控错误", async () => {
    const fetcher = vi.fn<typeof fetch>(
        async () => new Response(null, { status: 503 }),
    );
    expect(await setup(fetcher).execute()).toMatchObject({
        status: "failed",
        error: { code: "DEPENDENCY_FAILURE" },
    });
    expect(fetcher).toHaveBeenCalledTimes(3);
});

it("进度只发中文模板，快速读文件合并到下一秒的全量快照", async () => {
    const posts: { at: number; data: unknown }[] = [];
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
        if (init?.method === "GET") return workspace();
        expect(String(url)).toBe(
            `${origin}/maker-studio/turns/${turnId}/progress`,
        );
        posts.push({
            at: performance.now(),
            data: JSON.parse(String(init?.body)),
        });
        return new Response(null, { status: 204 });
    });
    const run = async (request: TooledAgentRequest) => {
        const result = await answer(request);
        await request.tools[1].execute(
            "3",
            { path: "模型自由文本" },
            request.signal,
            undefined,
            {} as never,
        );
        return { ...result, toolCalls: 3 };
    };
    vi.useFakeTimers();
    try {
        const turn = setup(fetcher, run).execute();
        await vi.advanceTimersByTimeAsync(999);
        expect(posts).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(posts).toHaveLength(2);
        expect(await turn).toMatchObject({ status: "succeeded" });
    } finally {
        vi.useRealTimers();
    }
    const list = { key: "list_files-1", label: "查看文件列表", status: "done" };
    expect(posts.map((p) => p.data)).toEqual([
        { seq: 1, steps: [list] },
        {
            seq: 2,
            steps: [
                list,
                { key: "read_file-2", label: "读取文件", status: "done" },
                { key: "read_file-3", label: "读取文件", status: "failed" },
            ],
        },
    ]);
    expect(posts[1].at - posts[0].at).toBe(1000);
});

it.each([401, 409])("进度回调 %s 时丢弃模型答复", async (status) => {
    const fetcher = vi.fn<typeof fetch>(async (_url, init) =>
        init?.method === "POST"
            ? new Response("远端原文", { status })
            : workspace(),
    );
    expect(await setup(fetcher).execute()).toMatchObject({
        status: "failed",
        error: {
            code: "DEPENDENCY_FAILURE",
            message: "无法更新 Studio 回合进度",
        },
    });
    expect(
        fetcher.mock.calls.filter(([, init]) => init?.method === "POST"),
    ).toHaveLength(1);
});

it.each([
    { turnId: "../workspace" },
    { turnId: "cshort" },
    { styleReferenceImageUrl: "非网址" },
    {
        styleReferenceImageUrl:
            "https://studio.example/image?x-oss-process=resize",
    },
    { files: {} },
    { callbackUrl: "https://elsewhere.example" },
])("接收阶段拒绝无效回合或调用方注入的配置", (override) => {
    const { registration } = setup(vi.fn());
    expect(
        registration.accept({ ...request.input, ...override }).accepted,
    ).toBe(false);
});

it("进度 503 重试复用完全相同的快照和序号", async () => {
    const posted: (BodyInit | null | undefined)[] = [];
    const fetcher: typeof fetch = async (_url, init) => {
        if (init?.method === "GET") return workspace();
        posted.push(init?.body);
        return new Response(null, { status: posted.length === 1 ? 503 : 204 });
    };
    expect(await setup(fetcher).execute()).toMatchObject({
        status: "succeeded",
    });
    expect(posted).toHaveLength(3);
    expect(posted[0]).toBe(posted[1]);
    expect(posted[1]).not.toBe(posted[2]);
});

it("模型输出带补丁时拒绝整个答复", async () => {
    const run = async () => ({
        output: { reply: "已修改", notes: [], filePatch: { files: {} } },
        toolCalls: 0,
    });
    expect(await setup(async () => workspace(), run).execute()).toMatchObject({
        status: "failed",
        error: { code: "AGENT_FAILURE" },
    });
});

it("已收到 409 后即使丢弃正文时断线也不重试", async () => {
    const fetcher = vi.fn<typeof fetch>(
        async () =>
            new Response(
                new ReadableStream({
                    cancel() {
                        throw new TypeError("断线");
                    },
                }),
                { status: 409 },
            ),
    );
    expect(await setup(fetcher).execute()).toMatchObject({
        status: "failed",
        error: { code: "DEPENDENCY_FAILURE" },
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
});

const manifest = JSON.stringify({ slug: "demo", vendorVersion: "v1.1.0" });
const baseFiles = {
    "maker.app.json": manifest,
    "src/title.css": "h1 { color: blue }",
};
const redTitle = "h1 { color: red }";
type CallTool = (
    name: string,
    args?: Record<string, unknown>,
) => Promise<string>;

async function editTurn(
    script: (call: CallTool, request: TooledAgentRequest) => Promise<void>,
    compile: (files: Record<string, string>) => unknown,
    {
        files = baseFiles,
        maxCompiles = 6,
        output = { reply: "已处理", notes: [] },
    }: {
        files?: Record<string, string>;
        maxCompiles?: number;
        output?: unknown;
    } = {},
) {
    const fetcher: typeof fetch = async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith("/workspace")) return workspace(files);
        if (path.endsWith("/progress"))
            return new Response(null, { status: 204 });
        expect(path).toBe(`/maker-studio/turns/${turnId}/compile`);
        expect(init?.method).toBe("POST");
        expect(new Headers(init?.headers).get("authorization")).toBe(
            `Bearer ${secret}`,
        );
        const body = JSON.parse(String(init?.body));
        expect(body.publishPreview).toBe(false);
        const receipt = compile(body.files);
        return receipt instanceof Response ? receipt : Response.json(receipt);
    };
    const { executor } = setup(fetcher, async (agentRequest) => {
        const { tools, signal } = agentRequest;
        let toolCalls = 0;
        await script(async (name, args = {}) => {
            const tool = tools.find((t) => t.name === name);
            if (!tool) throw new Error(`缺少工具 ${name}`);
            const result = await tool.execute(
                String(++toolCalls),
                args,
                signal,
                undefined,
                {} as never,
            );
            if (result.content[0]?.type !== "text")
                throw new Error("工具应返回文本");
            return result.content[0].text;
        }, agentRequest);
        return { output, toolCalls };
    });
    return executor.execute({
        ...request,
        input: {
            ...request.input,
            message: "把标题改成红色",
            limits: { ...request.input.limits, maxCompiles },
        },
    });
}

it("把标题改成红色时只交付修改的样式和同一编译的哈希", async () => {
    const compile = vi.fn(() => ({ status: "OK", bundleHash: "red-bundle" }));
    const result = await editTurn(async (call) => {
        await call("write_file", { path: "src/title.css", content: redTitle });
        await call("compile");
    }, compile);
    expect(result).toMatchObject({
        status: "succeeded",
        output: {
            filePatch: { files: { "src/title.css": redTitle } },
            lastCompiledBundleHash: "red-bundle",
            qaReport: { compilePassed: true, rounds: 1, notes: [] },
        },
    });
    if (result.status === "succeeded")
        expect(result.output).toHaveProperty("filePatch", {
            files: { "src/title.css": redTitle },
        });
    expect(compile.mock.calls).toEqual([
        [{ ...baseFiles, "src/title.css": redTitle }],
    ]);
});

it.each([
    {
        maxCompiles: 1,
        finalStatus: "OK",
        expectedHash: "red-bundle",
        rounds: 1,
    },
    {
        maxCompiles: 2,
        finalStatus: "DIAGNOSTICS_FAILED",
        expectedHash: "red-bundle",
        rounds: 2,
    },
    {
        maxCompiles: 2,
        finalStatus: "OK",
        expectedHash: "last-bundle",
        rounds: 2,
    },
])(
    "末次写入按剩余编译额度交付对应快照 $maxCompiles / $finalStatus",
    async ({ maxCompiles, finalStatus, expectedHash, rounds }) => {
        const compile = vi.fn((files: Record<string, string>) => {
            if (files["src/title.css"] === redTitle)
                return { status: "OK", bundleHash: "red-bundle" };
            return finalStatus === "OK"
                ? { status: "OK", bundleHash: "last-bundle" }
                : { status: finalStatus, diagnostics: [] };
        });
        const result = await editTurn(
            async (call) => {
                await call("write_file", {
                    path: "src/title.css",
                    content: redTitle,
                });
                await call("compile");
                await call("write_file", {
                    path: "src/title.css",
                    content: "最后修改",
                });
            },
            compile,
            { maxCompiles },
        );
        const discarded = expectedHash === "red-bundle";
        expect(result).toMatchObject({
            status: "succeeded",
            output: {
                filePatch: {
                    files: {
                        "src/title.css": discarded ? redTitle : "最后修改",
                    },
                },
                lastCompiledBundleHash: expectedHash,
                qaReport: {
                    compilePassed: true,
                    rounds,
                    notes: discarded ? [expect.stringContaining("丢弃")] : [],
                },
            },
        });
        expect(compile).toHaveBeenCalledTimes(rounds);
    },
);

it("删除旧文件后按路径排序交付，仅删除的补丁也带编译哈希", async () => {
    const result = await editTurn(
        async (call) => {
            await call("delete_file", { path: "src/z.ts" });
            await call("delete_file", { path: "src/a.ts" });
        },
        () => ({ status: "OK", bundleHash: "removed-bundle" }),
        {
            files: { ...baseFiles, "src/z.ts": "", "src/a.ts": "" },
        },
    );
    expect(result).toMatchObject({
        status: "succeeded",
        output: {
            filePatch: { files: {}, deleteFiles: ["src/a.ts", "src/z.ts"] },
            lastCompiledBundleHash: "removed-bundle",
            qaReport: { rounds: 1 },
        },
    });
});

it("编辑工具拒绝越界路径和受保护的清单修改，拒绝后保留原文件", async () => {
    const compile = vi.fn();
    const result = await editTurn(async (call) => {
        for (const path of [
            "../title.ts",
            "/src/title.ts",
            "src/../title.ts",
            "src//title.ts",
            "src\\title.ts",
            ".git/config",
            "package.json",
            "src/tool.sh",
        ]) {
            expect(
                JSON.parse(await call("write_file", { path, content: "无效" })),
            ).toMatchObject({ ok: false });
            expect(
                JSON.parse(await call("delete_file", { path })),
            ).toMatchObject({ ok: false });
        }
        expect(
            JSON.parse(await call("delete_file", { path: "maker.app.json" })),
        ).toMatchObject({ ok: false });
        for (const content of [
            "{",
            "{}",
            JSON.stringify({ slug: "other", vendorVersion: "v1.1.0" }),
            JSON.stringify({ slug: "demo", vendorVersion: "v2" }),
        ]) {
            expect(
                JSON.parse(
                    await call("write_file", {
                        path: "maker.app.json",
                        content,
                    }),
                ),
            ).toMatchObject({ ok: false });
        }
        expect(await call("read_file", { path: "maker.app.json" })).toBe(
            manifest,
        );
    }, compile);
    expect(result).toMatchObject({
        status: "succeeded",
        output: { qaReport: { rounds: 0, notes: [] } },
    });
    expect(compile).not.toHaveBeenCalled();
});

it.each([
    {
        label: "第 33 个文件",
        files: Object.fromEntries(
            Array.from({ length: 32 }, (_, i) => [`src/${i}.ts`, ""]),
        ),
        path: "src/new.ts",
        content: "",
    },
    {
        label: "单文件 UTF-8 字节",
        files: { "src/title.css": "原样" },
        path: "src/title.css",
        content: "红".repeat(43_691),
    },
    {
        label: "合计超过 512 KiB",
        files: Object.fromEntries(
            Array.from({ length: 4 }, (_, i) => [
                `src/${i}.ts`,
                "a".repeat(128 * 1024),
            ]),
        ),
        path: "src/new.ts",
        content: "红",
    },
])("拒绝超限写入并保持基线：$label", async ({ files, path, content }) => {
    const compile = vi.fn();
    const result = await editTurn(
        async (call) => {
            expect(
                JSON.parse(await call("write_file", { path, content })),
            ).toMatchObject({ ok: false });
        },
        compile,
        { files },
    );
    expect(result).toMatchObject({
        status: "succeeded",
        output: { qaReport: { rounds: 0, notes: [] } },
    });
    expect(compile).not.toHaveBeenCalled();
});

it.each([401, 409])(
    "编译回调 %s 后即使模型仍给出答复也结束整轮",
    async (status) => {
        const compile = vi.fn(() => new Response("内部响应正文", { status }));
        const result = await editTurn(async (call) => {
            await call("write_file", {
                path: "src/title.css",
                content: redTitle,
            });
            try {
                await call("compile");
            } catch {
                /* Pi 可将工具异常作为模型输入并继续。 */
            }
        }, compile);
        expect(result).toMatchObject({
            status: "failed",
            error: {
                code: "DEPENDENCY_FAILURE",
                message: "无法编译 Studio 工作区",
            },
        });
        expect(compile).toHaveBeenCalledTimes(1);
    },
);

it("末次显式编译返回诊断后自动补编一次，仍失败就交付上次通过的版本", async () => {
    const diagnostic = {
        file: "src/title.css",
        line: 1,
        column: 1,
        code: "CSS_SYNTAX",
        message: "样式语法错误",
    };
    const compile = vi.fn((files: Record<string, string>) =>
        files["src/title.css"] === redTitle
            ? { status: "OK", bundleHash: "red-bundle" }
            : { status: "DIAGNOSTICS_FAILED", diagnostics: [diagnostic] },
    );
    const result = await editTurn(async (call) => {
        await call("write_file", { path: "src/title.css", content: redTitle });
        await call("compile");
        await call("write_file", { path: "src/title.css", content: "坏样式" });
        expect(JSON.parse(await call("compile"))).toEqual({
            status: "DIAGNOSTICS_FAILED",
            diagnostics: [diagnostic],
        });
    }, compile);
    expect(result).toMatchObject({
        status: "succeeded",
        output: {
            filePatch: { files: { "src/title.css": redTitle } },
            lastCompiledBundleHash: "red-bundle",
            qaReport: {
                compilePassed: true,
                rounds: 3,
                notes: [expect.stringContaining("丢弃")],
            },
        },
    });
    expect(compile).toHaveBeenCalledTimes(3);
});

it.each(["工具", "收尾"])(
    "%s编译按限流回执等待后重试，两次限流仍保留编译额度",
    async (entry) => {
        const attempts: number[] = [];
        const result = await editTurn(
            async (call) => {
                await call("write_file", {
                    path: "src/title.css",
                    content: redTitle,
                });
                if (entry === "工具")
                    expect(JSON.parse(await call("compile")).status).toBe("OK");
            },
            () => {
                attempts.push(performance.now());
                return attempts.length < 3
                    ? { status: "RATE_LIMITED", retryAfterSeconds: 0.04 }
                    : { status: "OK", bundleHash: "red" };
            },
            { maxCompiles: 1 },
        );
        expect(result).toMatchObject({
            status: "succeeded",
            output: { lastCompiledBundleHash: "red", qaReport: { rounds: 1 } },
        });
        expect(attempts).toHaveLength(3);
        expect(attempts[1] - attempts[0]).toBeGreaterThanOrEqual(39);
        expect(attempts[2] - attempts[1]).toBeGreaterThanOrEqual(39);
    },
);

it("回合信号中止限流等待时交付最近一次通过的编译", async () => {
    const stop = new AbortController();
    let attempts = 0;
    const { registration } = setup(
        async (url) => {
            if (String(url).endsWith("/workspace")) return workspace(baseFiles);
            if (String(url).endsWith("/progress"))
                return new Response(null, { status: 204 });
            if (++attempts === 1)
                return Response.json({ status: "OK", bundleHash: "red" });
            setTimeout(() => stop.abort(), 10);
            return Response.json({
                status: "RATE_LIMITED",
                retryAfterSeconds: 30,
            });
        },
        async ({ tools, signal }) => {
            const write = tools.find((tool) => tool.name === "write_file");
            const compile = tools.find((tool) => tool.name === "compile");
            if (!write || !compile) throw new Error("缺少编辑工具");
            await write.execute(
                "1",
                { path: "src/title.css", content: redTitle },
                signal,
                undefined,
                {} as never,
            );
            await compile.execute("2", {}, signal, undefined, {} as never);
            await write.execute(
                "3",
                { path: "src/title.css", content: "未编译" },
                signal,
                undefined,
                {} as never,
            );
            return { output: { reply: "已处理", notes: [] }, toolCalls: 3 };
        },
    );
    const accepted = registration.accept(request.input);
    if (!accepted.accepted) throw new Error("回合测试输入无效");
    expect(
        await registration.run(accepted.acceptedInput, {
            runId: "studio-test",
            signal: stop.signal,
        }),
    ).toMatchObject({
        status: "succeeded",
        output: {
            filePatch: { files: { "src/title.css": redTitle } },
            lastCompiledBundleHash: "red",
            qaReport: { rounds: 1 },
        },
    });
    expect(stop.signal.aborted).toBe(true);
    expect(attempts).toBe(2);
});

it("收尾补编的限流等待超过 540 秒时交付已通过的版本", async () => {
    const compile = vi
        .fn()
        .mockReturnValueOnce({ status: "OK", bundleHash: "red" })
        .mockReturnValue({ status: "RATE_LIMITED", retryAfterSeconds: 540 });
    const result = await editTurn(async (call) => {
        await call("write_file", { path: "src/title.css", content: redTitle });
        await call("compile");
        await call("write_file", { path: "src/title.css", content: "未编译" });
    }, compile);
    expect(compile).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
        status: "succeeded",
        output: { lastCompiledBundleHash: "red", qaReport: { rounds: 1 } },
    });
});

it("没有编译通过的版本时保留答复和说明，省略补丁与哈希", async () => {
    const compile = vi.fn(() => ({
        status: "RATE_LIMITED",
        retryAfterSeconds: 0,
    }));
    const result = await editTurn(async (call) => {
        await call("write_file", {
            path: "src/title.css",
            content: redTitle,
        });
    }, compile);
    expect(compile).toHaveBeenCalledTimes(3);
    expect(result).toMatchObject({
        status: "succeeded",
        output: {
            qaReport: {
                compilePassed: false,
                rounds: 0,
                notes: [expect.stringContaining("丢弃")],
            },
        },
    });
    if (result.status === "succeeded") {
        expect(result.output).not.toHaveProperty("filePatch");
        expect(result.output).not.toHaveProperty("lastCompiledBundleHash");
    }
});

it("调用方额度超过六次时服务端仍在第七次调用前拒绝编译", async () => {
    const compile = vi.fn(() => ({ status: "OK", bundleHash: "base-bundle" }));
    const result = await editTurn(
        async (call) => {
            for (let i = 0; i < 6; i++) await call("compile");
            expect(JSON.parse(await call("compile"))).toMatchObject({
                ok: false,
                code: "BUDGET_REACHED",
            });
            expect(JSON.parse(await call("list_files"))).toContain(
                "maker.app.json",
            );
        },
        compile,
        { maxCompiles: 7 },
    );
    expect(result).toMatchObject({
        status: "succeeded",
        output: { qaReport: { rounds: 6 }, evidence: { budgetStop: "soft" } },
    });
    expect(compile).toHaveBeenCalledTimes(6);
});

it("补编服务发生故障时交付上次成功快照", async () => {
    const result = await editTurn(
        async (call) => {
            await call("write_file", {
                path: "src/title.css",
                content: redTitle,
            });
            await call("compile");
            await call("write_file", {
                path: "src/title.css",
                content: "新样式",
            });
        },
        (files) =>
            files["src/title.css"] === redTitle
                ? { status: "OK", bundleHash: "red-bundle" }
                : new Response(null, { status: 500 }),
    );
    expect(result).toMatchObject({
        status: "succeeded",
        output: {
            filePatch: { files: { "src/title.css": redTitle } },
            lastCompiledBundleHash: "red-bundle",
            qaReport: { rounds: 1, notes: [expect.stringContaining("丢弃")] },
        },
    });
});

it("允许修改清单标题和新增源码，撤回的编辑不进入补丁", async () => {
    const updatedManifest = JSON.stringify({
        slug: "demo",
        vendorVersion: "v1.1.0",
        title: "新标题",
    });
    const result = await editTurn(
        async (call) => {
            await call("write_file", {
                path: "maker.app.json",
                content: updatedManifest,
            });
            await call("write_file", {
                path: "src/components/标题.tsx",
                content: "export const title = '标题'",
            });
            await call("write_file", {
                path: "src/title.css",
                content: redTitle,
            });
            await call("write_file", {
                path: "src/title.css",
                content: baseFiles["src/title.css"],
            });
        },
        () => ({ status: "OK", bundleHash: "manifest-bundle" }),
    );
    expect(result).toMatchObject({
        status: "succeeded",
        output: { lastCompiledBundleHash: "manifest-bundle" },
    });
    if (result.status === "succeeded")
        expect(result.output).toHaveProperty("filePatch", {
            files: {
                "maker.app.json": updatedManifest,
                "src/components/标题.tsx": "export const title = '标题'",
            },
        });
});

it("前 36 次工具调用放行，第 37 次提示模型收尾，显式编译受限后仍补编最后修改", async () => {
    const compile = vi.fn(() => ({ status: "OK", bundleHash: "red-bundle" }));
    const result = await editTurn(async (call) => {
        await call("write_file", { path: "src/title.css", content: redTitle });
        await call("compile");
        for (let i = 3; i < 36; i++) await call("list_files");
        expect(
            JSON.parse(
                await call("write_file", {
                    path: "src/title.css",
                    content: "最终修改",
                }),
            ),
        ).toEqual({ ok: true });
        expect(JSON.parse(await call("compile"))).toMatchObject({
            ok: false,
            code: "BUDGET_REACHED",
            instruction: expect.stringContaining("停止调用工具"),
        });
    }, compile);
    expect(result).toMatchObject({
        status: "succeeded",
        output: {
            reply: "已处理",
            evidence: { budgetStop: "soft", toolCalls: 37 },
            filePatch: { files: { "src/title.css": "最终修改" } },
            lastCompiledBundleHash: "red-bundle",
            qaReport: { rounds: 2 },
        },
    });
    expect(compile).toHaveBeenCalledTimes(2);
});

it("接近本轮美元额度时停止外部动作，保留已入账费用", async () => {
    const compile = vi.fn();
    const result = await editTurn(async (call) => {
        recordKnownCost(1.79, "provider");
        expect(JSON.parse(await call("list_files"))).toContain("src/title.css");
        recordKnownCost(0.01, "provider");
        expect(JSON.parse(await call("compile"))).toMatchObject({
            ok: false,
            code: "BUDGET_REACHED",
        });
    }, compile);
    expect(result).toMatchObject({
        status: "succeeded",
        cost: { amount: 1.8, complete: true },
        output: { evidence: { budgetStop: "soft" }, qaReport: { rounds: 0 } },
    });
    expect(compile).not.toHaveBeenCalled();
});

it("Agent 硬熔断后交付最后编译版本，舍弃其后的写入", async () => {
    const compile = vi.fn(() => ({ status: "OK", bundleHash: "red-bundle" }));
    const result = await editTurn(async (call, { maxToolCalls }) => {
        expect(maxToolCalls).toBe(44);
        await call("write_file", { path: "src/title.css", content: redTitle });
        await call("compile");
        await call("write_file", {
            path: "src/title.css",
            content: "后续写入",
        });
        for (let i = 3; i < maxToolCalls; i++) await call("list_files");
        // 下一次调用由 Pi 的硬熔断拦截，不会进入 Process 工具。
        throw new ToolCallBudgetExceeded();
    }, compile);
    expect(result).toMatchObject({
        status: "succeeded",
        output: {
            reply: "已保留本轮最后一次编译通过的版本。",
            filePatch: { files: { "src/title.css": redTitle } },
            lastCompiledBundleHash: "red-bundle",
            evidence: { budgetStop: "hard", toolCalls: 45 },
            qaReport: { rounds: 1, notes: [expect.stringContaining("丢弃")] },
        },
    });
    expect(compile).toHaveBeenCalledTimes(1);
});

it.each([
    new Error("会话意外关闭"),
    new AgentJsonSyntaxError("模型私有原文"),
    new AgentExecutionFailure({ stage: "request", code: "connection" }),
])("Agent 返回 $name 时沿用最后一次成功编译的版本", async (error) => {
    const compile = vi.fn((files: Record<string, string>) => ({
        status: "OK",
        bundleHash: files["src/title.css"] === redTitle ? "red" : "base",
    }));
    const result = await editTurn(async (call) => {
        await call("compile");
        await call("write_file", { path: "src/title.css", content: redTitle });
        await call("compile");
        await call("write_file", { path: "src/title.css", content: "未编译" });
        throw error;
    }, compile);
    expect(result).toMatchObject({
        status: "succeeded",
        output: {
            reply: "已保留本轮最后一次编译通过的版本。",
            filePatch: { files: { "src/title.css": redTitle } },
            lastCompiledBundleHash: "red",
            evidence: { budgetStop: "hard", toolCalls: 4 },
            qaReport: { rounds: 2 },
        },
    });
    expect(compile).toHaveBeenCalledTimes(2);
});

it.each([
    { compiled: true, unwindMs: 0 },
    { compiled: false, unwindMs: 0 },
    { compiled: true, unwindMs: 70_000 },
])(
    "540 秒自停先于外层超时，已编译=$compiled，Agent 清理耗时 $unwindMs",
    async ({ compiled, unwindMs }) => {
        vi.useFakeTimers();
        const timeout = vi
            .spyOn(AbortSignal, "timeout")
            .mockImplementation((ms) => {
                const controller = new AbortController();
                setTimeout(
                    () =>
                        controller.abort(
                            new DOMException("超时", "TimeoutError"),
                        ),
                    ms,
                );
                return controller.signal;
            });
        try {
            let aborted = false;
            const turn = editTurn(
                async (call, { signal }) => {
                    if (compiled) {
                        await call("write_file", {
                            path: "src/title.css",
                            content: redTitle,
                        });
                        await call("compile");
                    }
                    await new Promise<never>((_, reject) =>
                        signal.addEventListener(
                            "abort",
                            () => {
                                aborted = true;
                                setTimeout(
                                    () =>
                                        reject(
                                            new AgentExecutionFailure({
                                                stage: "request",
                                                code: "cancelled",
                                            }),
                                        ),
                                    unwindMs,
                                );
                            },
                            { once: true },
                        ),
                    );
                },
                () => ({ status: "OK", bundleHash: "red" }),
            );
            await vi.advanceTimersByTimeAsync(539_999);
            expect(aborted).toBe(false);
            await vi.advanceTimersByTimeAsync(1);
            expect(aborted).toBe(true);
            await vi.advanceTimersByTimeAsync(60_000);
            expect(await turn).toMatchObject(
                compiled
                    ? {
                          status: "succeeded",
                          output: {
                              reply: "已保留本轮最后一次编译通过的版本。",
                              filePatch: {
                                  files: { "src/title.css": redTitle },
                              },
                              lastCompiledBundleHash: "red",
                              evidence: { budgetStop: "hard" },
                          },
                      }
                    : { status: "failed", error: { code: "AGENT_FAILURE" } },
            );
        } finally {
            timeout.mockRestore();
            vi.useRealTimers();
        }
    },
);

it.each([0, 1])(
    "素材额度为 %s 时，包装层按采纳数停止生成",
    async (maxNewAssets) => {
        const budget = new StudioBudget(() => false, {
            maxUsdCents: 200,
            maxNewAssets,
        });
        const generate = vi.fn(async () => {
            budget.recordAcceptedAsset();
            return {
                content: [{ type: "text" as const, text: "已采纳" }],
                details: {},
            };
        });
        const [tool] = budget.wrap([
            defineTool({
                name: "generate_assets",
                label: "生成素材",
                description: "生成单张素材",
                parameters: Type.Object({}),
                execute: generate,
            }),
        ]);
        const call = () =>
            tool.execute("1", {}, undefined, undefined, {} as never);
        if (maxNewAssets > 0)
            expect((await call()).content).toEqual([
                { type: "text", text: "已采纳" },
            ]);
        const [message] = (await call()).content;
        expect(
            message.type === "text" && JSON.parse(message.text),
        ).toMatchObject({
            ok: false,
            code: "BUDGET_REACHED",
        });
        expect(generate).toHaveBeenCalledTimes(maxNewAssets);
        expect(budget.notified).toBe(true);
    },
);

it("Agent 异常收尾时仍须处理待发送的编译进度回执", async () => {
    let posts = 0;
    const fetcher: typeof fetch = async (url) => {
        if (String(url).endsWith("/workspace")) return workspace(baseFiles);
        if (String(url).endsWith("/compile"))
            return Response.json({ status: "OK", bundleHash: "red" });
        return new Response(null, { status: ++posts === 1 ? 204 : 409 });
    };
    const result = await setup(fetcher, async ({ tools, signal }) => {
        for (const name of ["list_files", "compile"]) {
            const tool = tools.find((entry) => entry.name === name);
            if (!tool) throw new Error("缺少工具");
            await tool.execute(name, {}, signal, undefined, {} as never);
        }
        throw new AgentJsonSyntaxError("模型私有原文");
    }).execute();
    expect(result).toMatchObject({
        status: "failed",
        error: { code: "DEPENDENCY_FAILURE" },
    });
    expect(posts).toBe(2);
});

it.each([
    new ToolCallBudgetExceeded(),
    new AgentJsonSyntaxError("模型私有原文"),
    new AgentExecutionFailure({ stage: "request", code: "cancelled" }),
])("只有失败编译时，$name 返回受控失败且不补编", async (error) => {
    const compile = vi.fn(() => ({ status: "FAILED", diagnostics: [] }));
    const result = await editTurn(async (call) => {
        await call("write_file", { path: "src/title.css", content: redTitle });
        await call("compile");
        throw error;
    }, compile);
    expect(result).toMatchObject({
        status: "failed",
        error: { code: "AGENT_FAILURE", message: "未能生成有效的工作区答复" },
    });
    expect(compile).toHaveBeenCalledTimes(1);
});

it("进度 503 重试耗尽后继续交付编译补丁", async () => {
    let posts = 0;
    const fetcher: typeof fetch = async (url) => {
        if (String(url).endsWith("/workspace")) return workspace(baseFiles);
        if (String(url).endsWith("/compile"))
            return Response.json({ status: "OK", bundleHash: "red" });
        posts++;
        return new Response(null, {
            status: 503,
            headers: { "Retry-After": "0" },
        });
    };
    const turn = await setup(fetcher, async ({ tools, signal }) => {
        const write = tools.find((t) => t.name === "write_file");
        if (!write) throw new Error("缺少写文件工具");
        await write.execute(
            "1",
            { path: "src/title.css", content: redTitle },
            signal,
            undefined,
            {} as never,
        );
        return { output: { reply: "已更新标题", notes: [] }, toolCalls: 1 };
    }).execute();
    expect(turn).toMatchObject({
        status: "succeeded",
        output: {
            reply: "已更新标题",
            lastCompiledBundleHash: "red",
            filePatch: { files: { "src/title.css": redTitle } },
        },
    });
    expect(posts).toBeGreaterThanOrEqual(3);
});

it("最终答复字段无效时交付最后一次成功编译的版本", async () => {
    const result = await editTurn(
        async (call) => {
            await call("write_file", {
                path: "src/title.css",
                content: redTitle,
            });
            await call("compile");
            await call("write_file", {
                path: "src/title.css",
                content: "未编译",
            });
        },
        () => ({ status: "OK", bundleHash: "red" }),
        { output: { reply: 123 } },
    );
    expect(result).toMatchObject({
        status: "succeeded",
        output: {
            reply: "已保留本轮最后一次编译通过的版本。",
            filePatch: { files: { "src/title.css": redTitle } },
            lastCompiledBundleHash: "red",
            qaReport: { rounds: 1 },
            evidence: { budgetStop: "hard" },
        },
    });
});

it("恰好用满编译次数且未收到预算提示时省略 budgetStop", async () => {
    const result = await editTurn(
        async (call) => {
            await call("compile");
        },
        () => ({ status: "OK", bundleHash: "base" }),
        { maxCompiles: 1 },
    );
    expect(result).toMatchObject({
        status: "succeeded",
        output: { qaReport: { rounds: 1 } },
    });
    expect(result).not.toHaveProperty("output.evidence.budgetStop");
});
