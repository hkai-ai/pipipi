/** 通过内部图片服务生成动图，复用本次运行身份和取消信号。 */
import { parseCrtBusinessApiBaseUrl } from "../crt/production.js";
import { defineProductionProcess } from "../production.js";
import {
    createLoadingGifRegistration,
    createNewYearGifRegistration,
    imageSchema,
    RenderError,
} from "./registration.js";

export const loadingGifProduction = production(
    "loading-gif",
    createLoadingGifRegistration,
);
export const newYearGifProduction = production(
    "new-year-gif",
    createNewYearGifRegistration,
);

function production(
    id: "loading-gif" | "new-year-gif",
    register: typeof createLoadingGifRegistration,
) {
    return defineProductionProcess({
        id,
        environment: ["CRT_BUSINESS_API_BASE_URL"],
        build({ environment }) {
            const endpoint = new URL(
                `/${id}s`,
                parseCrtBusinessApiBaseUrl(environment),
            );
            return register(async (input, key, signal) => {
                try {
                    const response = await fetch(endpoint, {
                        method: "POST",
                        redirect: "error",
                        signal,
                        headers: {
                            "content-type": "application/json",
                            "idempotency-key": key,
                        },
                        body: JSON.stringify(input),
                    });
                    const body = await response.json();
                    if (response.ok) return imageSchema.parse(body);
                    if (
                        response.status === 422 &&
                        body?.error?.code === "NO_SUBJECT"
                    )
                        throw new RenderError("empty");
                    if (
                        response.status === 422 &&
                        body?.error?.code === "INVALID_PHOTO"
                    )
                        throw new RenderError("invalid");
                    throw new RenderError(
                        body?.error?.code === "GIF_UNAVAILABLE"
                            ? "unavailable"
                            : "uncertain",
                    );
                } catch (error) {
                    signal.throwIfAborted();
                    if (error instanceof RenderError) throw error;
                    throw new RenderError("uncertain");
                }
            });
        },
    });
}
