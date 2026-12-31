"""从同一玩偶逐格抬手的十一个姿势中取出左右手臂和不动的身体，错开半拍合成跨年慢拍 GIF。"""

import io
import math
import sys

import cv2 as cv
import numpy as np
from PIL import Image

SIDE = 640
# 找手掌和画数字沿用 1024 的坐标。
SCALE = 1024 / SIDE
# 四列三行，前十一格是抬手，最后一格没有手臂，只用来对齐和找手。
COLUMNS, ROWS = 4, 3
POSES = COLUMNS * ROWS - 1
MIDDLE = POSES // 2
# 按头部校正镜头时只看这条线以上，下面的手臂每格都在动。
CHIN = 376
# 模型画的格线可能偏一两个像素，每格裁掉一圈再放大。
TRIM = 8
FRAMES = 28
PERIOD = 1120
# 左右手高度相差超过这么多的格子不用；两手各按自己的高度合成，小幅不同步不影响成品。
APART = 24


class NoArms(ValueError):
    pass


def smooth(t):
    t = np.clip(t, 0, 1)
    return t * t * (3 - 2 * t)


def blur(a, sigma):
    return cv.GaussianBlur(a, (0, 0), sigma)


def oval(size):
    return cv.getStructuringElement(cv.MORPH_ELLIPSE, (size, size))


def candidates(photo, dark):
    # 圆爪边缘的梯度：浅色手向外变暗，深色手向外变亮。按周长归一化，避免大圆占优。
    gray = cv.cvtColor(
        cv.resize(photo, (256, 256), interpolation=cv.INTER_AREA), cv.COLOR_RGB2GRAY
    )
    gray = blur(gray.astype(np.float32), 1.35)
    gx, gy = (cv.Sobel(gray, cv.CV_32F, i, 1 - i, scale=-0.125 if dark else 0.125) for i in (1, 0))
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
            & ((gray < 120) if dark else (gray > 120))
        )
        for y, x in zip(*np.where(peaks)):
            if 155 <= y <= 230 and 70 < x < 254 - r and y + r < 251:
                points.append(
                    (float(vote[y, x]), int(x * 4 + 2), int(y * 4 + 2), r * 4)
                )
    return sorted(points, reverse=True)[:160]


def pair(photos, moves):
    # 多数玩偶是浅色圆手，再找深色手；手掌摊平或颜色居中时轮廓认不出来，按移动找。
    # 每格的手大小差得多时，减底图的画面会跟偏，再只看原图试一次。
    tries = ((hands, both) for hands in choices(photos, moves) for both in (True, False))
    spare, least = None, None
    for hands, both in tries:
        try:
            tracks = [follow((photos, moves) if both else (photos,), hand) for hand in hands]
        except NoArms:
            continue
        # 圆形的肩膀、阴影不会动，手肘只移动一点，只有手会左右同步抬起一大段。
        off = uneven(tracks)
        kept = off < APART
        heights = np.float32([[y for _, y, _ in t] for t in tracks])[:, kept] / SCALE
        if kept.sum() < POSES - 3 or np.ptp(heights, axis=1).min() <= 80:
            continue
        if off.max() < 16:
            return tracks
        # 个别格子画偏时先留着，没有更同步的一对再用；丢格最少的优先。
        rank = (~kept).sum(), off[kept].mean()
        if spare is None or rank < least:
            spare, least = tracks, rank
    if spare is None:
        raise NoArms()
    return spare


def uneven(tracks):
    """每格左右手抬起的高度差多少，已扣除两手固定的高低差；有一只跟丢时为无穷大。"""
    left, right = (np.float32([y for _, y, _ in t]) / SCALE for t in tracks)
    return np.nan_to_num(np.abs(left - right - np.nanmedian(left - right)), nan=np.inf)


def choices(photos, moves):
    for dark in (False, True):
        yield from match(candidates(photos[MIDDLE], dark))
    try:
        yield seek(photos, moves)
    except NoArms:
        return


def seek(photos, moves):
    """手臂绕手肘抬起，胸前抬得最高的一块就是手；再在这一块里找最圆的轮廓作为手掌。"""
    small = [cv.resize(p, (320, 320), interpolation=cv.INTER_AREA) for p in moves]
    r = 18
    spots = []
    for x in range(70, 300, 8):
        for y in range(216, 276, 8):
            rise = 0
            for step in (1, -1):
                u, v = x, y
                for i in (
                    range(MIDDLE + 1, POSES) if step > 0 else range(MIDDLE - 1, -1, -1)
                ):
                    patch = small[i - step][v - r : v + r, u - r : u + r]
                    left, top = max(0, u - r - 12), max(0, v - r - 34)
                    area = small[i][top : v + r + 34, left : u + r + 12]
                    if patch.shape[:2] != (2 * r, 2 * r) or min(area.shape[:2]) < 2 * r:
                        break
                    score = cv.matchTemplate(area, patch, cv.TM_CCOEFF_NORMED)
                    _, best, _, (a, b) = cv.minMaxLoc(score)
                    if best < 0.5:
                        break
                    u, v = left + a + r, top + b + r
                else:
                    rise += (y - v) * step
                    continue
                break
            else:
                spots.append((x, y, rise))
    photo = cv.resize(photos[MIDDLE], (256, 256), interpolation=cv.INTER_AREA)
    lab = blur(cv.cvtColor(photo, cv.COLOR_RGB2LAB).astype(np.float32), 1.35)
    gx, gy = (cv.Sobel(lab, cv.CV_32F, i, 1 - i, scale=0.125) for i in (1, 0))
    den = (gx * gx + gy * gy).sum(axis=2) + 2.4**2
    xx, yy, xy = ((a * b).sum(axis=2) / den for a, b in ((gx, gx), (gy, gy), (gx, gy)))
    votes = []
    sizes = range(12, 22)
    for size in sizes:
        # 只看边缘是否朝向圆心，不管手比周围亮还是暗。
        y, x = np.mgrid[-size - 5 : size + 6, -size - 5 : size + 6].astype(np.float32)
        d = np.hypot(x, y) + 1e-6
        ring = np.exp(-0.5 * ((d - size) / 1.55) ** 2)
        ring /= ring.sum() * d * d
        votes.append(
            cv.filter2D(xx, -1, ring * x * x)
            + cv.filter2D(yy, -1, ring * y * y)
            + 2 * cv.filter2D(xy, -1, ring * x * y)
        )
    hands = []
    for start, end in ((60, 180), (180, 300)):
        side = [spot for spot in spots if start <= spot[0] < end and spot[2] > 40]
        if not side:
            raise NoArms()
        most = np.percentile([rise for _, _, rise in side], 98, method="lower")
        mask = np.zeros((256, 256), np.float32)
        for x, y, rise in side:
            if 0.85 * most < rise < 1.15 * most:
                cv.circle(mask, (round(0.8 * x), round(0.8 * y)), 5, 1, -1)
        # 手边上的点也会跟着手走，越靠近这一块的中间越可能是手掌。
        mask *= blur(mask, 8)
        size, y, x = np.unravel_index((np.stack(votes) * mask).argmax(), (len(sizes), 256, 256))
        hands.append((int(x * 4 + 2), int(y * 4 + 2), sizes[size] * 4))
    return hands


def match(picks):
    # 成对筛选，抑制领结、纽扣及衣领等单侧误检；位置相近的只留得分最高的一对。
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
            if score >= 1.18:
                matches.append((score, (x, y, r), (u, v, s)))
    kept = []
    for _, *hands in sorted(matches, reverse=True):
        if all(
            max(math.dist(a[:2], b[:2]) for a, b in zip(hands, other)) > 0.5 * hands[0][2]
            for other in kept
        ):
            kept.append(hands)
    return kept[:12]


def align(sheet):
    # 各格独立绘制，以没有手臂的一格为准，按头部和天空校正平移；差别过大说明不是同一画面。
    panels = [
        cv.resize(
            sheet[y + TRIM : y + SIDE - TRIM, x + TRIM : x + SIDE - TRIM],
            (SIDE, SIDE),
            interpolation=cv.INTER_CUBIC,
        )
        for y in range(0, ROWS * SIDE, SIDE)
        for x in range(0, COLUMNS * SIDE, SIDE)
    ]
    base = panels[POSES]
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


def change(a, b, soft=3):
    a, b = (blur(v.astype(np.float32), soft) for v in (a, b))
    return np.linalg.norm(a - b, axis=2)


def settle(panels, order):
    """各格深浅调到一致，取中间值作为身体底图；手经过的地方之后由每只手臂各自补干净。"""
    base = np.median(np.stack([panels[i] for i in order]), axis=0).astype(np.float32)
    views = {i: even(panels[i].astype(np.float32), base) for i in order}
    return views, np.median(np.stack(list(views.values())), axis=0).astype(np.float32)


def even(view, base):
    # 只按两边相同的地方估计深浅，手臂的颜色不参与。
    still = (change(view, base) < 22).astype(np.float32)
    weight = blur(still, 18)
    light = blur((base - view) * still[..., None], 18) / np.maximum(weight, 0.02)[..., None]
    return np.clip(view + light * smooth(weight / 0.3)[..., None], 0, 255)


def fill(area):
    outline, _ = cv.findContours(area, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_NONE)
    return cv.drawContours(area, outline, -1, 1, cv.FILLED)


def enlarge(photo):
    return cv.resize(photo, (1024, 1024), interpolation=cv.INTER_CUBIC)


def follow(layers, hand):
    """从中间一格向两端逐格找同一只手，相邻格形状最接近；跟丢后更远的格子记为空位置。"""
    hands = [(math.nan, math.nan, hand[2])] * POSES
    hands[MIDDLE] = hand
    for step in (1, -1):
        for i in range(MIDDLE + 1, POSES) if step > 0 else range(MIDDLE - 1, -1, -1):
            x, y, r = hands[i - step]
            left, top = max(0, x - r - 40), max(0, y - r - 110)
            # 原图和减去底图后的画面一起看，单看一种会停在肩膀或花边上。
            score = 0
            for photos in layers:
                patch = photos[i - step][y - r : y + r, x - r : x + r]
                area = photos[i][top : y + r + 110, left : x + r + 40]
                if min(area.shape[0] - patch.shape[0], area.shape[1] - patch.shape[1]) < 0:
                    raise NoArms()
                score = score + cv.matchTemplate(area, patch, cv.TM_CCOEFF_NORMED) / len(layers)
            _, best, _, (u, v) = cv.minMaxLoc(score)
            u, v = left + u + r, top + v + r
            if best < 0.5 or v < r or v + r > 1024 or u < r or u + r > 1024:
                break
            hands[i] = u, v, r
    return hands


def usable(tracks):
    """按抬手高度从低到高返回可用的格子，左右手用同样的格子才会同步。"""
    points = np.float32([[hand[:2] for hand in hands] for hands in tracks]) / SCALE
    kept = uneven(tracks) < APART
    order = np.argsort(-points[:, :, 1].mean(axis=0), kind="stable")
    order = order[kept[order]].tolist()
    # 手下方还有袖口，离底边太近时袖口已经被裁掉。
    room = np.float32([[1.3 * hands[MIDDLE][2] / SCALE] for hands in tracks])
    bottom = (points[:, :, 1] + room).max(axis=0)
    # 被底边裁掉的手没法和上一格衔接，只会在最低处闪一下。
    while len(order) > 5 and bottom[order[0]] > SIDE:
        order.pop(0)
    # 最高几格常常不再抬高，只往胸口收拢，手会离开数字下方。
    while len(order) > 5:
        across, up = np.abs(points[:, order[-1]] - points[:, order[-2]]).mean(axis=0)
        if across < 0.7 * up:
            break
        order.pop()
    return order


class Arm:
    """一侧手臂：每个高度都来自模型，相邻高度之间取较近的一格，只移动两格真正不同的地方。"""

    def __init__(self, views, base, photos, hands, bounds, order):
        # 按实测高度排列，不依赖模型是否逐格均匀，几乎相同的格子只留一个。
        order = sorted(order, key=lambda i: -hands[i][1])
        across = np.float32([hands[i][0] for i in order]) / SCALE
        if np.ptp(across) > 64:
            # 手横向偏出去的格子不用，数字只能直上直下。
            order = [i for i, x in zip(order, across) if abs(x - np.median(across)) <= 32]
        picks = [order[0]]
        for i in order[1:]:
            if hands[picks[-1]][1] - hands[i][1] >= 4:
                picks.append(i)
        # 最低或最高一格离得太远时补不出中间动作，不用这一格；断在中间才算失败。
        while len(picks) > 4 and hands[picks[0]][1] - hands[picks[1]][1] > 64 * SCALE:
            picks.pop(0)
        while len(picks) > 4 and hands[picks[-2]][1] - hands[picks[-1]][1] > 64 * SCALE:
            picks.pop()
        points = np.float32([hands[i][:2] for i in picks]) / SCALE
        self.heights = points[:, 1].copy()
        gaps = -np.diff(self.heights)
        if len(picks) < 4 or not 32 < gaps.sum() < 260 or gaps.max() > 64:
            raise NoArms()
        # 数字横向固定，立在手掌上沿；取中位数，不受单格误差影响。
        self.x = float(points[:, 0].mean())
        tops = [palm_top(photos[i], hands[i]) / SCALE for i in picks]
        self.top = float(np.median(tops - self.heights))

        self.radius = hands[MIDDLE][2] / SCALE
        self.side = 1 if bounds[0] == 0 else -1
        views = [views[i] for i in picks]
        self.width = self.palm(views, base, points)
        self.clear(views[0], views[-1], base, bounds)
        # 之后只在这一侧手臂附近计算。
        inner, outer = self.x + self.side * (self.width + 24), self.x - self.side * 5.4 * self.radius
        left = max(bounds[0], round(min(inner, outer)))
        right = min(bounds[1], round(max(inner, outer)))
        top = max(0, round(float(self.heights[-1]) - 3.4 * self.radius))
        self.box = np.s_[top:SIDE, left:right]
        self.plate = base[self.box].copy()
        points -= np.float32((left, top))
        views = [view[self.box] for view in views]
        gaps = [change(view, self.plate, 2) for view in views]
        # 毛发和花草每格都会重画，画面越碎，差别要越大才算手臂。
        level = max(20, 4.5 * float(np.median([np.percentile(gap, 30) for gap in gaps])))
        self.keys, seen = [], []
        for view, gap, point in zip(views, gaps, points):
            mask, share = self.cutout(gap > level, point, points)
            self.keys.append(self.plate + (view - self.plate) * mask)
            seen.append(share)
        # 手的位置上几乎每格都和底图一样，说明跟住的不是手。
        if np.median(seen) < 0.3:
            raise NoArms()
        # 手被底边裁掉的一格往上移会露出断口，改由上面一格往下移。
        self.turn = [0 if y + self.radius > SIDE - 2 else 0.5 for y in self.heights]
        # 手的位移已知，先按它对齐再求细节，不会跟丢。
        self.moves = [
            (track(a, b, m, self.radius, n - m), track(b, a, n, self.radius, m - n))
            for a, b, m, n in zip(self.keys, self.keys[1:], points, points[1:])
        ]
        self.views = {}

    def palm(self, views, base, points):
        """从手心往胸口量手掌有多宽，再往里就是身体，始终不动。"""
        found = []
        for view, (x, y) in zip(views, points):
            rows = slice(int(y - 0.6 * self.radius), int(y + 0.6 * self.radius))
            hand = (change(view, base, 2)[rows] > 30).mean(axis=0) > 0.45
            size = math.ceil(self.radius)
            while size < 2.6 * self.radius and hand[np.clip(int(x) + self.side * size, 0, SIDE - 1)]:
                size += 1
            # 手和胸口同色时量不出来，不能当成手很窄。
            if size > self.radius + 1:
                found.append(size)
        size = np.median(found or [2 * self.radius]) + 4
        return float(np.clip(size, 1.25 * self.radius, 2.3 * self.radius))

    def clear(self, low, high, base, bounds):
        """底图上半段取手最低的一格，下半段取手最高的一格，手都不在那里，不会留下半透明的旧手。"""
        rows, columns = np.indices(base.shape[:2], dtype=np.float32)
        turn = smooth((rows - (self.heights[0] + self.heights[-1]) / 2 + 8) / 16)[..., None]
        inward = (columns - self.x) * self.side
        area = 1 - smooth((inward - self.width + 6) / 30)
        area *= smooth((inward + 4.6 * self.radius) / 14)
        area *= smooth((rows - self.heights[-1] + 2.6 * self.radius) / 14)
        area[:, : bounds[0]] = 0
        area[:, bounds[1] :] = 0
        base += (low * (1 - turn) + high * turn - base) * area[..., None]

    def cutout(self, changed, point, points):
        """从与底图不同的部分取出和手相连的手臂，并返回手掌上有多少看得出差别。"""
        r = self.radius
        rows, columns = np.indices(changed.shape, dtype=np.float32)
        across, down = columns - point[0], rows - point[1]
        away = np.hypot(across, down)
        inward = (columns - points[:, 0].mean()) * self.side
        # 手肘不会离手太远，更外侧的花草和头发不算。
        near = (away < 5.2 * r) & (rows > points[-1][1] - 3.2 * r) & (inward > -2.6 * r)
        core = (changed & near).astype(np.uint8)
        core = cv.morphologyEx(core, cv.MORPH_OPEN, oval(7))
        _, marks, stats, _ = cv.connectedComponentsWithStats(core)
        core = (core > 0) & (stats[marks, cv.CC_STAT_AREA] > 0.25 * r * r)
        core &= np.isin(marks, np.unique(marks[core & (away < 2 * r)]))
        # 手与身体同色时看不出差别，手掌始终算在内。
        core |= away < 0.9 * r
        # 四周补边，闭合时不受画面边缘影响。
        core = np.pad(core.astype(np.uint8), 30)
        core = cv.morphologyEx(core, cv.MORPH_CLOSE, oval(2 * round(0.45 * r) + 1))
        core = cv.dilate(fill(core[30:-30, 30:-30].copy()), oval(9))
        # 手肘不随手抬高，手越低，手下方露出的前臂越短；再往里的衣摆每格都会重画，不能带进来。
        elbow = points[0][1] + 1.6 * r
        depth = np.clip(down / (elbow - point[1]), 0, 1)
        inner = smooth((inward - self.width * np.sqrt(1 - depth**2)) / (10 + 16 * depth))
        mask = blur(core.astype(np.float32), 2.5) * (1 - inner)
        return mask.astype(np.float32)[..., None], changed[away < 0.9 * r].mean()

    def height(self, lift):
        return float(self.heights[0] + (self.heights[-1] - self.heights[0]) * lift)

    def view(self, lift):
        # 上升和落下经过相同高度，画面可以复用。
        lift = round(lift, 6)
        if lift not in self.views:
            self.views[lift] = self.blend(lift) - self.plate
        return self.views[lift]

    def blend(self, lift):
        """取 0 到 1 的抬手高度，各格高度不均匀时按实测位置取格。"""
        places = np.arange(len(self.keys))
        place = float(np.interp(-self.height(lift), -self.heights, places))
        i = min(int(place), len(self.keys) - 2)
        t = place - i
        # 离某一格不到两个像素时直接用原画，最清楚。
        if min(t, 1 - t) * (self.heights[i] - self.heights[i + 1]) < 1.5:
            return self.keys[i + round(t)]
        # 每帧只用较近的一格，两格叠在一起会出现半透明的旧手和旧袖子。
        rise, fall = self.moves[i]
        near, flow, amount = (i, rise, t) if t < self.turn[i] else (i + 1, fall, 1 - t)
        return advance(self.keys[near], flow, amount)

    def draw(self, frame, lift):
        frame[self.box] += self.view(lift)


def locate(sheet):
    panels = align(sheet)
    photos = [enlarge(p) for p in panels[:POSES]]
    # 减去没有手臂的一格再找手，身上不动的花纹不会干扰，手与身体同色也跟得住。
    moves = [
        enlarge(np.clip(128 + p.astype(np.float32) - panels[POSES], 0, 255).astype(np.uint8))
        for p in panels[:POSES]
    ]
    tracks = pair(photos, moves)
    middle = round((tracks[0][MIDDLE][0] + tracks[1][MIDDLE][0]) / 2 / SCALE)
    sides = [(0, middle), (middle, SIDE)]
    order = usable(tracks)
    views, base = settle(panels, order)
    arms = [Arm(views, base, photos, hands, side, order) for hands, side in zip(tracks, sides)]
    return base, arms


def grid(shape):
    y, x = np.indices(shape[:2], dtype=np.float32)
    return np.dstack((x, y))


def sample(image, points):
    return cv.remap(image, points, None, cv.INTER_LINEAR, borderMode=cv.BORDER_REPLICATE)


def track(a, b, centre, radius, move):
    # 只移动两格真正不同的地方，胸口、衣服和头发不会被手带着变形。
    moving = (change(a, b, 1.5) > 16).astype(np.uint8)
    moving = cv.morphologyEx(moving, cv.MORPH_OPEN, oval(3))
    moving = cv.dilate(cv.morphologyEx(moving, cv.MORPH_CLOSE, oval(15)), oval(5))
    points = grid(a.shape)
    distance = np.linalg.norm(points - np.float32(centre), axis=2)
    guide = smooth(1 - (distance - 1.7 * radius) / (1.2 * radius))
    guide = guide[..., None].astype(np.float32) * move
    a, b = (cv.cvtColor(np.clip(v, 0, 255).astype(np.uint8), cv.COLOR_RGB2GRAY) for v in (a, b))
    flow = cv.DISOpticalFlow_create(cv.DISOPTICAL_FLOW_PRESET_MEDIUM)
    flow.setFinestScale(1)
    detail = flow.calc(a, sample(b, points + guide), None)
    total = detail + sample(guide, points + detail)
    # 光流在手臂边缘会突然断开，直接使用会撕出碎块，平滑成连续位移。
    total = np.dstack([cv.medianBlur(v, 5) for v in cv.split(total)])
    return blur(total, 4) * blur(moving.astype(np.float32), 3)[..., None]


def advance(image, flow, amount):
    # 反查每个像素从哪里移来。
    points = grid(image.shape)
    drift = np.zeros_like(flow)
    for _ in range(10):
        drift = 0.4 * drift - 0.6 * amount * sample(flow, points + drift)
    return sample(image, points + drift)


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
    # 两个数字离手心一样高，左右才对称。
    top = min(left.top, right.top)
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
            spots.append((arm.x, arm.height(lift) + top + sink))
        level = left.height(0.5) + top + sink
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
            if image.size != (COLUMNS * SIDE, ROWS * SIDE) or getattr(image, "n_frames", 1) != 1:
                sys.exit(2)
            animate(np.asarray(image.convert("RGB")), sys.stdout.buffer)
    except NoArms:
        sys.exit(3)
