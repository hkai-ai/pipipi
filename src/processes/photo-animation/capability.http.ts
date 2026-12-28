/** 调用内部图片服务渲染照片动图，并将费用并入本次运行。 */
import { z } from "zod";
import { fetchBilled } from "../../process-runtime/cost.js";
import {
    PhotoAnimationError,
    type PhotoAnimationInput,
    type PhotoAnimationRenderingCapability,
    photoAnimationFailures,
    photoAnimationImageSchema,
} from "./capability.js";

const failureSchema = z.object({
    error: z.object({ reason: z.enum(photoAnimationFailures) }),
});

export class HttpPhotoAnimationRenderingCapability
    implements PhotoAnimationRenderingCapability
{
    constructor(
        private readonly baseUrl: string,
        private readonly timeoutMs = 220_000,
    ) {}

    async render(
        input: PhotoAnimationInput,
        options: { signal: AbortSignal; idempotencyKey: string },
    ) {
        try {
            const response = await fetchBilled(
                fetch,
                new URL("/photo-animations", this.baseUrl),
                {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({
                        ...input,
                        idempotencyKey: options.idempotencyKey,
                    }),
                    signal: AbortSignal.any([
                        options.signal,
                        AbortSignal.timeout(this.timeoutMs),
                    ]),
                },
            );
            const body: unknown = await response.json();
            if (response.ok) return photoAnimationImageSchema.parse(body);
            const failure = failureSchema.safeParse(body);
            throw new PhotoAnimationError(
                failure.success ? failure.data.error.reason : "incomplete",
            );
        } catch (error) {
            options.signal.throwIfAborted();
            if (error instanceof PhotoAnimationError) throw error;
            throw new PhotoAnimationError("incomplete", { cause: error });
        }
    }
}
