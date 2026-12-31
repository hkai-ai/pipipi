import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createProcessingApplication } from "../src/api/application.js";
import { createProductionRuntime } from "../src/app/business-processes.js";
import { startCrtBusinessApi } from "../src/business-api/crt-server.js";
import {
    createElementPicker,
    createGifRenderer,
    type runRenderer,
} from "../src/business-api/loading-gif.js";
import {
    createProcessRegistry,
    createProcessRunner,
} from "../src/process-runtime/index.js";
import {
    createLoadingGifRegistration,
    type Render,
    RenderError,
} from "../src/processes/loading-gif/registration.js";

const input = { sourceImageUrl: "https://assets.example.org/source.jpg" };
const request = { process: "loading-gif", version: "v1", input };
function runner(render: Render, processTimeoutMs = 2000) {
    return createProcessRunner({
        registry: createProcessRegistry([createLoadingGifRegistration(render)]),
        processTimeoutMs,
    });
}

const photo = () =>
    sharp({
        create: { width: 200, height: 100, channels: 3, background: "red" },
    })
        .png()
        .toBuffer();

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe("加载中动图", () => {
    it("请看图模型挑元素，丢弃不合格的方框，最多十二个", async () => {
        const boxes = [
            [100, 200, 300, 400],
            [-5, 10.4, 1200, 900],
            [300, 300, 300, 500],
            [1, 2, 3],
            "左上角",
            ...Array.from({ length: 12 }, (_, i) => [i, 0, i + 100, 100]),
        ];
        const call = vi.fn(async () =>
            Response.json({
                choices: [
                    {
                        message: {
                            content: JSON.stringify({
                                elements: boxes.map((bbox_2d) => ({
                                    name: "猫",
                                    bbox_2d,
                                })),
                            }),
                        },
                    },
                ],
            }),
        );
        vi.stubGlobal("fetch", call);
        const pick = createElementPicker({
            MODEL_GATEWAY_BASE_URL: "https://gateway.example.org/v1/",
            MODEL_GATEWAY_API_KEY: "test-key",
        });
        const result = await pick(await photo(), new AbortController().signal);
        expect(result).toHaveLength(12);
        expect(result.slice(0, 3)).toEqual([
            [100, 200, 300, 400],
            [0, 10, 1000, 900],
            [0, 0, 100, 100],
        ]);
        const [url, options] = call.mock.calls[0] as unknown as [
            string,
            RequestInit,
        ];
        expect(url).toBe("https://gateway.example.org/v1/chat/completions");
        expect(JSON.parse(String(options.body))).toMatchObject({
            model: "qwen3.7-flash",
            enable_thinking: false,
        });
    });

    it("看图模型出错或没挑出元素时由本地模型兜底，日志不含内部信息", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        const gif = Buffer.from("gif");
        const render = vi.fn(
            async (..._args: Parameters<typeof runRenderer>) => gif,
        );
        const bytes = await photo();
        const load = async () => bytes;
        const { signal } = new AbortController();
        const box: [number, number, number, number] = [1, 2, 300, 400];
        const run = (pick: Parameters<typeof createGifRenderer>[1]) =>
            createGifRenderer(load, pick, render)("url", signal);
        await run(async () => [box]);
        expect(render).toHaveBeenLastCalledWith(bytes, signal, "loading-gif", [
            box,
        ]);
        expect(warn).not.toHaveBeenCalled();
        for (const pick of [
            async () => [],
            async () => {
                throw new Error("private-error");
            },
            async () => {
                throw new Error("HTTP 503");
            },
        ]) {
            expect(await run(pick)).toBe(gif);
            expect(render.mock.lastCall?.[3]).toEqual([]);
        }
        expect(warn).toHaveBeenCalledTimes(3);
        const logs = JSON.stringify(warn.mock.calls);
        expect(logs).toContain("HTTP 503");
        expect(logs).not.toContain("private-error");
    });

    it("挑元素时取消任务不再绘制，也不占用后续任务", async () => {
        const render = vi.fn(async () => Buffer.from("gif"));
        const controller = new AbortController();
        const bytes = await photo();
        const pick = vi
            .fn()
            .mockImplementationOnce(async () => {
                controller.abort();
                throw new Error("aborted");
            })
            .mockResolvedValue([[0, 0, 500, 500]]);
        const run = createGifRenderer(async () => bytes, pick, render);
        await expect(run("url", controller.signal)).rejects.toThrow();
        expect(render).not.toHaveBeenCalled();
        await run("url", new AbortController().signal);
        expect(render).toHaveBeenCalledTimes(1);
    });

    it("只接受精确版本和单一公网照片，禁止调用方选择脚本、模型或坐标", async () => {
        const render = vi.fn();
        const runtime = runner(render);
        for (const extra of [
            { model: "x" },
            { script: "x" },
            { x: 1 },
            { sourceImageUrl: "http://example.org/a" },
            { sourceImageUrl: "https://127.0.0.1/p" },
        ]) {
            expect(
                await runtime.execute({
                    ...request,
                    input: { ...input, ...extra },
                }),
            ).toMatchObject({ error: { code: "INVALID_INPUT" } });
        }
        expect(
            await runtime.execute({ ...request, version: "latest" }),
        ).toMatchObject({ status: "failed" });
        expect(render).not.toHaveBeenCalled();
    });

    it("识别失败不泄露内部信息，异常交给运行时净化", async () => {
        for (const [error, code] of [
            [new RenderError("empty"), "INVALID_INPUT"],
            [new RenderError("unavailable"), "DEPENDENCY_FAILURE"],
            [new RenderError("uncertain"), "DEPENDENCY_FAILURE_AFTER_COMMIT"],
            [new Error("private-error"), "INTERNAL_ERROR"],
        ] as const) {
            const result = await runner(async () => {
                throw error;
            }).execute(request);
            expect(result).toMatchObject({ error: { code } });
            expect(JSON.stringify(result)).not.toContain("private-error");
        }
    });

    it("超时取消转交图片服务的信号", async () => {
        let aborted = false;
        const result = await runner(
            async (_input, _key, signal) =>
                new Promise((_, reject) => {
                    signal.addEventListener("abort", () => {
                        aborted = true;
                        reject(signal.reason);
                    });
                }),
            20,
        ).execute(request);
        expect(result).toMatchObject({ error: { code: "PROCESS_TIMEOUT" } });
        expect(aborted).toBe(true);
    });

    it("通过正式目录及两个 HTTP 入口验证 GIF、幂等回放、冲突和错误", async () => {
        const directory = await mkdtemp(join(tmpdir(), "loading-gif-"));
        const url = "https://outputs.example.org/one.gif";
        const gif = await sharp(
            Buffer.concat([
                Buffer.alloc(96 * 128 * 3),
                Buffer.alloc(96 * 128 * 3, 255),
            ]),
            {
                raw: { width: 128, height: 192, channels: 3, pageHeight: 96 },
            },
        )
            .gif({ loop: 0, delay: [700, 800] })
            .toBuffer();
        const edit = vi.fn();
        const renderGif = vi.fn().mockResolvedValue(gif);
        const upload = vi.fn().mockResolvedValue({ url });
        const service = await startCrtBusinessApi({
            directory,
            imageClient: { edit },
            renderGif,
            storage: { provider: "test", upload },
        });
        const { executor } = createProductionRuntime({
            CRT_BUSINESS_API_BASE_URL: service.url,
        });
        const app = createProcessingApplication({ executor });
        try {
            const publicApi = await app.listen();
            const send = async () =>
                (
                    await fetch(`${publicApi.url}/execute`, {
                        method: "POST",
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify(request),
                    })
                ).json();
            const result = await send();
            const image = {
                url,
                width: 128,
                height: 96,
                contentType: "image/gif",
            };
            expect(result).toMatchObject({
                status: "succeeded",
                output: { image },
            });
            expect(upload).toHaveBeenCalledWith(
                expect.objectContaining({
                    bytes: gif,
                    contentType: "image/gif",
                    objectKey: expect.stringContaining(`${result.runId}.gif`),
                }),
                expect.anything(),
            );
            const replay = (body: unknown) =>
                fetch(`${service.url}/loading-gifs`, {
                    method: "POST",
                    headers: { "idempotency-key": result.runId },
                    body: JSON.stringify(body),
                });
            expect(await (await replay(input)).json()).toEqual(image);
            expect(
                (
                    await replay({
                        sourceImageUrl: `${input.sourceImageUrl}?v=2`,
                    })
                ).status,
            ).toBe(409);
            expect(renderGif).toHaveBeenCalledTimes(1);
            renderGif.mockRejectedValueOnce(new RenderError("empty"));
            expect(await send()).toMatchObject({
                error: { code: "INVALID_INPUT" },
            });
            renderGif.mockResolvedValueOnce(await sharp(gif).png().toBuffer());
            expect(await send()).toMatchObject({
                error: { code: "DEPENDENCY_FAILURE" },
            });
            expect(upload).toHaveBeenCalledTimes(1);
            expect(edit).not.toHaveBeenCalled();
        } finally {
            await app.close();
            await service.close();
            await rm(directory, { recursive: true, force: true });
        }
    });
});
