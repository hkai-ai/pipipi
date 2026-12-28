/** 照片动图的单图输入、动图输出和固定执行策略。 */
import { z } from "zod";
import {
    defineProcessRegistration,
    failProcess,
    type ProcessRegistration,
} from "../../process-runtime/index.js";
import { sourcePhotoSchema } from "../photo-poster/capability.js";

export const inputSchema = z.strictObject({
    sourceImageUrl: sourcePhotoSchema,
});
export const imageSchema = z.strictObject({
    url: z
        .url({ protocol: /^https$/ })
        .max(4096)
        .refine((value) => {
            const url = new URL(value);
            return !url.username && !url.password;
        }),
    contentType: z.literal("image/gif"),
    width: z.int().min(96).max(960),
    height: z.int().min(96).max(960),
    expiresAt: z.iso.datetime().optional(),
});

export class RenderError extends Error {
    constructor(
        readonly reason: "invalid" | "empty" | "unavailable" | "uncertain",
    ) {
        super(reason);
    }
}

export type Render = (
    input: z.infer<typeof inputSchema>,
    key: string,
    signal: AbortSignal,
) => Promise<z.infer<typeof imageSchema>>;

export const createLoadingGifRegistration = (
    render: Render,
): ProcessRegistration => registration("loading-gif", render);
export const createNewYearGifRegistration = (
    render: Render,
): ProcessRegistration => registration("new-year-gif", render);

function registration(
    id: "loading-gif" | "new-year-gif",
    render: Render,
): ProcessRegistration {
    const year = id === "new-year-gif";
    const activity = year ? "new_year_gif_rendering" : "loading_gif_rendering";
    const schema = year
        ? imageSchema.extend({ width: z.literal(640), height: z.literal(640) })
        : imageSchema;
    return defineProcessRegistration({
        id,
        version: "v1",
        inputSchema,
        outputSchema: z.strictObject({ image: schema }),
        activities: [activity],
        async execute(input, context) {
            try {
                const image = await context.runActivity(activity, () =>
                    render(input, context.runId, context.signal),
                );
                return { image };
            } catch (error) {
                if (!(error instanceof RenderError)) throw error;
                switch (error.reason) {
                    case "empty":
                        if (year)
                            return failProcess(
                                "DEPENDENCY_FAILURE_AFTER_COMMIT",
                                "已生成底图，但未能可靠识别双臂，未生成动图",
                            );
                        return failProcess(
                            "INVALID_INPUT",
                            "没有找到适合添加加载圈的主体，请换一张照片",
                        );
                    case "invalid":
                        return failProcess(
                            "INVALID_INPUT",
                            "请使用尺寸合适的静态 JPEG、PNG 或 WebP 照片",
                        );
                    case "unavailable":
                        return failProcess(
                            "DEPENDENCY_FAILURE",
                            "动图生成服务暂时不可用",
                        );
                    case "uncertain":
                        return failProcess(
                            "DEPENDENCY_FAILURE_AFTER_COMMIT",
                            year
                                ? "跨年动图已请求生图或结果未确认，请勿自动重试"
                                : "动图存储结果未确认",
                        );
                }
            }
        },
    });
}
