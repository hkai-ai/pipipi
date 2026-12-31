/** 把照片编辑为同一玩偶逐格抬手的十一个掌心朝上的姿势和一格没有手臂的身体，只派发一次，再由固定的本地程序错开左右手并合成动图。 */
import { readFile } from "node:fs/promises";
import sharp from "sharp";
import { resolveModelGateway } from "../model-gateway.js";
import { RenderError } from "../processes/loading-gif/registration.js";
import { runRenderer } from "./loading-gif.js";
import { OpenAIImageGenerationClient } from "./openai-image-generation.js";
import { downloadSourcePhoto } from "./source-photo.js";

const prompt = `An animation sprite sheet of exactly TWELVE equal square panels in a grid of 4 columns and 3 rows, edge to edge, no gaps, borders or captions. Panels 1 to 11 are consecutive frames of ONE continuous slow movement: the puppet holds both hands out in front of it with the open palms facing UP to the sky, like two small trays or the two pans of a scale, and lifts them together, straight up, from waist to chest. Panel 12 is the same puppet with NO arms at all, a clean body plate. Locked camera, same handmade plush puppet at sunset; only the arms change. Position, size, head, face, expression, hair, clothes, light, sun, clouds, grass and every background detail are identical in all twelve panels.
Two images are attached. Image 1 is the subject. Image 2 is a pose guide: a plain grey dummy drawn in the same twelve panels. Panel by panel, put the middle of the toy's two hands exactly where the outlined ovals are in the matching panel of image 2, same height, same horizontal position, and bend the arms like the dummy's arms. Panel 12 of the guide has no arms and no hands: draw none there. Also follow its framing: head size and position, body position and crop. The flat ovals mark WHERE a hand is and that its palm lies flat, facing up (the light top face is the palm); they never show what the hand looks like. Take NOTHING else from image 2: no grey, no flat shapes, no outlines, no plain background; the toy's own species, body shape, colors and clothes come only from image 1.
Use image 1 only for the main subject's identity. Preserve its species, distinctive colors, markings, hair, glasses and outfit. If human, make a refined collectible plush doll that is clearly the same person: keep the face shape, hairstyle, hair color, age and gender. Its face is smooth short-pile felt in one even skin tone with simplified gentle features, matching almond eyes of equal size, a small nose and a small closed smile. No freckles, blotches, skin pores, realistic skin or oversized ears; ears stay under the hair if hidden in the reference. For a pet keep its unique ears, muzzle and markings. The eyes stay exactly as open or as closed as in image 1: closed eyes are drawn as the same plain closed lines, with no white, iris or gap showing. No other characters. Replace the entire pose and environment. Anything the subject holds, carries or touches in image 1, such as a flower, toy, phone, food, bag or stick, is NOT part of it: leave it out completely in all twelve panels, including beside the hands and on the clothes.
In every panel: front view, warm expression, head level and upright, facing straight into the camera even if the reference is turned or tilted, never in profile. The toy fills the right two thirds of the panel, body centre 62 percent across, left third open scenery. The toy is large, cropped at the waist by the bottom edge: no legs, no feet, no ground under it. Entire head including ears visible, eyes 34 percent down, chin at 55 percent, upright body cropped at the waist. In panels 1 to 11 two complete arms, elbows bent, close to the body, never spread wide. THE ARMS AND HANDS KEEP THE SUBJECT'S OWN DESIGN. Look closely at the arms, front legs, wings or sleeves in image 1 and make those same ones in plush: same color, markings, fur length and outline; same sleeve, cuff, frill, bracelet or bare skin; and the same kind of hand. A dog keeps its dog paw in the paw's own color, a cat its cat paw, a person or doll its own small hand in its own skin color, a bird its wing tip, a cartoon character exactly the simple hand it is drawn with. Never replace a hand by a pale ball, mitten, pom-pom or glove that image 1 does not show. If the arms are hidden in image 1, design them to match the rest of the subject: sleeves of the same outfit for an outfit with sleeves, bare arms for a sleeveless one, legs of the same coat for an animal.
PALMS UP: each hand is an open, flat, slightly cupped palm turned up to the sky, as if a small number were standing on it. We look at it from the front and a little from above: the palm surface is visible on top as a shallow level tray, the fingers or toes lie together, relaxed and nearly horizontal, pointing toward the viewer and slightly outward, the thumb (if the subject has one) at the side; the back of the hand faces the ground. On a paw the soft paw pads lie on top, facing up. Never a fist, never a raised hand with fingers pointing up, never the back of the hand or a palm facing the viewer, never a hand hanging down. The hand is wider than it is high, about 17 percent of the panel width, with a level top edge. It is the SAME hand in panels 1 to 11: same shape, same size, same angle, same finger or toe positions; it only travels upward and never turns, opens or closes. It is in front of the outer edge of the chest, clearly separate from the other hand, stands out from what is behind it by a soft narrow shadow, and grows naturally out of its forearm or sleeve. The forearm comes from the elbow beside the waist forward to the wrist and carries the palm from below; it is always visible as one unbroken tube, lower and outside the hand; the hand never floats in front of the shoulder or sits on top of a separate lump. The hand IS the end of the arm: in every panel, most of all in panels 1 to 3 where the hands are low, you can follow one continuous arm from shoulder to elbow to forearm to hand with no gap and no body showing between arm and hand. If the subject's arms in image 1 are short stubs, flippers or hanging flaps, make those same arms just long enough to reach the hand; never leave the short arm hanging where it was and never draw a hand apart from it. Never a detached ball or pom-pom. Apart from the length needed, arms have exactly the color, material and outline the subject's own arms have in image 1, the same as the body when the subject wears no clothes. On an animal or a toy without clothes the whole arm is lit exactly like the body: the same fur length, strands and brightness as the body right beside it, never grey, shaded, smoother or shorter-haired than the body, with no pale rim, halo or contour line around it. When arm and body share a color, only a soft narrow shadow under the arm separates them, and the full arm keeps the same shape, width and shoulder position in panels 1 to 11. Never add a sleeve, cuff, glove, plaid, fabric or dark arm that image 1 does not show. Both arms and hands stay fully inside the panel.
Both hands are always level with each other and mirror each other. Each hand rides its own fixed vertical line, the same distance from the body centre in panels 1 to 11: as it rises it never drifts inward toward the chest, collar or the other hand. From panel 1 to panel 11 every panel is clearly higher than the one before by the same small step. Reading left to right, top row first:
Panel 1: lowest, palms at waist height, 84 percent down, with the whole hand and cuff visible and a clear band of the body visible below them.
Panel 2: 82.3 percent down. Panel 3: 80.6 percent down. Panel 4: 78.9 percent down. Panel 5: 77.2 percent down. Panel 6: 75.5 percent down. Panel 7: 73.8 percent down. Panel 8: 72.1 percent down. Panel 9: 70.4 percent down. Panel 10: 68.7 percent down.
Panel 11: highest, palms still facing up at upper chest level, 67 percent down, each exactly above its own position in panel 1, with a clear stretch of chest between the two hands. The steps between neighbouring panels are small and all equal: never skip a step, never repeat a height.
Panel 12: no arms, no sleeves, no hands, no stumps, no holes, no shadows of arms. Do not redraw the body: it is panel 11 with only the arms taken away. The torso, hips, fleece and clothes keep exactly the same width and outline in all twelve panels, never wider, rounder or fluffier in panel 12; any stripe, hem or seam on the clothes stays at the same height and equally straight. Wherever an arm stuck out beyond the torso there is now only scenery. Head, body, clothes, size, position, light and background are exactly as in panel 11.
The forearms and sleeves bend naturally with the hands. Each sleeve keeps the same length, cuff, color and pattern in panels 1 to 11, and any knit or printed pattern on the body stays in exactly the same place. Hands stay below the chin and never cover the face. Both hands are completely empty. No widely spread fingers, feet, extra limbs or waving.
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
            // 灰色人偶标出每格手的位置，只写文字时高度和间距每次都不同；手臂与身体同色，画成深色会被模型当成袖子。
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
                    size: "2560x1920",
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
