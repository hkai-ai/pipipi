/** 照片动图从九宫格合成、内部 HTTP 到 Process 错误映射的确定性测试。 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp, { type Color } from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startCrtBusinessApi } from "../src/business-api/crt-server.js";
import {
    assembleGridGif,
    PhotoAnimationService,
} from "../src/business-api/photo-animation.js";
import { TemplateImageSubmissionError } from "../src/business-api/template-image-submission.js";
import {
    createProcessRegistry,
    createProcessRunner,
} from "../src/process-runtime/index.js";
import { HttpPhotoAnimationRenderingCapability } from "../src/processes/photo-animation/capability.http.js";
import {
    PhotoAnimationError,
    type PhotoAnimationFailure,
    type PhotoAnimationRenderingCapability,
} from "../src/processes/photo-animation/capability.js";
import { createPhotoAnimationRegistration } from "../src/processes/photo-animation/registration.js";

const colors = Array.from({ length: 9 }, (_, index) => ({
    r: 20 + index * 25,
    g: 240 - index * 25,
    b: index % 2 ? 200 : 40,
}));

const solid = (size: number, background: Color) =>
    sharp({
        create: { width: size, height: size, channels: 3, background },
    })
        .png()
        .toBuffer();

async function gridSheet(size = 1_536, palette: Color[] = colors) {
    const cell = size / 3;
    const cells = await Promise.all(palette.map((color) => solid(cell, color)));
    return sharp(await solid(size, "#fff"))
        .composite(
            cells.map((input, index) => ({
                input,
                left: (index % 3) * cell,
                top: Math.floor(index / 3) * cell,
            })),
        )
        .png()
        .toBuffer();
}

const input = {
    sourceImageUrl: "https://assets.example.com/source.png",
    motion: "wave",
} as const;
const request = { ...input, idempotencyKey: "run-1" };
const signal = new AbortController().signal;

function storage() {
    return {
        provider: "test",
        upload: vi.fn(async (object) => ({
            provider: "test",
            bucket: "test",
            objectKey: object.objectKey,
            url: `https://assets.example.com/${object.objectKey}`,
            urlAccess: "public" as const,
            contentType: object.contentType,
            size: object.bytes.length,
        })),
    };
}

describe("九宫格合成 GIF", () => {
    it("按从左到右、从上到下的顺序输出 9 帧无限循环", async () => {
        const gif = await assembleGridGif(await gridSheet());
        const metadata = await sharp(gif, { animated: true }).metadata();
        expect(metadata).toMatchObject({
            format: "gif",
            pages: 9,
            width: 512,
            pageHeight: 512,
            loop: 0,
        });
        expect(metadata.delay).toEqual(Array(9).fill(120));
        for (const [page, color] of colors.entries()) {
            const { channels } = await sharp(gif, { page }).stats();
            expect(Math.abs((channels[0]?.mean ?? 0) - color.r)).toBeLessThan(
                6,
            );
            expect(Math.abs((channels[1]?.mean ?? 0) - color.g)).toBeLessThan(
                6,
            );
        }
    });

    it("画面静止的动作也保留 9 帧，不退化成静态图", async () => {
        const gif = await assembleGridGif(
            await gridSheet(1_536, Array(9).fill("#456")),
        );
        expect((await sharp(gif, { animated: true }).metadata()).pages).toBe(9);
    });

    it("拒绝非方格画布", async () => {
        const sheet = await sharp(await solid(1_536, "#fff"))
            .resize(1_024, 1_536, { fit: "fill" })
            .png()
            .toBuffer();
        await expect(assembleGridGif(sheet)).rejects.toThrow();
    });
});

describe("PhotoAnimationService", () => {
    it("单次生图后以 image/gif 存储", async () => {
        const edit = vi.fn(async (_request: unknown) => gridSheet());
        const store = storage();
        const service = new PhotoAnimationService({
            editor: { edit },
            storage: store,
            loadSource: async () => solid(800, "#abc"),
        });
        const image = await service.render(request, signal);

        expect(edit).toHaveBeenCalledOnce();
        expect(edit.mock.calls[0]?.[0]).toMatchObject({
            size: "1536x1536",
            idempotencyKey: "run-1",
        });
        expect(store.upload.mock.calls[0]?.[0]).toMatchObject({
            contentType: "image/gif",
            objectKey: expect.stringMatching(
                /^photo-animation\/[a-f0-9]{64}\.gif$/u,
            ),
        });
        expect(image).toMatchObject({
            contentType: "image/gif",
            width: 512,
            height: 512,
        });
    });

    it("参考图不可用或缺少存储时不付费", async () => {
        const edit = vi.fn(async () => gridSheet());
        await expect(
            new PhotoAnimationService({
                editor: { edit },
                storage: storage(),
                loadSource: async () => Buffer.from("not an image"),
            }).render(request, signal),
        ).rejects.toMatchObject({ reason: "source_unavailable" });
        await expect(
            new PhotoAnimationService({ editor: { edit } }).render(
                request,
                signal,
            ),
        ).rejects.toMatchObject({ reason: "rejected" });
        expect(edit).not.toHaveBeenCalled();
    });

    it.each([
        [400, "rejected"],
        [500, "incomplete"],
    ])("图片服务 HTTP %i 归为 %s", async (status, reason) => {
        const service = new PhotoAnimationService({
            editor: {
                edit: async () => {
                    throw TemplateImageSubmissionError.fromStatus(status);
                },
            },
            storage: storage(),
            loadSource: async () => solid(800, "#abc"),
        });
        await expect(service.render(request, signal)).rejects.toMatchObject({
            reason,
        });
    });
});

function runner(capability: PhotoAnimationRenderingCapability) {
    return createProcessRunner({
        registry: createProcessRegistry([
            createPhotoAnimationRegistration(capability),
        ]),
    });
}

describe("photo-animation/v1", () => {
    const image = {
        url: "https://assets.example.com/a.gif",
        contentType: "image/gif" as const,
        width: 512,
        height: 512,
    };

    it("返回 GIF 产物，并拒绝未登记的动作", async () => {
        const render = vi.fn(async () => image);
        const executor = runner({ render });
        await expect(
            executor.execute({
                process: "photo-animation",
                version: "v1",
                input,
            }),
        ).resolves.toMatchObject({ status: "succeeded", output: { image } });
        await expect(
            executor.execute({
                process: "photo-animation",
                version: "v1",
                input: { ...input, motion: "fly" },
            }),
        ).resolves.toMatchObject({ error: { code: "INVALID_INPUT" } });
        expect(render).toHaveBeenCalledOnce();
    });

    it.each<[PhotoAnimationFailure, string]>([
        ["source_unavailable", "INVALID_INPUT"],
        ["rejected", "DEPENDENCY_FAILURE"],
        ["incomplete", "DEPENDENCY_FAILURE_AFTER_COMMIT"],
    ])("%s 映射为 %s", async (reason, code) => {
        await expect(
            runner({
                render: async () => {
                    throw new PhotoAnimationError(reason);
                },
            }).execute({ process: "photo-animation", version: "v1", input }),
        ).resolves.toMatchObject({ error: { code } });
    });
});

describe("POST /photo-animations", () => {
    const closers: Array<() => Promise<void>> = [];
    afterEach(async () => {
        for (const close of closers.splice(0)) await close();
    });

    it("把内部失败原因带回 Process", async () => {
        const directory = await mkdtemp(join(tmpdir(), "photo-animation-"));
        const api = await startCrtBusinessApi({
            directory,
            imageClient: {
                edit: async () => {
                    throw new Error("不应调用");
                },
            },
        });
        closers.push(async () => {
            await api.close();
            await rm(directory, { recursive: true, force: true });
        });
        await expect(
            new HttpPhotoAnimationRenderingCapability(api.url).render(input, {
                signal,
                idempotencyKey: "run-1",
            }),
        ).rejects.toMatchObject({ reason: "rejected" });
    });
});
