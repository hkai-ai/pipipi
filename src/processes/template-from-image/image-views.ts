/** 为 v1/v2 模板编译与复核提供原图总览、去背景边缘完整内容图与像素轮廓测量。 */
import sharp from "sharp";
import { measureContentContours } from "./contours.js";
import type { TemplateImage } from "./image.js";

export async function prepareTemplateImageViews(
    image: TemplateImage,
    signal: AbortSignal,
) {
    signal.throwIfAborted();
    const bytes = Buffer.from(image.data, "base64");
    const { width, height } = await sharp(bytes, {
        limitInputPixels: 1600 * 1600,
    }).metadata();
    if (!width || !height) throw new Error("无法读取原图尺寸");
    const images = [{ data: image.data, mimeType: image.mimeType }];
    const descriptions = [
        "附件1是唯一原图总览，整体布局、主体数量及空间关系以它为准。",
    ];
    const contours = await measureContentContours(bytes, signal);
    if (contours) {
        descriptions.push(
            "辅助像素测量（不是排版结论）：pixelContours 为近单色背景下可分离内容带的分段前景上下边缘，y 向下增大；是墨迹外缘，不是字体基线。请对照图像核对整组形态，区分整体趋势与局部字形，不必猜测制作方式。低对比细节可能未被分离，不据此删除图中内容。",
        );
    }
    const { data, info } = await sharp(bytes)
        .trim({ threshold: 5 })
        .png()
        .toBuffer({ resolveWithObject: true });
    signal.throwIfAborted();
    if (
        (info.width !== width || info.height !== height) &&
        typeof info.trimOffsetLeft === "number" &&
        typeof info.trimOffsetTop === "number"
    ) {
        images.push({
            data: data.toString("base64"),
            mimeType: "image/png",
        });
        descriptions.push(
            `附件2是去除近似背景边缘后的完整内容观察图，保持内容之间的相对位置，不分割整行文字或组件组；原图像素范围 x=${-info.trimOffsetLeft}..${-info.trimOffsetLeft + info.width}，y=${-info.trimOffsetTop}..${-info.trimOffsetTop + info.height}。边缘检测可能忽略淡色细节，原图仍是完整依据；裁片外框不是原设计边界，不能据此改变留白或构图。`,
        );
    }
    return { images, context: descriptions.join("\n"), contours };
}
