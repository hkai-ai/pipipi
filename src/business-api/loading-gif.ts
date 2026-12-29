/** 先请看图模型挑出该加圈的元素，再用固定的本地分割模型和绘制程序生成动图。子进程只接收照片字节和方框坐标。 */
import { execFile } from "node:child_process";
import { resolve } from "node:path";
import sharp from "sharp";
import { z } from "zod";
import { resolveModelGateway } from "../model-gateway.js";
import { RenderError } from "../processes/loading-gif/registration.js";
import { downloadSourcePhoto } from "./source-photo.js";

const prompt = `这张图要做成“加载中”动图：选中的元素会整个变模糊，上面加一个转动的加载圈，好像它怎么都加载不出来。请挑出最该加圈的元素，不管是人、动漫角色、动物还是物品。
规则：
1. 先挑观众第一眼会看的主角，主角必须选。几个主角并列时每个都选。
2. 再挑主角手里、嘴边或身旁特别显眼的独立物品，最多 3 个。没有就不选，宁少勿滥。
3. 如果画面是一堆同类的东西（一桌菜、一排商品、一组贴纸），每个都选，最多 12 个。
4. 不选陪衬：桌椅、沙发、床、窗户、墙上的画、地面、背景植物、远处路人，除非它就是主角。
5. 不选文字、小装饰，也不选身上穿戴的东西和衣服上的图案，它们跟着主角一起模糊。
每个框要完整框住整个元素，包括头发、耳朵、四肢和尾巴。只输出 JSON：{"elements":[{"name":"名称","bbox_2d":[x1,y1,x2,y2]}]}，坐标按图片宽高归一化到 0-1000，按重要程度排序。`;

const box = z
    .tuple([z.number(), z.number(), z.number(), z.number()])
    .transform(
        (values) =>
            values.map((value) =>
                Math.round(Math.min(1000, Math.max(0, value))),
            ) as [number, number, number, number],
    )
    .refine(([x1, y1, x2, y2]) => x2 - x1 >= 10 && y2 - y1 >= 10);
export type Box = z.infer<typeof box>;
const completion = z.object({
    choices: z
        .array(z.object({ message: z.object({ content: z.string() }) }))
        .min(1),
});
const answer = z.object({
    elements: z.array(z.object({ bbox_2d: z.unknown() })),
});

export type PickElements = (
    bytes: Buffer,
    signal: AbortSignal,
) => Promise<Box[]>;

/** 返回的方框以图片宽高的千分之一为单位，重要的在前。 */
export function createElementPicker(
    env: Readonly<Record<string, string | undefined>>,
    timeoutMs = 12_000,
): PickElements {
    const { baseUrl, apiKey } = resolveModelGateway(env, "image");
    return async (bytes, signal) => {
        const image = await sharp(bytes, { limitInputPixels: 24_000_000 })
            .rotate()
            .resize({
                width: 960,
                height: 960,
                fit: "inside",
                withoutEnlargement: true,
            })
            .flatten({ background: "#fff" })
            .jpeg({ quality: 90 })
            .toBuffer();
        const response = await fetch(
            `${baseUrl?.replace(/\/+$/, "")}/chat/completions`,
            {
                method: "POST",
                redirect: "error",
                signal: AbortSignal.any([
                    signal,
                    AbortSignal.timeout(timeoutMs),
                ]),
                headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${apiKey}`,
                },
                body: JSON.stringify({
                    model: "qwen3.7-flash",
                    enable_thinking: false,
                    response_format: { type: "json_object" },
                    messages: [
                        {
                            role: "user",
                            content: [
                                { type: "text", text: prompt },
                                {
                                    type: "image_url",
                                    image_url: {
                                        url: `data:image/jpeg;base64,${image.toString("base64")}`,
                                    },
                                },
                            ],
                        },
                    ],
                }),
            },
        );
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const { choices } = completion.parse(await response.json());
        const { elements } = answer.parse(
            JSON.parse(choices[0]?.message.content ?? ""),
        );
        // 个别方框不合格时只丢弃它自己。
        return elements
            .flatMap(({ bbox_2d }) => {
                const parsed = box.safeParse(bbox_2d);
                return parsed.success ? [parsed.data] : [];
            })
            .slice(0, 12);
    };
}

export function createGifRenderer(
    load = downloadSourcePhoto,
    pick?: PickElements,
    render = runRenderer,
) {
    let busy = false;
    return async (url: string, signal: AbortSignal): Promise<Buffer> => {
        // 每个实例只保留一个推理进程，防止突发请求耗尽图片服务内存。
        if (busy) throw new RenderError("unavailable");
        busy = true;
        try {
            const bytes = await load(url, signal);
            signal.throwIfAborted();
            const boxes = pick ? await pickOrSkip(pick, bytes, signal) : [];
            return await render(bytes, signal, "loading-gif", boxes);
        } finally {
            busy = false;
        }
    };
}

/** 看图模型出错时不让任务失败，由绘制器自行找元素。 */
async function pickOrSkip(
    pick: PickElements,
    bytes: Buffer,
    signal: AbortSignal,
) {
    try {
        const boxes = await pick(bytes, signal);
        if (boxes.length) return boxes;
        report("empty");
    } catch (error) {
        signal.throwIfAborted();
        // 只记录状态码或错误类型，不记录照片和模型回复。
        const status =
            error instanceof Error && /^HTTP \d+$/.test(error.message);
        report(
            status ? error.message : error instanceof Error ? error.name : "",
        );
    }
    return [];
}

function report(reason: string) {
    console.warn(JSON.stringify({ event: "loading_gif_pick_failed", reason }));
}

export function runRenderer(
    bytes: Buffer,
    signal: AbortSignal,
    renderer: "loading-gif" | "new-year-gif" = "loading-gif",
    boxes: readonly Box[] = [],
) {
    const python = resolve(
        "artifacts/loading-gif/venv",
        process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
    );
    return new Promise<Buffer>((accept, reject) => {
        const child = execFile(
            python,
            [
                "-I",
                `renderers/${renderer}/render.py`,
                ...(boxes.length ? [JSON.stringify(boxes)] : []),
            ],
            {
                signal,
                timeout: 25000,
                windowsHide: true,
                maxBuffer: 12 * 1024 * 1024,
                encoding: "buffer",
                env: {
                    SystemRoot: process.env.SystemRoot,
                    OPENBLAS_NUM_THREADS: "1",
                    OMP_NUM_THREADS: "2",
                },
            },
            (error, stdout) => {
                if (!error) return accept(stdout);
                reject(
                    new RenderError(
                        error.code === 2
                            ? "invalid"
                            : error.code === 3
                              ? "empty"
                              : "unavailable",
                    ),
                );
            },
        );
        // 解释器未启动或提前退出时由上方回调统一报告错误。
        child.stdin?.on("error", () => {}).end(bytes);
    });
}
