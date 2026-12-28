/** 照片动图 photo-animation/v1 的 Process Registration。 */
import { z } from "zod";
import {
    defineProcessRegistration,
    failProcess,
    type ProcessRegistration,
} from "../../process-runtime/index.js";
import {
    PhotoAnimationError,
    type PhotoAnimationRenderingCapability,
    photoAnimationImageSchema,
    photoAnimationInputSchema,
} from "./capability.js";

export function createPhotoAnimationRegistration(
    capability: PhotoAnimationRenderingCapability,
): ProcessRegistration {
    return defineProcessRegistration({
        id: "photo-animation",
        version: "v1",
        inputSchema: photoAnimationInputSchema,
        outputSchema: z.strictObject({ image: photoAnimationImageSchema }),
        activities: ["photo_animation_rendering"],
        execute: async (input, context) => {
            try {
                const image = await context.runActivity(
                    "photo_animation_rendering",
                    () =>
                        capability.render(input, {
                            signal: context.signal,
                            idempotencyKey: context.runId,
                        }),
                );
                return { image };
            } catch (error) {
                context.signal.throwIfAborted();
                if (!(error instanceof PhotoAnimationError)) throw error;
                if (error.reason === "source_unavailable")
                    return failProcess(
                        "INVALID_INPUT",
                        "参考图无法读取或格式不受支持",
                    );
                if (error.reason === "rejected")
                    return failProcess(
                        "DEPENDENCY_FAILURE",
                        "图片服务拒绝了本次动图请求",
                    );
                return failProcess(
                    "DEPENDENCY_FAILURE_AFTER_COMMIT",
                    "照片动图生成或交付失败，可能已产生费用，请勿直接重放",
                );
            }
        },
    });
}
