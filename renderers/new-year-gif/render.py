"""从毛绒玩偶底图定位双臂，固定肩部、带动前臂合成跨年慢拍 GIF。"""

import io
import math
import sys
from dataclasses import dataclass

import cv2 as cv
import numpy as np
from PIL import Image

SIDE = 1024
FRAMES = 24
PERIOD = 970


class NoArms(ValueError):
    pass


def smooth(t):
    t = np.clip(t, 0, 1)
    return t * t * (3 - 2 * t)


def blur(a, sigma):
    return cv.GaussianBlur(a, (0, 0), sigma)


def candidates(photo):
    # 亮色圆爪在不同背景上的向外梯度。按周长归一化，避免大圆占优。
    gray = cv.cvtColor(
        cv.resize(photo, (256, 256), interpolation=cv.INTER_AREA), cv.COLOR_RGB2GRAY
    )
    gray = blur(gray.astype(np.float32), 1.35)
    gx, gy = (cv.Sobel(gray, cv.CV_32F, i, 1 - i, scale=0.125) for i in (1, 0))
    den = np.sqrt(gx * gx + gy * gy + 2.4**2)
    gx /= den
    gy /= den
    points = []
    for r in range(12, 28):
        y, x = np.mgrid[-r - 5 : r + 6, -r - 5 : r + 6].astype(np.float32)
        d = np.hypot(x, y)
        ring = np.exp(-0.5 * ((d - r) / 1.55) ** 2)
        ring /= -ring.sum() * r
        vote = cv.filter2D(gx, -1, x * ring) + cv.filter2D(gy, -1, y * ring)
        peaks = (
            (vote == cv.dilate(vote, np.ones((11, 11), np.uint8)))
            & (vote > 0.51)
            & (gray > 120)
        )
        for y, x in zip(*np.where(peaks)):
            if 155 <= y <= 230 and 70 < x < 254 - r and y + r < 251:
                points.append(
                    (float(vote[y, x]), int(x * 4 + 2), int(y * 4 + 2), r * 4)
                )
    return sorted(points, reverse=True)[:160]


def pair(photo):
    # 成对筛选，抑制领结、纽扣及衣领等单侧误检。
    picks = candidates(photo)
    matches = []
    for a, x, y, r in picks:
        for b, u, v, s in picks:
            if (
                not 200 < u - x < 620
                or abs(y - v) > min(r, s) * 0.73
                or min(r, s) < 0.67 * max(r, s)
            ):
                continue
            score = a + b - 0.42 * abs(math.log(r / s)) - 0.32 * abs(y - v) / max(r, s)
            score -= 0.005 * (max(r - 80, 0) + max(s - 80, 0))
            matches.append((score, (x, y, r), (u, v, s)))
    if not matches or max(matches)[0] < 1.18:
        raise NoArms()
    return max(matches)[1:]


@dataclass
class Arm:
    x: int
    y: int
    radius: int
    shoulder: tuple[int, int]
    outline: np.ndarray
    palm: np.ndarray


def trace(lab, point):
    # 用径向颜色梯度跟踪下半圈手掌和袖口，再沿两侧向上找肩缝。
    x, y, r = point

    def sample(u, v):
        return cv.remap(
            lab,
            u.astype(np.float32),
            v.astype(np.float32),
            cv.INTER_LINEAR,
            borderMode=cv.BORDER_REPLICATE,
        )

    def contrast(a, b):
        return np.minimum(np.linalg.norm(a - b, axis=2), 66)

    hand = palm_edge(lab, point)
    angles = np.linspace(-0.15 * math.pi, 1.15 * math.pi, 90)[:, None]
    c, s = np.cos(angles), np.sin(angles)
    distances = np.arange(round(0.96 * r), round(2.1 * r), 2)[None, :]

    def radial(offset):
        return sample(x + c * (distances + offset), y + s * (distances + offset))

    scores = contrast(radial(-7), radial(7))
    # 掌缘通常比袖口更醒目，压低它的得分，有袖口时取外侧的袖口边。
    turn = np.arctan2(hand[:, 1] - y, hand[:, 0] - x)
    rim = np.interp(
        angles, np.unwrap(turn), np.hypot(*(hand - (x, y)).T), period=2 * math.pi
    )
    scores = scores * np.where(distances < rim + 0.14 * r, 0.45, 1)
    scores -= 24 * (distances / r - 1.34) ** 2
    # 连续路径避免被毛发纹理带偏
    path = seam(scores, 4.5)
    radius = distances[0, path][:, None]
    palm = np.hstack((x + c * radius, y + s * radius))
    if np.mean(scores[np.arange(len(path)), path]) < 9:
        raise NoArms()
    rows = np.arange(round(y - 0.68 * r), round(y - 2.95 * r), -3)[:, None]

    def edge(start):
        cols = np.arange(max(2, x - 2 * r), min(SIDE - 2, x + 2 * r), 3)[None, :]
        u, v = np.broadcast_arrays(cols, rows)
        energy = contrast(sample(u - 6, v), sample(u + 6, v))
        # 上臂可以内收，不能跨到另一条手臂
        target = x + (start - x) * np.clip(1 - 0.15 * ((y - rows) / r - 0.7), 0.55, 1)
        energy -= 18 * ((cols - target) / r) ** 2
        energy -= 42 * np.maximum(0, np.abs(cols - x) / r - 1.26) ** 2
        energy -= 55 * np.maximum(0, 0.39 - (cols - x) * np.sign(start - x) / r)
        energy[0] -= 6 * np.abs(cols[0] - start)
        return cols[0, seam(energy, 4.5)]

    left = edge(palm[-1, 0])
    right = edge(palm[0, 0])
    span = right - left
    if np.median(span) < 0.65 * r or np.median(span) > 3.55 * r:
        raise NoArms()
    u = left[:, None] + span[:, None] * np.linspace(0.18, 0.82, 17)
    v = np.broadcast_to(rows, u.shape)
    cross = contrast(sample(u, v - 8), sample(u, v + 8)).mean(axis=1)
    stop = int(
        np.argmax(
            cross - 52 * ((y - rows[:, 0]) / r - 2.48) ** 2 - 55 * (span < 0.7 * r)
        )
    )
    if stop < 6 or np.min(span[: stop + 1]) < r * 0.2:
        raise NoArms()
    # 手掌以上仍须有连续的真实袖口边界，排除背景里孤立的两个圆点。
    band = (y - rows[:, 0] > 1.18 * r) & (np.arange(len(rows)) <= stop)
    edges = np.column_stack((left, right))[band]
    levels = np.broadcast_to(rows[band], edges.shape)
    strength = contrast(sample(edges - 6, levels), sample(edges + 6, levels))
    if not strength.size or np.mean(strength > 10) < 0.35:
        raise NoArms()
    shoulder = (int((left[stop] + right[stop]) / 2), int(rows[stop, 0]))

    def sides(xs):
        return np.column_stack([xs[: stop + 1], rows[: stop + 1, 0]])

    outline = np.vstack([palm, sides(left), sides(right)[::-1]])
    return Arm(x, y, r, shoulder, np.rint(outline).astype(np.int32), hand)


def seam(scores, penalty):
    # 动态规划取边缘响应高且相邻采样点偏移小的轮廓
    idx = np.arange(scores.shape[1])
    cost = penalty * (idx[:, None] - idx) ** 2
    prev = scores[0]
    links = []
    for row in scores[1:]:
        values = prev[None, :] - cost
        links.append(values.argmax(axis=1))
        prev = row + values.max(axis=1)
    result = [int(prev.argmax())]
    for link in reversed(links):
        result.append(link[result[-1]])
    return result[::-1]


def locate(photo):
    a, b = pair(photo)
    lab = blur(cv.cvtColor(photo, cv.COLOR_RGB2LAB).astype(np.float32), 3)
    arms = [trace(lab, p) for p in (a, b)]
    if arms[0].outline[:, 0].max() >= arms[1].outline[:, 0].min():
        raise NoArms()
    return arms


def palm_edge(lab, point):
    # 与袖口轮廓分开追踪掌缘，优先选掌心由亮到暗的闭合边界。
    x, y, r = point
    angle = np.arange(144)[:, None] * (2 * math.pi / 144)
    dx, dy = np.cos(angle), np.sin(angle)
    dist = np.arange(round(0.73 * r), round(1.34 * r))[None, :]

    def at(offset):
        return cv.remap(
            lab,
            (x + dx * (dist + offset)).astype(np.float32),
            (y + dy * (dist + offset)).astype(np.float32),
            cv.INTER_LINEAR,
            borderMode=cv.BORDER_REPLICATE,
        )

    delta = at(-5) - at(5)
    strength = 0.55 * np.linalg.norm(delta, axis=2) + 0.45 * delta[:, :, 0]
    score = np.minimum(strength, 60) - 440 * (dist / r - 1.042) ** 2
    # 在首尾重复一小段以消除闭合处的跳变。
    path = seam(np.pad(score, ((18, 18), (0, 0)), mode="wrap"), 3.8)[18:-18]
    radius = dist[0, path][:, None]
    return np.rint(np.hstack((x + dx * radius, y + dy * radius))).astype(np.int32)


class Forearm:
    """只移动手掌和袖子这一层，沿手臂向肩部连续归零，衣服和背景保持不动。"""

    def __init__(self, arm):
        self.arm = arm
        x, y, r = arm.x, arm.y, arm.radius
        mask = np.zeros((SIDE, SIDE), np.uint8)
        cv.fillPoly(mask, [arm.outline], 1)
        cv.fillPoly(mask, [arm.palm], 1)
        cv.circle(mask, (x, y), r, 1, -1)
        outside = cv.distanceTransform(1 - mask, cv.DIST_L2, 5)
        # 轮廓外留出绒毛的宽度，再羽化接缝。
        self.alpha = smooth(1 - (outside - 0.15 * r) / (0.1 * r)).astype(np.float32)
        rows = np.arange(SIDE, dtype=np.float32)
        # 掌根以下整体移动，越靠近肩部位移越小。
        top, wrist = arm.shoulder[1], y - 0.8 * r
        self.along = smooth((rows - top) / (wrist - top))

    def spot(self, lift):
        return self.arm.x, round(self.arm.y - 0.67 * self.arm.radius + lift)


def uncover(photo, arms):
    # 手臂移开后露出的窄边，用轮廓外侧的镜像纹理补上。
    hole = np.maximum.reduce([arm.alpha for arm in arms]) >= 1
    _, labels = cv.distanceTransformWithLabels(
        hole.astype(np.uint8), cv.DIST_L2, 5, labelType=cv.DIST_LABEL_PIXEL
    )
    edge = np.zeros((labels.max() + 1, 2), np.float32)
    v, u = np.where(~hole)
    edge[labels[v, u]] = np.column_stack((u, v))
    y, x = np.indices(hole.shape, dtype=np.float32)
    near = edge[labels]
    fill = cv.remap(
        photo,
        2 * near[..., 0] - x,
        2 * near[..., 1] - y,
        cv.INTER_LINEAR,
        borderMode=cv.BORDER_REFLECT_101,
    )
    return np.where(hole[..., None], fill, photo)


def bend(photo, still, arms, lifts):
    x, y = np.meshgrid(*[np.arange(SIDE, dtype=np.float32)] * 2)
    rows = y[:, 0]
    frame = still.astype(np.float32)
    for arm, lift in zip(arms, lifts):
        # 位移只随行变化，反解来源行后手掌保持原有形状。
        source = np.interp(rows, rows + lift * arm.along, rows).astype(np.float32)
        source = np.broadcast_to(source[:, None], y.shape).copy()
        layer = cv.remap(photo, x, source, cv.INTER_CUBIC, borderMode=cv.BORDER_REPLICATE)
        alpha = cv.remap(arm.alpha, x, source, cv.INTER_LINEAR)[..., None]
        frame += (layer - frame) * alpha
    return np.rint(frame).astype(np.uint8)


def digit(c, width, height):
    # 使用闭合字形，保持首版的粗笔画、平切端点与浅色立体边。
    paths = {
        "0": [
            [
                (50, 0),
                (83, 0, 99, 25, 99, 70),
                (99, 115, 82, 140, 49, 140),
                (16, 140, 1, 114, 1, 71),
                (1, 26, 19, 0, 50, 0),
            ],
            [
                (50, 28),
                (39, 28, 37, 45, 37, 71),
                (37, 97, 40, 112, 50, 112),
                (60, 112, 63, 98, 63, 69),
                (63, 42, 60, 28, 50, 28),
            ],
        ],
        "2": [
            [
                (4, 12),
                (24, -1, 45, -2, 60, 1),
                (94, 6, 106, 40, 85, 67),
                (76, 80, 52, 96, 44, 108),
                (99, 108),
                (99, 139),
                (1, 139),
                (1, 122),
                (1, 93, 31, 74, 48, 58),
                (66, 41, 58, 28, 42, 29),
                (28, 29, 14, 36, 4, 46),
            ]
        ],
        "6": [
            [
                (91, 5),
                (29, -15, 1, 27, 1, 78),
                (1, 118, 19, 140, 53, 140),
                (81, 140, 100, 119, 100, 91),
                (100, 57, 68, 37, 37, 59),
                (40, 30, 65, 20, 91, 34),
            ],
            [(37, 94), (37, 71, 66, 71, 66, 94), (66, 119, 37, 118, 37, 94)],
        ],
        "7": [
            [
                (1, 2),
                (99, 2),
                (99, 26),
                (71, 62, 59, 104, 55, 139),
                (15, 139),
                (21, 98, 41, 57, 61, 33),
                (1, 33),
            ]
        ],
    }
    src = np.zeros((600, 440), np.uint8)
    contours = []
    for start, *segments in paths[c]:
        points = [start]
        t = np.linspace(0, 1, 42)[:, None]
        for segment in segments:
            if len(segment) == 2:
                points.append(segment)
                continue
            a, b, end = np.array(segment).reshape(3, 2)
            points.extend(
                (1 - t) ** 3 * points[-1]
                + 3 * t * (1 - t) ** 2 * a
                + 3 * t * t * (1 - t) * b
                + t**3 * end
            )
        contours.append(np.rint(np.array(points) * 4 + 20).astype(np.int32))
    cv.fillPoly(src, contours, 255, cv.LINE_AA)
    x, y, w, h = cv.boundingRect(src)
    pad = 46
    mask = np.pad(
        cv.resize(
            src[y : y + h, x : x + w], (width, height), interpolation=cv.INTER_AREA
        ),
        pad,
    )
    a = mask.astype(np.float32) / 255
    shape = cv.distanceTransform((mask > 127).astype(np.uint8), cv.DIST_L2, 5)
    edge = blur(np.minimum(shape / 6, 1), 1.55)
    gy, gx = np.gradient(edge)
    y, x = np.indices(mask.shape)
    grain = np.random.default_rng(ord(c)).normal(0, 3.3, mask.shape)
    light = (gx * 45 + gy * 115 + grain)[..., None]
    fill = np.clip(
        [255.0, 252.0, 239.0] + light - ((y - pad) / height)[..., None] * [1, 12, 21],
        0,
        255,
    )
    outer = cv.dilate(a, cv.getStructuringElement(cv.MORPH_ELLIPSE, (6, 6)))
    alpha = np.zeros_like(a)
    rgb = np.zeros(fill.shape, np.float32)
    for col, m in [
        ([64, 18, 12], np.roll(blur(outer, 10), (13, 3), axis=(0, 1)) * 0.58),
        (
            [90, 43, 22],
            blur(np.maximum.reduce([np.roll(outer, k, axis=0) for k in range(9)]), 0.8)
            * 0.94,
        ),
        (
            [209, 144, 86],
            np.maximum.reduce([np.roll(a, k, axis=0) for k in range(1, 7)]),
        ),
        (fill, a),
    ]:
        alpha += m * (1 - alpha)
        rgb = rgb * (1 - m[..., None]) + np.array(col, np.float32) * m[..., None]
    return (1 - alpha)[..., None], rgb, pad, width, height


def put(frame, point, item):
    a, fill, pad, w, h = item
    x, y = point
    u = x - w // 2 - pad
    v = y - h - pad
    i = max(0, -u)
    j = min(a.shape[1], SIDE - u)
    tile = frame[v : v + a.shape[0], u + i : u + j]
    tile[:] = np.clip(tile * a[:, i:j] + fill[:, i:j], 0, 255).astype(np.uint8)


def animate(photo, stream):
    left, right = locate(photo)
    arms = [Forearm(a) for a in (left, right)]
    still = uncover(photo, arms)
    step = min(142, (left.x - 74) / 3)
    digits = [
        digit(c, round(step * 0.80), round(min(143, step * 1.22))) for c in "20267"
    ]
    amp = min(26.5, 0.326 * min(left.radius, right.radius))

    def picture(index):
        lift = amp * math.cos(2 * math.pi * index / FRAMES)
        lifts = (lift, -lift)
        frame = bend(photo, still, arms, lifts)
        spots = [arm.spot(d) for arm, d in zip(arms, lifts)]
        for j in range(3):
            put(
                frame,
                (
                    round(left.x - (3 - j) * step),
                    round(left.y - 0.67 * left.radius + amp),
                ),
                digits[j],
            )
        for spot, shape in zip(spots, digits[3:]):
            put(frame, spot, shape)
        return cv.resize(frame, (640, 640), interpolation=cv.INTER_AREA)

    # 两个半周期对称，只渲染一次，固定色板和颗粒避免背景跳色。
    images = [picture(i) for i in range(FRAMES // 2 + 1)]
    palette = Image.fromarray(np.hstack(images[::6])).quantize(colors=256)
    noise = np.random.default_rng(33).normal(0, 2.55, (640, 640)).astype(np.float32)
    noise -= blur(noise, 1.4)
    frames = [
        Image.fromarray(
            np.clip(f + noise[:, :, None] + 0.5, 0, 255).astype(np.uint8)
        ).quantize(palette=palette, dither=0)
        for f in images
    ]
    frames += frames[-2:0:-1]
    times = [10 * round(i * PERIOD / (10 * FRAMES)) for i in range(FRAMES + 1)]
    frames[0].save(
        stream,
        format="GIF",
        save_all=True,
        append_images=frames[1:],
        duration=np.diff(times).tolist(),
        loop=0,
        disposal=1,
        optimize=False,
    )


if __name__ == "__main__":
    cv.setNumThreads(2)
    try:
        with Image.open(
            io.BytesIO(sys.stdin.buffer.read(20_000_001)),
            formats=("PNG", "JPEG", "WEBP"),
        ) as image:
            if image.size != (SIDE, SIDE) or getattr(image, "n_frames", 1) != 1:
                sys.exit(2)
            animate(np.asarray(image.convert("RGB")), sys.stdout.buffer)
    except NoArms:
        sys.exit(3)
