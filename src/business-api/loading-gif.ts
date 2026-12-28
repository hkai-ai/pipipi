/** 用固定的本地分割模型和绘制程序生成动图，子进程只接收照片字节。 */
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { RenderError } from "../processes/loading-gif/registration.js";
import { downloadSourcePhoto } from "./source-photo.js";

export function createGifRenderer(load = downloadSourcePhoto) {
    let busy = false;
    return async (url: string, signal: AbortSignal): Promise<Buffer> => {
        // 每个实例只保留一个推理进程，防止突发请求耗尽图片服务内存。
        if (busy) throw new RenderError("unavailable");
        busy = true;
        try {
            const bytes = await load(url, signal);
            signal.throwIfAborted();
            return await runRenderer(bytes, signal);
        } finally {
            busy = false;
        }
    };
}

export function runRenderer(
    bytes: Buffer,
    signal: AbortSignal,
    renderer: "loading-gif" | "new-year-gif" = "loading-gif",
) {
    const python = resolve(
        "artifacts/loading-gif/venv",
        process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
    );
    return new Promise<Buffer>((accept, reject) => {
        const child = execFile(
            python,
            ["-I", `renderers/${renderer}/render.py`],
            {
                signal,
                timeout: 25000,
                windowsHide: true,
                maxBuffer: 12 * 1024 * 1024,
                encoding: "buffer",
                env: {
                    SystemRoot: process.env.SystemRoot,
                    OPENBLAS_NUM_THREADS: "1",
                    OMP_NUM_THREADS: "2",
                },
            },
            (error, stdout) => {
                if (!error) return accept(stdout);
                reject(
                    new RenderError(
                        error.code === 2
                            ? "invalid"
                            : error.code === 3
                              ? "empty"
                              : "unavailable",
                    ),
                );
            },
        );
        // 解释器未启动或提前退出时由上方回调统一报告错误。
        child.stdin?.on("error", () => {}).end(bytes);
    });
}
