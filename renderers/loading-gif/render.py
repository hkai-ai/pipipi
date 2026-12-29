"""从标准输入读取一张静态照片，分割前景并输出循环 GIF。"""

import hashlib
import io
import math
import sys
from pathlib import Path

import cv2 as cv
import numpy as np
import onnxruntime as ort
from PIL import Image, ImageOps

# 固定 YOLO11s-seg 权重。按 COCO 连续编号选择目标，排除路人、整张桌子和沙发。
MODEL_SHA256 = "8f1d774af7212af31a43c6a658660c7beeee89b04bc669bf7583680f97ffc694"
SIDE = 640
TARGETS = {
    *range(1, 10),
    *range(14, 29),
    *range(39, 42),
    *range(45, 56),
    58,
    63,
    64,
    65,
    67,
    73,
    74,
    75,
    77,
    79,
}
# 一桌菜通常有十来个碗盘，再多画面会太乱。
LIMIT = 12
CLEAR = 255
FRAMES = 44
PERIOD = 1830


def read_photo(stream):
    try:
        with Image.open(stream, formats=("JPEG", "PNG", "WEBP")) as source:
            if (
                source.width * source.height > 24_000_000
                or getattr(source, "n_frames", 1) != 1
            ):
                raise ValueError()
            source.thumbnail((960, 960), Image.Resampling.LANCZOS)
            if min(source.size) < 96:
                raise ValueError()
            return np.array(ImageOps.exif_transpose(source).convert("RGB"))
    except (ValueError, OSError, Image.DecompressionBombError):
        sys.exit(2)


def open_model():
    path = Path("artifacts/loading-gif/model.onnx")
    with path.open("rb") as file:
        if hashlib.file_digest(file, "sha256").hexdigest() != MODEL_SHA256:
            raise RuntimeError("分割模型校验失败")
    options = ort.SessionOptions()
    options.intra_op_num_threads = 2
    session = ort.InferenceSession(
        str(path), options, providers=["CPUExecutionProvider"]
    )
    if session.get_inputs()[0].shape[1:] != [3, SIDE, SIDE]:
        raise RuntimeError("分割模型输入尺寸不匹配")
    return session


def prepare(photo):
    # 等比缩放后居中补灰边，保持照片中物体的比例。
    h, w = photo.shape[:2]
    scale = SIDE / max(h, w)
    width, height = max(1, round(w * scale)), max(1, round(h * scale))
    left, top = (SIDE - width) // 2, (SIDE - height) // 2
    padded = np.full((SIDE, SIDE, 3), 114, dtype=np.uint8)
    padded[top : top + height, left : left + width] = cv.resize(photo, (width, height))
    tensor = (
        np.ascontiguousarray(padded.transpose(2, 0, 1)[None], dtype=np.float32) / 255
    )
    return tensor, (left, top, width, height, scale)


def select_masks(predictions, prototypes, shape, padding):
    h, w = shape
    left, top, width, height, scale = padding
    scores = predictions[:, 4:84].max(axis=1)
    labels = predictions[:, 4:84].argmax(axis=1)
    boxes = predictions[:, :4].copy()
    boxes[:, :2] -= boxes[:, 2:] / 2
    keep = cv.dnn.NMSBoxes(boxes.tolist(), scores.tolist(), 0.12, 0.55)
    table = any(labels[i] in (39, 40, 41, 45) and scores[i] >= 0.5 for i in keep)
    basis = prototypes.reshape(32, -1)
    for i in keep:
        label = labels[i]
        minimum = 0.15 if table and label == 45 else 0.45
        if label not in TARGETS or scores[i] < minimum:
            continue
        x, y, bw, bh = boxes[i]
        x1 = max(0, round((x - left) / scale))
        y1 = max(0, round((y - top) / scale))
        x2 = min(w, round((x + bw - left) / scale))
        y2 = min(h, round((y + bh - top) / scale))
        if x2 <= x1 or y2 <= y1:
            continue
        # 还原实例掩膜，去掉补边，仅保留检测框内的像素。
        logits = (predictions[i, 84:] @ basis).reshape(prototypes.shape[1:])
        padded = cv.resize(logits, (SIDE, SIDE))
        values = cv.resize(padded[top : top + height, left : left + width], (w, h))
        mask = np.zeros((h, w), np.uint8)
        mask[y1:y2, x1:x2] = values[y1:y2, x1:x2] > 0
        if mask.mean() >= 0.012:
            yield mask


def segment(photo):
    tensor, padding = prepare(photo)
    predictions, prototypes = open_model().run(None, {"images": tensor})
    return select_masks(predictions[0].T, prototypes[0], photo.shape[:2], padding)


def layout(masks):
    circles = []
    for mask in masks:
        h, w = mask.shape
        y, x = np.nonzero(mask)
        # 兼顾轮廓重心和内切圆，减少细带、凹口对圆心的影响。
        distance = cv.distanceTransform(np.pad(mask, 1), cv.DIST_L2, 5)[1:-1, 1:-1]
        best = np.argmax(distance[y, x] - 0.95 * np.hypot(x - x.mean(), y - y.mean()))
        extent = math.sqrt(len(x) / math.pi)
        x, y = int(x[best]), int(y[best])
        radius = min(
            0.58 * distance[y, x],
            np.clip(0.185 * extent, 0.027 * min(w, h), 0.066 * min(w, h)),
        )
        if radius < 8 or any(
            math.hypot(x - u, y - v) < radius + r + 4 for u, v, r, _ in circles
        ):
            continue
        circles.append((x, y, float(radius), mask))
        if len(circles) == LIMIT:
            break
    return circles


def background(photo, circles):
    flat = photo.astype(np.float32)
    for _, _, r, mask in circles:
        # 归一化卷积仅采样主体内部颜色，避免背景渗进轮廓。
        m = mask.astype(np.float32)[:, :, None]
        weights = cv.GaussianBlur(m, (0, 0), r * 0.32)
        colors = cv.GaussianBlur(photo * m, (0, 0), r * 0.32)
        inside = colors / np.maximum(weights[:, :, None], 1e-5)
        alpha = cv.GaussianBlur(m, (0, 0), max(1, r * 0.065))[:, :, None]
        flat = flat * (1 - alpha) + inside * alpha
    return np.clip(flat, 0, 255).astype(np.uint8)


def draw(buf, flat, palette, circle, phase):
    x, y, r, _ = circle
    # 首帧以最大弧长展示。前后端交替加速，收至一点时切换周期。
    length = 250 * math.sin(math.pi * phase) ** 2
    if length < 0.5:
        return
    start = 18 + 480 * phase - length / 2
    angle = np.radians(np.linspace(start, start + length, max(2, round(length))))
    d = math.ceil(r * 1.25) + 2
    size = d * 6
    line = np.zeros((2 * size, 2 * size), np.uint8)
    points = np.rint(size + 6 * r * np.c_[np.cos(angle), np.sin(angle)]).astype(
        np.int32
    )
    cv.polylines(line, [points], False, 255, max(9, round(r * 1.12)), cv.LINE_AA)
    alpha = (
        cv.resize(line, (2 * d, 2 * d), interpolation=cv.INTER_AREA)[:, :, None] / 255
    )
    patch = flat[y - d : y + d, x - d : x + d]
    # 浅色主体上的白线增加一圈很淡的暗边。
    visible = alpha[:, :, 0] > 0
    if patch.mean() > 160:
        shade = cv.GaussianBlur(alpha[:, :, 0], (0, 0), max(0.9, r * 0.075))
        visible |= shade > 0.06
        patch = patch * (1 - 0.54 * shade[:, :, None])
    art = np.rint(patch * (1 - alpha) + 255 * alpha).astype(np.uint8)
    pixels = Image.fromarray(art).quantize(palette=palette, dither=Image.Dither.NONE)
    np.copyto(buf[y - d : y + d, x - d : x + d], np.asarray(pixels), where=visible)


def encode(flat, circles, stream):
    # 全片复用底图索引及调色板，每帧只重画弧线。
    photo = Image.fromarray(flat)
    palette = Image.new("P", (1, 1))
    # 最后一个颜色编号留作透明，各帧只存有变化的像素，圈再多体积也不会失控。
    colors = photo.quantize(colors=233).getpalette()[:699]
    palette.putpalette(
        colors + np.repeat(np.linspace(0, 255, 22).round().astype(int), 3).tolist()
    )
    base = np.asarray(photo.quantize(palette=palette))
    frames = []
    shown = None
    for i in range(FRAMES):
        buf = base.copy()
        for circle in circles:
            draw(buf, flat, palette, circle, (0.5 + i / FRAMES) % 1)
        frame = Image.fromarray(
            buf if shown is None else np.where(buf == shown, np.uint8(CLEAR), buf)
        )
        shown = buf
        frame.putpalette(palette.getpalette())
        frames.append(frame)
    times = [10 * round(i * PERIOD / (10 * FRAMES)) for i in range(FRAMES + 1)]
    frames[0].save(
        stream,
        format="GIF",
        save_all=True,
        append_images=frames[1:],
        duration=np.diff(times).tolist(),
        loop=0,
        disposal=1,
        transparency=CLEAR,
        optimize=False,
    )


if __name__ == "__main__":
    cv.setNumThreads(2)
    image = read_photo(io.BytesIO(sys.stdin.buffer.read(20_000_001)))
    subjects = layout(segment(image))
    if not subjects:
        sys.exit(3)
    encode(background(image, subjects), subjects, sys.stdout.buffer)
