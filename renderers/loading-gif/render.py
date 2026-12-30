"""从标准输入读取一张静态照片，给指定方框里的元素加圈并输出循环 GIF；没有方框时自行找元素。"""

import hashlib
import io
import json
import math
import sys
from pathlib import Path

import cv2 as cv
import numpy as np
import onnxruntime as ort
from PIL import Image, ImageOps

# 固定 YOLO11s-seg 权重。只用它找元素的轮廓，不看它判断的种类。
MODEL_SHA256 = "8f1d774af7212af31a43c6a658660c7beeee89b04bc669bf7583680f97ffc694"
SIDE = 640
# 同一张照片按三种大小各识别一遍，占满画面的插画缩小后更容易认出。
ZOOMS = (1, 0.6, 0.42)
# 有多大把握那里是一个元素：有方框对照时放宽，自行找元素时收紧。
FAINT = 0.05
SURE = 0.45
# 元素占画面的比例。太小是碎片，太大是背景。
AREAS = (0.004, 0.012, 0.85)
# 轮廓和方框的吻合程度，达到前者直接采用，低于后者放弃。
FIT = (0.6, 0.25)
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


def prepare(photo, zoom=1):
    # 等比缩放后居中补灰边，保持照片中物体的比例。
    h, w = photo.shape[:2]
    scale = SIDE * zoom / max(h, w)
    width, height = max(1, round(w * scale)), max(1, round(h * scale))
    left, top = (SIDE - width) // 2, (SIDE - height) // 2
    padded = np.full((SIDE, SIDE, 3), 114, dtype=np.uint8)
    padded[top : top + height, left : left + width] = cv.resize(photo, (width, height))
    tensor = (
        np.ascontiguousarray(padded.transpose(2, 0, 1)[None], dtype=np.float32) / 255
    )
    return tensor, (left, top, width, height, scale)


def detect(predictions, prototypes, shape, padding, least=SURE):
    """返回一次识别中的全部元素：把握和掩膜。"""
    h, w = shape
    left, top, width, height, scale = padding
    # 把各种类的把握加起来：不确定是猫是狗，也能确定那里有个东西。
    scores = np.minimum(predictions[:, 4:84].sum(axis=1), 1)
    boxes = predictions[:, :4].copy()
    boxes[:, :2] -= boxes[:, 2:] / 2
    basis = prototypes.reshape(32, -1)
    for i in cv.dnn.NMSBoxes(boxes.tolist(), scores.tolist(), least, 0.55):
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
        if AREAS[0] <= mask.mean() <= AREAS[2]:
            yield float(scores[i]), mask


def select_masks(items):
    """自行找元素：按把握从高到低取，同一处只留一个。"""
    masks = []
    for score, mask in sorted(items, key=lambda item: -item[0]):
        if score < SURE or mask.mean() < AREAS[1]:
            continue
        size = mask.sum()
        if all(
            np.count_nonzero(mask & other) < 0.5 * min(size, other.sum())
            for other in masks
        ):
            masks.append(mask)
    return masks


def ellipse(size):
    return cv.getStructuringElement(cv.MORPH_ELLIPSE, (size, size))


def area(box):
    return max(0, box[2] - box[0]) * max(0, box[3] - box[1])


def shared(a, b):
    return area([*np.maximum(a[:2], b[:2]), *np.minimum(a[2:], b[2:])])


def fit(mask, box):
    """轮廓和方框的吻合程度，0 到 1；细碎或空心的轮廓得分低。"""
    x, y, w, h = cv.boundingRect(mask)
    if not w:
        return 0
    bounds = (x, y, x + w, y + h)
    both = shared(bounds, box)
    ratio = both / (area(bounds) + area(box) - both)
    if ratio < FIT[1]:
        return 0
    part = np.pad(mask[y : y + h, x : x + w], 1)
    kernel = ellipse(max(3, int(math.sqrt(part.sum()) / 12)) | 1)
    opened = cv.morphologyEx(part, cv.MORPH_OPEN, kernel).sum()
    closed = cv.morphologyEx(part, cv.MORPH_CLOSE, kernel).sum()
    hull = cv.contourArea(cv.convexHull(cv.findNonZero(part)))
    return ratio * opened / closed * min(1, part.sum() / (0.7 * max(hull, 1)))


def solid(mask):
    """补上轮廓里的空洞和窄缝，去掉零星碎块。"""
    size = max(3, int(math.sqrt(mask.sum()) / 14)) | 1
    # 四周留白后再合拢，贴着画面边缘的轮廓不会缺口。
    wide = cv.morphologyEx(np.pad(mask, size), cv.MORPH_CLOSE, ellipse(size))
    contours, _ = cv.findContours(wide, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_NONE)
    least = 0.05 * max(map(cv.contourArea, contours), default=0)
    result = np.zeros_like(wide)
    keep = [c for c in contours if cv.contourArea(c) >= least]
    cv.drawContours(result, keep, -1, 1, -1)
    return result[size:-size, size:-size].copy()


def cutout(photo, box, others):
    """模型没有合适的轮廓时，按颜色从方框里抠出元素。"""
    h, w = photo.shape[:2]
    x1, y1, x2, y2 = box
    dx, dy = 0.2 * (x2 - x1) + 6, 0.2 * (y2 - y1) + 6
    left, top = int(max(0, x1 - dx)), int(max(0, y1 - dy))
    right, bottom = int(min(w, x2 + dx)), int(min(h, y2 + dy))
    crop = photo[top:bottom, left:right]
    scale = min(1, 240 / max(crop.shape[:2]))
    small = cv.resize(crop, None, fx=scale, fy=scale, interpolation=cv.INTER_AREA)
    small = cv.bilateralFilter(small, 7, 40, 7)

    def region(value):
        u1, v1, u2, v2 = (np.subtract(value, (left, top, left, top)) * scale).round()
        return slice(max(0, int(v1)), int(v2)), slice(max(0, int(u1)), int(u2))

    # 方框外是背景，正中一小块是元素，方框里的其他元素不算。
    marks = np.full(small.shape[:2], cv.GC_BGD, np.uint8)
    rows, columns = region(box)
    marks[rows, columns] = cv.GC_PR_FGD
    if np.mean(marks == cv.GC_BGD) < 0.02:
        marks[:2] = marks[:, :2] = marks[:, -2:] = cv.GC_BGD
    center = (columns.start + columns.stop) // 2, (rows.start + rows.stop) // 2
    axes = (
        max(1, (columns.stop - columns.start) // 7),
        max(1, (rows.stop - rows.start) // 7),
    )
    cv.ellipse(marks, center, axes, 0, 0, 360, cv.GC_FGD, -1)
    for other in others:
        marks[region(other)] = cv.GC_BGD
    empty = np.zeros((h, w), np.uint8)
    front = (marks == cv.GC_FGD) | (marks == cv.GC_PR_FGD)
    if not front.any() or front.all():
        return empty
    cv.setRNGSeed(1)
    models = np.zeros((1, 65)), np.zeros((1, 65))
    cv.grabCut(small, marks, None, *models, 5, cv.GC_INIT_WITH_MASK)
    mask = ((marks == cv.GC_FGD) | (marks == cv.GC_PR_FGD)).astype(np.uint8)
    mask = cv.morphologyEx(mask, cv.MORPH_CLOSE, ellipse(9))
    mask = cv.morphologyEx(mask, cv.MORPH_OPEN, ellipse(5))
    size = (right - left, bottom - top)
    empty[top:bottom, left:right] = cv.resize(mask * 255, size) > 127
    return empty


def match(photo, items, boxes):
    """给每个方框配一个轮廓，优先用模型的，都不合适时按颜色抠。"""
    masks = []
    for box in boxes:
        best, mask = max(
            ((fit(mask, box), mask) for _, mask in items),
            key=lambda item: item[0],
            default=(0, None),
        )
        if best < FIT[0]:
            inside = [
                other
                for other in boxes
                if area(other) < 0.6 * area(box)
                and shared(other, box) > 0.3 * area(other)
            ]
            cut = cutout(photo, box, inside)
            score = fit(cut, box)
            if score > best:
                best, mask = score, cut
        if best >= FIT[1]:
            masks.append(solid(mask))
    # 从大到小归并：大半被更大的元素裹住时跟着它一起模糊，不单独加圈。
    kept = {}
    for i in sorted(range(len(masks)), key=lambda i: -int(masks[i].sum())):
        mask = masks[i]
        host = max(kept, key=lambda j: int((mask & kept[j]).sum()), default=None)
        if host is not None and (mask & kept[host]).sum() > 0.5 * mask.sum():
            kept[host] = kept[host] | mask
            continue
        # 只有少量重叠时，重叠处归较小的元素。
        kept = {j: other & (1 - mask) for j, other in kept.items()}
        kept[i] = mask
    return [kept[i] for i in sorted(kept)]


def segment(photo, boxes):
    model = open_model()
    items = []
    for zoom in ZOOMS:
        tensor, padding = prepare(photo, zoom)
        predictions, prototypes = model.run(None, {"images": tensor})
        items += detect(
            predictions[0].T,
            prototypes[0],
            photo.shape[:2],
            padding,
            FAINT if boxes else SURE,
        )
    h, w = photo.shape[:2]
    # 方框坐标以千分之一为单位。
    scaled = [np.multiply(box, (w, h, w, h)) / 1000 for box in boxes]
    # 方框全都对不上轮廓时，仍自行找元素。
    return layout(match(photo, items, scaled)) or layout(select_masks(items))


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
    targets = json.loads(sys.argv[1]) if len(sys.argv) > 1 else []
    subjects = segment(image, targets)
    if not subjects:
        sys.exit(3)
    encode(background(image, subjects), subjects, sys.stdout.buffer)
