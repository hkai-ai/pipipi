/** 照片动图内部服务：单次生成九宫格，切帧合成循环 GIF 并存储。 */
import { createHash } from "node:crypto";
import sharp from "sharp";
import {
    PhotoAnimationError,
    type PhotoAnimationImage,
    photoAnimationImageSchema,
    photoAnimationMaxBytes,
    photoAnimationRenderSchema,
} from "../processes/photo-animation/capability.js";
import {
    photoAnimationFrameCount,
    photoAnimationGrid,
    photoAnimationPrompt,
} from "../processes/photo-animation/motion.js";
import type { ObjectStorageCapability } from "./object-storage.js";
import { decodeSourcePhoto } from "./photo-poster.js";
import { downloadSourcePhoto } from "./source-photo.js";
import type { TemplateImageEditor } from "./template-image-editor.js";
import { TemplateImageSubmissionError } from "./template-image-submission.js";

const { columns, rows, frameSize, delayMs } = photoAnimationGrid;

/** 按实际像素等分网格，每格向内收 2% 以去掉相邻格的边缘。 */
export async function assembleGridGif(sheet: Buffer): Promise<Buffer> {
    const { width, height, format } = await sharp(sheet).metadata();
    if (
        format !== "png" ||
        width < columns * 128 ||
        Math.abs(width / columns / (height / rows) - 1) > 0.02
    )
        throw new Error("动作网格尺寸或格式不正确");
    const cell = Math.floor(Math.min(width / columns, height / rows));
    const inset = Math.ceil(cell * 0.02);
    const frames = await Promise.all(
        Array.from({ length: photoAnimationFrameCount }, (_, index) =>
            sharp(sheet)
                .extract({
                    left:
                        Math.floor(((index % columns) * width) / columns) +
                        inset,
                    top:
                        Math.floor(
                            (Math.floor(index / columns) * height) / rows,
                        ) + inset,
                    width: cell - inset * 2,
                    height: cell - inset * 2,
                })
                .resize(frameSize, frameSize)
                .flatten({ background: "white" })
                .png()
                .toBuffer(),
        ),
    );
    const gif = await sharp(frames, { join: { animated: true } })
        .gif({
            loop: 0,
            delay: frames.map(() => delayMs),
            keepDuplicateFrames: true,
        })
        .toBuffer();
    const { pages } = await sharp(gif, { animated: true }).metadata();
    if (pages !== frames.length || gif.length > photoAnimationMaxBytes)
        throw new Error("动图帧数或体积不正确");
    return gif;
}

export class PhotoAnimationService {
    constructor(
        private readonly options: {
            editor?: TemplateImageEditor;
            storage?: ObjectStorageCapability;
            loadSource?: typeof downloadSourcePhoto;
        },
    ) {}

    async render(
        value: unknown,
        signal: AbortSignal,
    ): Promise<PhotoAnimationImage> {
        const input = photoAnimationRenderSchema.parse(value);
        const { editor, storage } = this.options;
        // 缺少任一依赖时在付费前失败。
        if (!editor || !storage) throw new PhotoAnimationError("rejected");

        let source: Buffer;
        try {
            const bytes = await (
                this.options.loadSource ?? downloadSourcePhoto
            )(input.sourceImageUrl, signal);
            const { data, info } = await decodeSourcePhoto(bytes);
            source = await sharp(data, { raw: info })
                .resize({
                    width: 1_536,
                    height: 1_536,
                    fit: "inside",
                    withoutEnlargement: true,
                })
                .png()
                .toBuffer();
        } catch (cause) {
            signal.throwIfAborted();
            throw new PhotoAnimationError("source_unavailable", { cause });
        }

        try {
            const sheet = await editor.edit({
                image: {
                    bytes: source,
                    mimeType: "image/png",
                    filename: "source.png",
                },
                prompt: photoAnimationPrompt(input.motion),
                size: `${columns * frameSize}x${rows * frameSize}`,
                quality: "medium",
                background: "opaque",
                idempotencyKey: input.idempotencyKey,
                signal,
            });
            const bytes = await assembleGridGif(sheet);
            const digest = createHash("sha256").update(bytes).digest("hex");
            const stored = await storage.upload(
                {
                    objectKey: `photo-animation/${digest}.gif`,
                    bytes,
                    contentType: "image/gif",
                    immutableSha256: digest,
                    cacheControl: "private, max-age=31536000, immutable",
                },
                { signal },
            );
            return photoAnimationImageSchema.parse({
                url: stored.url,
                contentType: "image/gif",
                width: frameSize,
                height: frameSize,
                ...(stored.urlExpiresAt
                    ? { expiresAt: stored.urlExpiresAt }
                    : {}),
            });
        } catch (cause) {
            throw new PhotoAnimationError(
                cause instanceof TemplateImageSubmissionError &&
                    cause.type === "provider_rejected"
                    ? "rejected"
                    : "incomplete",
                { cause },
            );
        }
    }
}
