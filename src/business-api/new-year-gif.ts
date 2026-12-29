/** 把照片编辑为同一玩偶逐格抬手的九个姿势，只派发一次，再由固定的本地程序错开左右手并合成动图。 */
import { readFile } from "node:fs/promises";
import sharp from "sharp";
import { resolveModelGateway } from "../model-gateway.js";
import { RenderError } from "../processes/loading-gif/registration.js";
import { runRenderer } from "./loading-gif.js";
import { OpenAIImageGenerationClient } from "./openai-image-generation.js";
import { downloadSourcePhoto } from "./source-photo.js";

const prompt = `An animation sprite sheet of exactly NINE equal square panels in a grid of 3 columns and 3 rows, edge to edge, no gaps, borders or captions. Nine consecutive frames of ONE continuous slow movement: the puppet lifts both hands together, straight up, from waist to chest. Locked camera, same handmade plush puppet at sunset; only the arms change. Position, size, head, face, expression, hair, clothes, light, sun, clouds, grass and every background detail are identical in all nine panels.
Two images are attached. Image 1 is the subject. Image 2 is a pose guide: a plain grey dummy drawn in the same nine panels. Panel by panel, put the toy's two hands exactly where the white ovals are in the matching panel of image 2, same height, same horizontal position, and bend the arms like the dark grey arms. Also follow its framing: head size and position, body position and crop. Take NOTHING else from image 2: no grey, no flat shapes, no outlines, no plain background; the toy's own species, body shape, colors and clothes come only from image 1.
Use image 1 only for the main subject's identity. Preserve its species, distinctive colors, markings, hair, glasses and outfit. If human, make a refined collectible plush doll that is clearly the same person: keep the face shape, hairstyle, hair color, age and gender. Its face is smooth short-pile felt in one even skin tone with simplified gentle features, matching almond eyes of equal size, a small nose and a small closed smile. No freckles, blotches, skin pores, realistic skin or oversized ears; ears stay under the hair if hidden in the reference. For a pet keep its unique ears, muzzle and markings. No other characters. Replace the entire pose and environment.
In every panel: front view, warm expression, head level and upright, facing straight into the camera even if the reference is turned or tilted, never in profile. The toy fills the right two thirds of the panel, body centre 62 percent across, left third open scenery. Entire head including ears visible, eyes 34 percent down, chin at 55 percent, upright body cropped at the waist. Two complete arms, elbows bent, close to the body, never spread wide. Each hand is a soft rounded plush mitten or paw in a light tone with its flat palm facing up, about 18 percent of the panel width, in front of the outer edge of the chest, clearly separate from the other hand, and grows naturally out of its forearm or sleeve. Never a detached ball or pom-pom. Both arms and hands stay fully inside the panel.
Both hands are always level with each other and mirror each other. Each hand rides its own fixed vertical line, the same distance from the body centre in all nine panels: as it rises it never drifts inward toward the chest, collar or the other hand. Every panel is clearly higher than the one before by the same small step. Reading left to right, top row first:
Panel 1: lowest, hands just above the waist, 88 percent down, with the whole hand and cuff visible and a band of the body visible below them.
Panel 2: 86 percent down. Panel 3: 83 percent. Panel 4: 81 percent. Panel 5: the middle, 78 percent. Panel 6: 76 percent. Panel 7: 73 percent. Panel 8: 71 percent.
Panel 9: highest, hands at upper chest level, 68 percent down, each exactly above its own position in panel 1, with a clear stretch of chest between the two hands.
The forearms and sleeves bend naturally with the hands. Each sleeve keeps the same length, cuff, color and pattern in all nine panels, and any knit or printed pattern on the body stays in exactly the same place. Hands stay below the chin and never cover the face. Nothing is held in the hands. No separate fingers, feet, extra limbs or waving.
Behind it a luminous apricot sunset over a still lake, sun disk in upper left, distant violet mountains and dark meadow below, softly out of focus. Cozy warm rim light, soft front fill, sharp tactile detail, fuzzy fibers. Blank image without ANY typography, digits, logo or watermark.`;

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
            // 灰色人偶标出九格手的位置，只写文字时模型画的高度和间距每次都不同。
            const pose = await readFile("renderers/new-year-gif/pose.png");
            signal.throwIfAborted();
            const result = await client.edit(
                {
                    prompt,
                    model: "gpt-image-2.6-flare",
                    images: [
                        { bytes, mimeType: "image/jpeg" },
                        { bytes: pose, mimeType: "image/png" },
                    ],
                    size: "1920x1920",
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
