/** 使用服务端地址与共享密钥读取 Studio 回合基线并上报步骤快照。 */
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { Step } from "./progress.js";
import { turnIdSchema } from "./schema.js";

const snapshot = z.object({
    revision: z.int().nonnegative(),
    files: z.record(z.string(), z.string()),
    assets: z.array(
        z.object({ assetId: z.string(), manifestEntry: z.object({}) }),
    ),
});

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
        path: string,
        init: RequestInit,
        signal: AbortSignal,
        consume: (response: Response) => Promise<T>,
    ): Promise<T> {
        const url = new URL(
            `/maker-studio/turns/${turnIdSchema.parse(turnId)}/${path}`,
            this.origin,
        );
        for (let attempt = 0; attempt < 3; attempt++) {
            signal.throwIfAborted();
            const deadline = AbortSignal.timeout(10_000);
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
                // 状态码已确定，丢弃错误正文时断线不改变重试决定。
                void response.body?.cancel().catch(() => {});
                if (response.status !== 503)
                    throw new Error("Studio 回调被拒绝");
            }
            if (attempt < 2)
                await delay(100 * (attempt + 1), undefined, { signal });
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
    const entries = Object.entries(files);
    if (entries.length > 32) throw new Error("工作区文件数量超限");
    let total = 0;
    for (const [, source] of entries) {
        const size = Buffer.byteLength(source);
        total += size;
        if (size > 128 * 1024 || total > 512 * 1024)
            throw new Error("工作区文件大小超限");
    }
    return new Map(entries);
}
