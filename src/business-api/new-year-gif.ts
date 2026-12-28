/** 把照片编辑为正面毛绒玩偶，只派发一次，再由固定的本地程序识别双臂并合成动图。 */
import sharp from "sharp";
import { resolveModelGateway } from "../model-gateway.js";
import { RenderError } from "../processes/loading-gif/registration.js";
import { runRenderer } from "./loading-gif.js";
import { OpenAIImageGenerationClient } from "./openai-image-generation.js";
import { downloadSourcePhoto } from "./source-photo.js";

const prompt = `Create ONE photoreal square photograph of a handmade plush puppet at sunset. Use the reference only for the main subject's identity. Preserve its species, distinctive colors, markings, hair, glasses and outfit. If human, make a refined collectible plush doll that is clearly the same person: keep the face shape, hairstyle, hair color, age and gender. Its face is smooth short-pile felt in one even skin tone with simplified gentle features, matching almond eyes of equal size, a small nose and a small closed smile. No freckles, blotches, skin pores, realistic skin or oversized ears; ears stay under the hair if hidden in the reference. For a pet keep its unique ears, muzzle and markings. No other characters. Replace the entire pose and environment.
Front view, warm expression. Head level and upright, facing straight into the camera even if the reference is turned or tilted, never in profile. The toy fills the RIGHT two thirds of the square, with the left third open scenery. Entire head including ears visible, top margin 6%, eyes 36% down, chin at 55%. Upright body cropped at waist. TWO complete arms, each visible without a break from shoulder to upper arm, forearm, wrist and hand. They slope down from the shoulders and reach forward toward the viewer. The sleeve or fur of each forearm leads directly into the hand, sits right above it and is nearly as wide, so the hand obviously grows out of the arm. Each hand is a soft rounded plush mitten or paw with a gently flattened palm and a small thumb or toe crease, in the same material as the body and a slightly lighter tone than the forearm. Never a detached ball, sphere or pom-pom. Both hands equally high at lower chest level, one near the middle of the frame, one near the right, centered about 80 percent down. Each hand is 15 percent of frame width. Show the whole outline of BOTH hands, clear rim light and soft dark contact shadows around the edges. Empty gap of belly between hands. Keep both arms and hands fully inside the frame. Hair and accessories behind the arms. No objects, separate fingers, feet, extra limbs or waving.
Behind it a luminous apricot sunset over a still lake, sun disk in upper left, distant violet mountains and dark meadow in lower left. Cozy warm rim light, soft front fill, sharp tactile detail, fuzzy fibers. Blank image without ANY typography, digits, logo, border or watermark.`;

export function newYearClient(
    env: Readonly<Record<string, string | undefined>>,
    timeoutMs: number,
) {
    const gateway = resolveModelGateway(env, "image");
    if (!gateway.apiKey) throw new Error("跨年动图需要图片网关凭证");
    return new OpenAIImageGenerationClient({
        ...gateway,
        apiKey: gateway.apiKey,
        timeoutMs,
    });
}

async function prepare(bytes: Buffer) {
    try {
        const image = sharp(bytes, {
            limitInputPixels: 24_000_000,
            failOn: "error",
        });
        const meta = await image.metadata();
        if (
            !["jpeg", "png", "webp"].includes(meta.format) ||
            (meta.pages ?? 1) !== 1 ||
            Math.min(meta.width, meta.height) < 96
        )
            throw new Error();
        return await image
            .rotate()
            .resize({
                width: 1280,
                height: 1280,
                fit: "inside",
                withoutEnlargement: true,
            })
            .flatten({ background: "#fff" })
            .jpeg({ quality: 94 })
            .toBuffer();
    } catch {
        throw new RenderError("invalid");
    }
}

export function createNewYearRenderer(
    client: Pick<OpenAIImageGenerationClient, "edit">,
    load = downloadSourcePhoto,
) {
    let busy = false;
    return async (
        url: string,
        signal: AbortSignal,
        key: string,
        onDispatch: () => void,
    ) => {
        if (busy) throw new RenderError("unavailable");
        busy = true;
        try {
            const bytes = await prepare(await load(url, signal));
            signal.throwIfAborted();
            const result = await client.edit(
                {
                    prompt,
                    model: "gpt-image-2.6-flare",
                    image: { bytes, mimeType: "image/jpeg" },
                    size: "1024x1024",
                    quality: "medium",
                    outputFormat: "png",
                    idempotencyKey: key,
                    signal,
                },
                { singleDispatch: true, onDispatch },
            );
            signal.throwIfAborted();
            return await runRenderer(result.bytes, signal, "new-year-gif");
        } finally {
            busy = false;
        }
    };
}
