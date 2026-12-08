/** 使用受信回调读取 Studio 基线、推送素材、提交编译并上报步骤。 */
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { Step } from "./progress.js";
import { turnIdSchema } from "./schema.js";

import { workspaceLimit } from "./workspace.js";

const snapshot = z.object({
    revision: z.int().nonnegative(),
    files: z.record(z.string(), z.string()),
    assets: z.array(
        z.object({ assetId: z.string(), manifestEntry: z.object({}) }),
    ),
});

const assetReceipt = z.discriminatedUnion("status", [
    z.object({
        status: z.literal("accepted"),
        assetId: z.string().min(1),
        manifestEntry: z.object({
            id: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/u),
            path: z.string().regex(/^\/assets\/[a-f0-9]{48}\.png$/u),
            mime: z.literal("image/png"),
            width: z.int().min(1).max(1024),
            height: z.int().min(1).max(1024),
            hasAlpha: z.boolean(),
            label: z.string().min(1).max(60),
            group: z.string().min(1).max(40).optional(),
            source: z.literal("pipipi_ai"),
            aiGenerated: z.literal(true),
        }),
    }),
    z.object({
        status: z.literal("rejected"),
        reason: z.enum(["MODERATION", "BLOCKED", "LIMIT", "INVALID_IMAGE"]),
    }),
]);
export type AssetReceipt = z.infer<typeof assetReceipt>;

const compileResult = z.discriminatedUnion("status", [
    z.object({ status: z.literal("OK"), bundleHash: z.string().min(1) }),
    z.object({
        status: z.enum(["FAILED", "DIAGNOSTICS_FAILED"]),
        diagnostics: z.array(
            z.object({
                file: z.string(),
                line: z.int(),
                column: z.int(),
                code: z.string(),
                message: z.string(),
            }),
        ),
    }),
    z.object({
        status: z.literal("RATE_LIMITED"),
        retryAfterSeconds: z.number().nonnegative(),
    }),
]);

export type CompileResult =
    | z.infer<typeof compileResult>
    | { status: "UNAVAILABLE" };

const callbackRetry = { windowMs: 30_000, requestMs: 10_000, attempts: 3 };
const assetRetry = { windowMs: 60_000, requestMs: 25_000, attempts: 8 };

function retryDelay(header: string | null, attempt: number) {
    if (header && /^\d+$/u.test(header)) return Number(header) * 1000;
    const at = header ? Date.parse(header) : NaN;
    return Number.isFinite(at)
        ? Math.max(0, at - Date.now())
        : 100 * (attempt + 1);
}

const rejectionMessages = {
    workspace: "无法读取 Studio 工作区",
    compile: "无法编译 Studio 工作区",
    progress: "无法更新 Studio 回合进度",
    assets: "Studio 素材回调被拒绝",
};

export class StudioCallbackRejected extends Error {}

export class StudioCallbacks {
    private readonly origin: URL;
    constructor(
        origin: string,
        private readonly secret: string,
        private readonly fetcher: typeof fetch = fetch,
    ) {
        const parsed = URL.canParse(origin) ? new URL(origin) : undefined;
        if (
            !parsed ||
            !["https:", "http:"].includes(parsed.protocol) ||
            parsed.username ||
            parsed.password ||
            parsed.search ||
            parsed.hash ||
            parsed.pathname !== "/"
        )
            throw new Error("Studio 回调地址必须是 HTTP(S) 源站");
        if (Buffer.byteLength(secret) < 32 || /[^!-~]/u.test(secret))
            throw new Error("Studio 回调密钥需要至少 32 字节的可打印令牌");
        this.origin = parsed;
    }

    private async request<T>(
        turnId: string,
        path: keyof typeof rejectionMessages,
        init: RequestInit,
        signal: AbortSignal,
        consume: (response: Response) => Promise<T>,
    ): Promise<T> {
        const url = new URL(
            `/maker-studio/turns/${turnIdSchema.parse(turnId)}/${path}`,
            this.origin,
        );
        const policy = path === "assets" ? assetRetry : callbackRetry;
        const start = performance.now();
        const expiresAt = start + policy.windowMs;
        for (let attempt = 0; attempt < policy.attempts; attempt++) {
            signal.throwIfAborted();
            const remaining = Math.ceil(expiresAt - performance.now());
            if (remaining <= 0) break;
            const deadline = AbortSignal.timeout(
                Math.min(policy.requestMs, remaining),
            );
            let response: Response | undefined;
            try {
                response = await this.fetcher(url, {
                    ...init,
                    headers: {
                        ...init.headers,
                        authorization: `Bearer ${this.secret}`,
                    },
                    redirect: "manual",
                    signal: AbortSignal.any([signal, deadline]),
                });
                if (response.ok) return await consume(response);
            } catch (error) {
                signal.throwIfAborted();
                // Fetch 通过 TypeError 表示连接失败或读取响应途中断线。
                if (!(error instanceof TypeError) && !deadline.aborted)
                    throw error;
            }
            if (response && !response.ok) {
                const busy =
                    path === "assets" &&
                    response.status === 409 &&
                    (await response.json().catch(() => null))?.status ===
                        "retry-later";
                // 状态码已确定，丢弃错误正文时断线不改变重试决定。
                if (!response.bodyUsed)
                    void response.body?.cancel().catch(() => {});
                if (!busy && [401, 403, 409].includes(response.status))
                    throw new StudioCallbackRejected(rejectionMessages[path]);
                if (
                    !busy &&
                    response.status !== 503 &&
                    !(path === "assets" && response.status >= 500)
                )
                    throw new Error("Studio 回调未成功");
            }
            let wait = retryDelay(
                response?.headers.get("retry-after") ?? null,
                attempt,
            );
            // 短 Retry-After 可能提前耗尽次数，为已占用的回执保留一次接管机会。
            if (path === "assets" && attempt === policy.attempts - 2)
                wait = Math.max(
                    wait,
                    Math.ceil(start + 31_000 - performance.now()),
                );
            if (
                attempt === policy.attempts - 1 ||
                wait >= expiresAt - performance.now()
            )
                break;
            await delay(wait, undefined, { signal });
        }
        throw new Error("Studio 回调暂不可用");
    }

    progress(turnId: string, seq: number, steps: Step[], signal: AbortSignal) {
        return this.request(
            turnId,
            "progress",
            {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ seq, steps }),
            },
            signal,
            async (response) => {
                if (response.status !== 204) {
                    await response.body?.cancel();
                    throw new Error("Studio 进度回执无效");
                }
            },
        );
    }

    async asset(
        turnId: string,
        bytes: Uint8Array,
        label: string,
        group: string | undefined,
        signal: AbortSignal,
    ): Promise<AssetReceipt> {
        const form = new FormData();
        form.set("clientRef", randomUUID());
        form.set("label", label);
        if (group) form.set("group", group);
        form.set(
            "image",
            new Blob([Uint8Array.from(bytes)], { type: "image/png" }),
            "asset.png",
        );
        // 固定含边界的完整请求体，长度与同键重推都以实际发送的字节为准。
        const body = await new Response(form).blob();
        if (body.size > 4 * 1024 * 1024)
            return { status: "rejected", reason: "INVALID_IMAGE" };
        return this.request(
            turnId,
            "assets",
            { method: "POST", body },
            signal,
            async (response) => assetReceipt.parse(await response.json()),
        );
    }

    async compile(
        turnId: string,
        files: Record<string, string>,
        signal: AbortSignal,
        retryBefore: number,
    ): Promise<CompileResult> {
        const init = {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ files, publishPreview: false }),
        };
        try {
            for (let retries = 0; ; retries++) {
                const result = await this.request(
                    turnId,
                    "compile",
                    init,
                    signal,
                    async (response) =>
                        compileResult.parse(await response.json()),
                );
                if (result.status !== "RATE_LIMITED" || retries === 2)
                    return result;
                const wait = Math.ceil(result.retryAfterSeconds * 1000);
                if (performance.now() + wait >= retryBefore) return result;
                await delay(wait, undefined, { signal });
            }
        } catch (error) {
            signal.throwIfAborted();
            if (error instanceof StudioCallbackRejected) throw error;
            return { status: "UNAVAILABLE" };
        }
    }

    workspace(turnId: string, signal: AbortSignal) {
        return this.request(
            turnId,
            "workspace",
            { method: "GET" },
            signal,
            readWorkspace,
        );
    }
}

async function readWorkspace(response: Response) {
    // JSON 转义后的传输体可能大于解码后的文件总量，两种上限分别计量。
    const reader = response.body?.getReader();
    if (!reader) throw new Error("工作区响应为空");
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
        while (true) {
            const chunk = await reader.read();
            if (chunk.done) break;
            bytes += chunk.value.byteLength;
            if (bytes > 4 * 1024 * 1024) {
                await reader.cancel();
                throw new Error("工作区响应超过传输上限");
            }
            chunks.push(chunk.value);
        }
    } finally {
        reader.releaseLock();
    }
    const { files } = snapshot.parse(
        JSON.parse(Buffer.concat(chunks, bytes).toString("utf8")),
    );
    const workspace = new Map(Object.entries(files));
    const limit = workspaceLimit(workspace);
    if (limit) throw new Error(limit);
    return workspace;
}
