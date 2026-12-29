"""从同一玩偶逐格抬手的九个姿势中取出左右手臂，错开半拍合成跨年慢拍 GIF。"""

import io
import math
import sys
from dataclasses import dataclass

import cv2 as cv
import numpy as np
from PIL import Image

SIDE = 640
# 找手掌和画数字沿用 1024 的坐标。
SCALE = 1024 / SIDE
# 下巴以下才允许变化，脸和天空始终来自第一格。
CHIN = 376
# 模型画的格线可能偏一两个像素，每格裁掉一圈再放大。
TRIM = 8
FRAMES = 24
PERIOD = 970


class NoArms(ValueError):
    pass


def smooth(t):
    t = np.clip(t, 0, 1)
    return t * t * (3 - 2 * t)


def blur(a, sigma):
    return cv.GaussianBlur(a, (0, 0), sigma)


def oval(size):
    return cv.getStructuringElement(cv.MORPH_ELLIPSE, (size, size))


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


def align(sheet):
    # 九格独立绘制，以中间一格为准，按头部和天空校正平移；差别过大说明不是同一画面。
    panels = [
        cv.resize(
            sheet[y + TRIM : y + SIDE - TRIM, x + TRIM : x + SIDE - TRIM],
            (SIDE, SIDE),
            interpolation=cv.INTER_CUBIC,
        )
        for y in range(0, 3 * SIDE, SIDE)
        for x in range(0, 3 * SIDE, SIDE)
    ]
    base = panels[4]
    gray = cv.cvtColor(base, cv.COLOR_RGB2GRAY).astype(np.float32)
    still = np.zeros((SIDE, SIDE), np.uint8)
    still[20:CHIN, 20:-20] = 1
    stop = (cv.TERM_CRITERIA_EPS + cv.TERM_CRITERIA_COUNT, 60, 1e-5)
    result = []
    for panel in panels:
        if panel is base:
            result.append(base)
            continue
        other = cv.cvtColor(panel, cv.COLOR_RGB2GRAY).astype(np.float32)
        try:
            _, shift = cv.findTransformECC(
                gray, other, np.eye(2, 3, dtype=np.float32), cv.MOTION_TRANSLATION, stop, still, 3
            )
        except cv.error:
            raise NoArms() from None
        if np.abs(shift[:, 2]).max() > 16:
            raise NoArms()
        moved = cv.warpAffine(
            panel,
            shift,
            (SIDE, SIDE),
            flags=cv.INTER_CUBIC | cv.WARP_INVERSE_MAP,
            borderMode=cv.BORDER_REPLICATE,
        )
        if change(base, moved)[20:CHIN, 20:-20].mean() > 16:
            raise NoArms()
        result.append(moved)
    return result


def change(a, b):
    a, b = (blur(v.astype(np.float32), 3) for v in (a, b))
    return np.linalg.norm(a - b, axis=2)


def enlarge(photo):
    return cv.resize(photo, (1024, 1024), interpolation=cv.INTER_CUBIC)


def follow(photos, hand):
    # 从中间一格向两端逐格找同一只手，相邻格形状最接近。
    hands = {4: hand}
    for step in (1, -1):
        for i in range(4 + step, 4 + 5 * step, step):
            x, y, r = hands[i - step]
            patch = photos[i - step][y - r : y + r, x - r : x + r]
            left, top = max(0, x - r - 40), max(0, y - r - 110)
            area = photos[i][top : y + r + 110, left : x + r + 40]
            if min(area.shape[0] - patch.shape[0], area.shape[1] - patch.shape[1]) < 0:
                raise NoArms()
            score = cv.matchTemplate(area, patch, cv.TM_CCOEFF_NORMED)
            _, best, _, (u, v) = cv.minMaxLoc(score)
            u, v = left + u + r, top + v + r
            if best < 0.5 or v < r or v + r > 1024 or u < r or u + r > 1024:
                raise NoArms()
            hands[i] = u, v, r
    return [hands[i] for i in range(9)]


class Arm:
    """一侧手臂：每个高度都来自模型，相邻高度之间由双向光流过渡。"""

    def __init__(self, panels, photos, hands, bounds):
        # 按实测高度排列，不依赖模型是否逐格均匀，几乎相同的格子只留一个。
        order = sorted(range(9), key=lambda i: -hands[i][1])
        picks = [order[0]]
        for i in order[1:]:
            if hands[picks[-1]][1] - hands[i][1] >= 4:
                picks.append(i)
        points = np.float32([hands[i][:2] for i in picks]) / SCALE
        self.heights = points[:, 1]
        gaps = -np.diff(self.heights)
        if len(picks) < 4 or not 32 < gaps.sum() < 220 or gaps.max() > 64:
            raise NoArms()
        if np.ptp(points[:, 0]) > 64:
            raise NoArms()
        # 数字横向固定，立在手掌上沿；取中位数，不受单格误差影响。
        self.x = float(points[:, 0].mean())
        tops = [palm_top(photos[i], hands[i]) / SCALE for i in picks]
        self.top = float(np.median(tops - self.heights))

        base = panels[4].astype(np.float32)
        views = [panels[i] for i in picks]
        area = np.max([change(v, w) for v, w in zip(views, views[1:])], axis=0)
        area = np.maximum(area, change(views[0], views[-1]))
        area = np.maximum(area, change(views[0], views[len(views) // 2]))
        area = (area > 18).astype(np.uint8)
        area[:CHIN] = 0
        area[:, : bounds[0]] = 0
        area[:, bounds[1] :] = 0
        area = cv.morphologyEx(area, cv.MORPH_CLOSE, oval(21))
        area = cv.morphologyEx(area, cv.MORPH_OPEN, oval(9))
        shapes, _ = cv.findContours(area, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_NONE)
        # 移动范围必须覆盖最高处的手掌，排除草地等零散差异。
        spot = tuple(float(v) for v in points[-1])
        shapes = [c for c in shapes if cv.pointPolygonTest(c, spot, True) > -12]
        if not shapes:
            raise NoArms()
        shape = max(shapes, key=cv.contourArea)
        if not 0.01 < cv.contourArea(shape) / SIDE**2 < 0.3:
            raise NoArms()
        mask = np.zeros((SIDE, SIDE), np.uint8)
        cv.drawContours(mask, [shape], -1, 1, cv.FILLED)
        alpha = blur(cv.dilate(mask, oval(17)).astype(np.float32), 4)
        # 羽化不能越过下巴，也不能进入另一侧。
        alpha *= smooth((np.arange(SIDE)[:, None] - CHIN) / 14)
        x = np.arange(SIDE)
        alpha *= smooth((x - bounds[0]) / 8 + (bounds[0] == 0))
        alpha *= smooth((bounds[1] - x) / 8 + (bounds[1] == SIDE))
        alpha = np.where(alpha < 0.01, 0, alpha).astype(np.float32)
        left, top, width, height = cv.boundingRect((alpha > 0).astype(np.uint8))
        # 只在手臂附近计算，四周留出取样余量。
        x0, y0 = max(0, left - 24), max(0, top - 24)
        self.box = np.s_[y0 : top + height + 24, x0 : left + width + 24]
        self.alpha = alpha[self.box][..., None]
        self.base = base[self.box]
        self.views = {}
        self.keys = [self.base + (v[self.box] - self.base) * self.alpha for v in views]
        grays = [
            cv.cvtColor(np.clip(k, 0, 255).astype(np.uint8), cv.COLOR_RGB2GRAY) for k in self.keys
        ]
        centres = points - np.float32((x0, y0))
        radius = hands[4][2] / SCALE
        self.moves = []
        for a, b, m, n in zip(grays, grays[1:], centres, centres[1:]):
            # 手的位移已知，先按它对齐再求细节，不会跟丢。
            self.moves.append((track(a, b, m, radius, n - m), track(b, a, n, radius, m - n)))

    def height(self, lift):
        return float(self.heights[0] + (self.heights[-1] - self.heights[0]) * lift)

    def view(self, lift):
        # 上升和落下经过相同高度，画面可以复用。
        lift = round(lift, 6)
        if lift not in self.views:
            self.views[lift] = self.blend(lift)
        return self.views[lift]

    def blend(self, lift):
        """取 0 到 1 的抬手高度，各格高度不均匀时按实测位置取格。"""
        places = np.arange(len(self.keys))
        place = float(np.interp(-self.height(lift), -self.heights, places))
        i = min(int(place), len(self.keys) - 2)
        t = place - i
        if t < 0.02:
            return self.keys[i]
        if t > 0.98:
            return self.keys[i + 1]
        # 交接集中在中段，减少两张图叠在一起的时间。
        mix = float(smooth((t - 0.3) / 0.4))
        rise, fall = self.moves[i]
        view = advance(self.keys[i], rise, t) * (1 - mix)
        return view + advance(self.keys[i + 1], fall, 1 - t) * mix

    def draw(self, frame, lift):
        frame[self.box] += (self.view(lift) - self.base) * (self.alpha > 0)


def locate(sheet):
    panels = align(sheet)
    photos = [enlarge(p) for p in panels]
    hands = [tuple(int(v) for v in hand[:3]) for hand in pair(photos[4])]
    middle = round((hands[0][0] + hands[1][0]) / 2 / SCALE)
    sides = [(0, middle), (middle, SIDE)]
    return panels[4], [
        Arm(panels, photos, follow(photos, hand), side) for hand, side in zip(hands, sides)
    ]


def grid(shape):
    y, x = np.indices(shape[:2], dtype=np.float32)
    return np.dstack((x, y))


def sample(image, points):
    return cv.remap(image, points, None, cv.INTER_LINEAR, borderMode=cv.BORDER_REPLICATE)


def track(a, b, centre, radius, move):
    points = grid(a.shape)
    distance = np.linalg.norm(points - np.float32(centre), axis=2)
    guide = smooth(1 - (distance - 1.25 * radius) / (1.5 * radius))
    guide = guide[..., None].astype(np.float32) * move
    flow = cv.DISOpticalFlow_create(cv.DISOPTICAL_FLOW_PRESET_MEDIUM)
    flow.setFinestScale(1)
    detail = flow.calc(a, sample(b, points + guide), None)
    total = detail + sample(guide, points + detail)
    # 光流在手臂边缘会突然断开，直接使用会撕出碎块，平滑成连续位移。
    total = np.dstack([cv.medianBlur(v, 5) for v in cv.split(total)])
    return Motion(blur(total, 9), np.float32(centre), radius, move)


@dataclass
class Motion:
    flow: np.ndarray
    centre: np.ndarray
    radius: float
    move: np.ndarray


def advance(image, motion, amount):
    # 反查每个像素从哪里移来，从手掌的位移开始找，手始终在最前。
    # 位移场已经平滑，用一半分辨率求解再放大。
    height, width = image.shape[:2]
    size = ((width + 1) // 2, (height + 1) // 2)
    ratio = np.float32((width / size[0], height / size[1]))
    points = (grid(size[::-1]) + 0.5) * ratio - 0.5
    distance = np.linalg.norm(points - motion.centre - amount * motion.move, axis=2)
    near = smooth(1 - (distance - motion.radius) / motion.radius)[..., None]
    drift = -amount * near.astype(np.float32) * motion.move
    for _ in range(12):
        drift = 0.4 * drift - 0.6 * amount * sample(motion.flow, points + drift)
    drift = cv.resize(drift, (width, height), interpolation=cv.INTER_LINEAR)
    return sample(image, grid(image.shape) + drift)


def palm_top(photo, hand):
    # 数字立在手掌上沿；平摊的手比圆拳头矮，不能只按半径估计。
    x, y, r = hand
    lab = blur(cv.cvtColor(photo, cv.COLOR_RGB2LAB).astype(np.float32), 2)
    half = round(0.35 * r)
    rows = np.arange(round(y - 1.05 * r), round(y - 0.1 * r))
    line = lab[:, x - half : x + half].mean(axis=1)
    edge = np.linalg.norm(line[rows + 5] - line[rows - 5], axis=1)
    return int(rows[edge.argmax()])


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


def put(frame, item, x, y):
    # 以数字底边中点定位，支持不足一个像素的移动。
    keep, fill, pad, width, height = item
    left = math.floor(x - (pad + width / 2) / SCALE) - 2
    top = math.floor(y - (pad + height) / SCALE) - 2
    size = tuple(math.ceil(v / SCALE) + 5 for v in keep.shape[1::-1])
    turn = np.float32(
        [
            [1 / SCALE, 0, x - left - (pad + width / 2) / SCALE],
            [0, 1 / SCALE, y - top - (pad + height) / SCALE],
        ]
    )
    keep = cv.warpAffine(keep[..., 0], turn, size, flags=cv.INTER_LINEAR, borderValue=1)
    fill = cv.warpAffine(fill, turn, size, flags=cv.INTER_LINEAR)
    # 数字可能略微超出画面。
    a, b = max(0, -left), max(0, -top)
    c, d = min(size[0], SIDE - left), min(size[1], SIDE - top)
    area = frame[top + b : top + d, left + a : left + c]
    area *= keep[b:d, a:c, None]
    area += fill[b:d, a:c]


def animate(sheet, stream):
    base, arms = locate(sheet)
    left, right = arms
    # 数字沿用 1024 的坐标绘制，粘贴时缩小。
    step = min(142, (left.x * SCALE - 74) / 3)
    items = []
    for c in "20267":
        keep, fill, *size = digit(c, round(step * 0.80), round(min(143, step * 1.22)))
        # 缩小前先略微柔化，避免边缘闪烁。
        items.append((blur(keep, 0.5).reshape(keep.shape), blur(fill, 0.5), *size))
    sink = 9

    def picture(index):
        frame = base.astype(np.float32)
        spots = []
        for arm, start in ((left, 0), (right, 0.5)):
            lift = 0.5 - 0.5 * math.cos(2 * math.pi * (index / FRAMES + start))
            arm.draw(frame, lift)
            # 数字只随手直上直下。
            spots.append((arm.x, arm.height(lift) + arm.top + sink))
        level = left.height(0.5) + left.top + sink
        for j in range(3):
            put(frame, items[j], left.x - (3 - j) * step / SCALE, level)
        for item, (x, y) in zip(items[3:], spots):
            put(frame, item, x, y)
        return np.clip(np.rint(frame), 0, 255).astype(np.uint8)

    # 固定色板和颗粒，避免背景跳色。
    images = [picture(i) for i in range(FRAMES)]
    palette = Image.fromarray(np.hstack(images[::6])).quantize(colors=256)
    noise = np.random.default_rng(33).normal(0, 2.55, (SIDE, SIDE)).astype(np.float32)
    noise -= blur(noise, 1.4)
    frames = [
        Image.fromarray(
            np.clip(f + noise[:, :, None] + 0.5, 0, 255).astype(np.uint8)
        ).quantize(palette=palette, dither=0)
        for f in images
    ]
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
            if image.size != (3 * SIDE, 3 * SIDE) or getattr(image, "n_frames", 1) != 1:
                sys.exit(2)
            animate(np.asarray(image.convert("RGB")), sys.stdout.buffer)
    except NoArms:
        sys.exit(3)
