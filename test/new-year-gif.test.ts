import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { describe, expect, it, vi } from "vitest";
import { createProcessingApplication } from "../src/api/application.js";
import { createProductionRuntime } from "../src/app/business-processes.js";
import { startCrtBusinessApi } from "../src/business-api/crt-server.js";
import {
    createNewYearRenderer,
    newYearClient,
} from "../src/business-api/new-year-gif.js";
import {
    createProcessRegistry,
    createProcessRunner,
} from "../src/process-runtime/index.js";
import {
    createNewYearGifRegistration,
    RenderError,
} from "../src/processes/loading-gif/registration.js";

const input = { sourceImageUrl: "https://assets.example.org/pet.jpg" };
const request = { process: "new-year-gif", version: "v1", input };

describe("跨年慢拍动图", () => {
    it("只接受原图地址，不能指定手臂、模型、脚本或速度", async () => {
        const render = vi.fn();
        const runner = createProcessRunner({
            registry: createProcessRegistry([
                createNewYearGifRegistration(render),
            ]),
            processTimeoutMs: 2000,
        });
        for (const extra of [
            { arms: [] },
            { speed: 2 },
            { model: "user" },
            { script: "user" },
            { sourceImageUrl: "https://127.0.0.1/p.png" },
        ]) {
            expect(
                await runner.execute({
                    ...request,
                    input: { ...input, ...extra },
                }),
            ).toMatchObject({ error: { code: "INVALID_INPUT" } });
        }
        expect(
            await runner.execute({ ...request, version: "v2" }),
        ).toMatchObject({ status: "failed" });
        expect(render).not.toHaveBeenCalled();
    });
    it("取消执行会中断图片服务请求", async () => {
        const render = vi.fn(
            async (_input: unknown, _key: string, signal: AbortSignal) =>
                new Promise<never>((_, reject) =>
                    signal.addEventListener(
                        "abort",
                        () => reject(signal.reason),
                        { once: true },
                    ),
                ),
        );
        const runner = createProcessRunner({
            registry: createProcessRegistry([
                createNewYearGifRegistration(render),
            ]),
            processTimeoutMs: 40,
        });
        expect(await runner.execute(request)).toMatchObject({
            error: { code: "PROCESS_TIMEOUT" },
        });
        expect(render.mock.calls[0]?.[2].aborted).toBe(true);
    });

    it("使用受控网关派发一次 Flare，请求只发送照片和固定的动作参考图，损坏输入在计费前拒绝", async () => {
        const send = vi.fn(
            async (_url: unknown, _options?: RequestInit) =>
                new Response("{}", { status: 503 }),
        );
        vi.stubGlobal("fetch", send);
        const client = newYearClient(
            {
                OPENAI_IMAGE_BASE_URL: "https://gateway.example.org/v1",
                OPENAI_IMAGE_API_KEY: "mock",
            },
            10000,
        );
        const source = await sharp({
            create: { width: 200, height: 200, channels: 3, background: "red" },
        })
            .png()
            .toBuffer();
        const load = vi
            .fn()
            .mockResolvedValueOnce(Buffer.from("bad"))
            .mockResolvedValue(source);
        const render = createNewYearRenderer(client, load);
        const dispatch = vi.fn();
        const signal = new AbortController().signal;
        try {
            await expect(
                render(input.sourceImageUrl, signal, "one", dispatch),
            ).rejects.toMatchObject({ reason: "invalid" });
            expect(send).not.toHaveBeenCalled();
            await expect(
                render(input.sourceImageUrl, signal, "two", dispatch),
            ).rejects.toThrow();
            expect(send).toHaveBeenCalledTimes(1);
            expect(dispatch).toHaveBeenCalledOnce();
            const [url, opts] = send.mock.calls[0] ?? [];
            expect(url).toBe("https://gateway.example.org/v1/images/edits");
            const form = opts?.body as FormData;
            expect(form.get("model")).toBe("gpt-image-2.6-flare");
            expect(form.get("size")).toBe("1920x1920");
            expect(form.get("quality")).toBe("medium");
            // 顺序与提示词中的 Image 1、Image 2 对应。
            const [photo, pose, ...rest] = form.getAll("image[]") as File[];
            expect(rest).toHaveLength(0);
            expect(photo?.type).toBe("image/jpeg");
            expect(Buffer.from((await pose?.arrayBuffer()) ?? [])).toEqual(
                await readFile("renderers/new-year-gif/pose.png"),
            );
            expect(form.get("prompt")).not.toContain(input.sourceImageUrl);
            expect(new Headers(opts?.headers).get("idempotency-key")).toBe(
                "two",
            );
        } finally {
            vi.unstubAllGlobals();
        }
    });
    it("真实 HTTP 链路仅交付慢拍成品，完成重放，派发后识别失败不再次生图", async () => {
        const directory = await mkdtemp(join(tmpdir(), "ny-gif-"));
        const gif = await sharp(
            Buffer.concat(
                Array.from({ length: 24 }, (_, i) =>
                    Buffer.alloc(640 * 640 * 3, i * 10),
                ),
            ),
            {
                raw: {
                    width: 640,
                    height: 640 * 24,
                    pageHeight: 640,
                    channels: 3,
                },
            },
        )
            .gif({ loop: 0, delay: [50, ...Array(23).fill(40)] })
            .toBuffer();
        const url = "https://assets.example.org/rendered.gif";
        const upload = vi.fn().mockResolvedValue({ url });
        const render = vi.fn(
            async (
                _url: string,
                _signal: AbortSignal,
                _key: string,
                dispatch: () => void,
            ) => {
                dispatch();
                return gif;
            },
        );
        const service = await startCrtBusinessApi({
            directory,
            renderNewYear: render,
            imageClient: { edit: vi.fn() },
            storage: { provider: "test", upload },
        });
        const { executor } = createProductionRuntime({
            CRT_BUSINESS_API_BASE_URL: service.url,
        });
        const app = createProcessingApplication({ executor });
        try {
            const api = await app.listen();
            const send = async () =>
                (
                    await fetch(`${api.url}/execute`, {
                        method: "POST",
                        headers: { "content-type": "application/json" },
                        body: JSON.stringify(request),
                    })
                ).json();
            const replay = (id: string) =>
                fetch(`${service.url}/new-year-gifs`, {
                    method: "POST",
                    headers: { "idempotency-key": id },
                    body: JSON.stringify(input),
                });
            const first = await send();
            expect(first).toMatchObject({
                status: "succeeded",
                output: {
                    image: {
                        url,
                        width: 640,
                        height: 640,
                        contentType: "image/gif",
                    },
                },
            });
            expect(await (await replay(first.runId)).json()).toEqual(
                first.output.image,
            );
            expect(upload).toHaveBeenCalledWith(
                expect.objectContaining({
                    objectKey: expect.stringContaining("/new-year-gif/"),
                    contentType: "image/gif",
                }),
                expect.anything(),
            );
            render.mockImplementationOnce(
                async (_url, _signal, _key, dispatch) => {
                    dispatch();
                    throw new RenderError("empty");
                },
            );
            const failure = await send();
            expect(failure).toMatchObject({
                error: { code: "DEPENDENCY_FAILURE_AFTER_COMMIT" },
            });
            expect((await replay(failure.runId)).status).toBe(503);
            render.mockImplementationOnce(
                async (_url, _signal, _key, dispatch) => {
                    dispatch();
                    return sharp(gif).png().toBuffer();
                },
            );
            expect(await send()).toMatchObject({
                error: { code: "DEPENDENCY_FAILURE_AFTER_COMMIT" },
            });
            expect(render).toHaveBeenCalledTimes(3);
            expect(upload).toHaveBeenCalledOnce();
        } finally {
            await app.close();
            await service.close();
            await rm(directory, { recursive: true, force: true });
        }
    }, 30000);
});
