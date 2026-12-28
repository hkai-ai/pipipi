/** 照片动图的动作目录、网格规格与服务端生图指令。 */

/** 新增动作在此登记：键是公开输入值，值是九格内的连续动作。 */
const motionInstructions = {
    wave: "The subject raises one hand or paw, waves it side to side, then lowers it back to the starting pose.",
    nod: "The subject nods the head gently down and up twice, ending in the starting pose.",
    jump: "The subject crouches slightly, hops up, lands softly and returns to the starting pose.",
    dance: "The subject sways the body left and right in a small cheerful dance and returns to the starting pose.",
} as const;

export type PhotoAnimationMotion = keyof typeof motionInstructions;

export const photoAnimationMotions = Object.keys(motionInstructions) as [
    PhotoAnimationMotion,
    ...PhotoAnimationMotion[],
];

export const photoAnimationGrid = {
    columns: 3,
    rows: 3,
    frameSize: 512,
    delayMs: 120,
} as const;

export const photoAnimationFrameCount =
    photoAnimationGrid.columns * photoAnimationGrid.rows;

export function photoAnimationPrompt(motion: PhotoAnimationMotion): string {
    return `Create one square 3x3 sprite sheet of nine consecutive animation frames, read left to right, top to bottom. All nine cells are equal squares that touch each other edge to edge, with no gaps, borders, dividers, numbers or captions.
Every cell shows the same single subject from the reference image, with the same identity, face, hair or fur, clothing, colors and art style as the reference.
Lock the camera: identical framing, scale, subject position, background and lighting in every cell. Keep the whole moving subject inside its own cell with clear margin on all sides. Only the described motion changes between cells.
Motion: ${motionInstructions[motion]} Spread the motion evenly over the nine frames. Frame nine must lead smoothly back into frame one so the sequence loops.
Do not add lettering, watermarks, motion lines, extra limbs or extra subjects.`;
}
