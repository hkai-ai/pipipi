/** 照片动图的输入输出 Schema 与渲染能力接口。 */
import { z } from "zod";
import { sourcePhotoSchema } from "../photo-poster/capability.js";
import { photoAnimationMotions } from "./motion.js";

/** 与 Memebuy 动图接收上限一致。 */
export const photoAnimationMaxBytes = 20 * 1024 * 1024;

export const photoAnimationInputSchema = z.strictObject({
    sourceImageUrl: sourcePhotoSchema,
    motion: z
        .enum(photoAnimationMotions)
        .describe("主体动作：wave 挥手、nod 点头、jump 蹦跳、dance 摇摆。"),
});

export const photoAnimationImageSchema = z.strictObject({
    url: z
        .url({ protocol: /^https?$/u })
        .max(2_048)
        .meta({ format: "uri", description: "可访问的循环 GIF 地址。" }),
    contentType: z.literal("image/gif"),
    width: z.int().min(64).max(4_096),
    height: z.int().min(64).max(4_096),
    expiresAt: z.iso
        .datetime()
        .optional()
        .describe("临时签名 URL 的 ISO 8601 失效时间（如适用）。"),
});

export const photoAnimationRenderSchema = photoAnimationInputSchema.extend({
    idempotencyKey: z.string().min(1).max(128),
});

export type PhotoAnimationInput = z.infer<typeof photoAnimationInputSchema>;
export type PhotoAnimationImage = z.infer<typeof photoAnimationImageSchema>;

export type PhotoAnimationRenderingCapability = Readonly<{
    render: (
        input: PhotoAnimationInput,
        options: { signal: AbortSignal; idempotencyKey: string },
    ) => Promise<PhotoAnimationImage>;
}>;

export const photoAnimationFailures = [
    "source_unavailable",
    "rejected",
    "incomplete",
] as const;

/** incomplete 表示付费请求可能已经发出，调用方不得直接重放。 */
export type PhotoAnimationFailure = (typeof photoAnimationFailures)[number];

export class PhotoAnimationError extends Error {
    constructor(
        readonly reason: PhotoAnimationFailure,
        options?: ErrorOptions,
    ) {
        super("照片动图未能生成", options);
        this.name = "PhotoAnimationError";
    }
}
