"""用合成的九格玩偶验收，不依赖真实用户照片。"""

import io
import unittest

import cv2 as cv
import numpy as np
from PIL import Image, ImageSequence
from render import CHIN, SIDE, TRIM, NoArms, align, animate, locate

HANDS = [(292, 560), (534, 558)]
LIFTS = [0, 12, 26, 38, 50, 64, 76, 88, 100]


def panel(lifts=(0, 0), hands=HANDS, seed=1, shift=0, size=40):
    # 背景与衣服带固定纹理；seed 只改变极轻的噪声，模拟各格独立绘制。
    grain = np.random.default_rng(5).normal(0, 1, (SIDE, SIDE)).astype(np.float32)
    grain = cv.GaussianBlur(grain, (0, 0), 5)
    image = np.array((92, 80, 52)) + grain[..., None] / grain.std() * 12
    image = image.astype(np.float32)
    cv.rectangle(image, (290, 330), (536, SIDE), (20, 60, 90), -1)
    for y in range(340, SIDE, 24):
        cv.line(image, (290, y), (536, y), (40, 90, 130), 2)
    cv.circle(image, (413, 210), 130, (190, 140, 100), -1)
    for x in (365, 461):
        cv.circle(image, (x, 200), 14, (30, 24, 20), -1)
    for (x, y), lift in zip(hands, lifts):
        cv.line(image, (x, 410), (x, y - lift), (30, 70, 120), 76)
        cv.circle(image, (x, y - lift), size, (255, 226, 194), -1)
    noise = np.random.default_rng(seed).normal(0, 1.5, image.shape)
    return np.roll(np.clip(image + noise, 0, 255).astype(np.uint8), shift, axis=1)


def sheet(lifts=LIFTS, **options):
    # 每格四周按裁边比例缩进，裁完正好还原。
    cells = []
    for i, lift in enumerate(lifts):
        pair = lift if isinstance(lift, tuple) else (lift, lift)
        inner = SIDE - 2 * TRIM
        cell = cv.resize(panel(pair, seed=i, **options), (inner, inner), interpolation=cv.INTER_AREA)
        cells.append(cv.copyMakeBorder(cell, *[TRIM] * 4, cv.BORDER_REPLICATE))
    return join(cells)


def join(cells):
    return np.vstack([np.hstack(cells[i : i + 3]) for i in (0, 3, 6)])


def split(image):
    return [
        image[y : y + SIDE, x : x + SIDE].copy()
        for y in range(0, 3 * SIDE, SIDE)
        for x in range(0, 3 * SIDE, SIDE)
    ]


def redrawn(strength):
    # 下巴以下每格换一套纹理，模拟模型重画的发丝和花草。
    cells = split(sheet())
    for i, cell in enumerate(cells):
        grain = np.random.default_rng(90 + i).normal(0, 1, (SIDE, SIDE))
        grain = cv.GaussianBlur(grain.astype(np.float32), (0, 0), 6)
        grain[: CHIN - 20] = 0
        cell = cell + grain[..., None] / grain.std() * strength
        cells[i] = np.clip(cell, 0, 255).astype(np.uint8)
    return join(cells)


def difference(a, b):
    return np.abs(a.astype(float) - b.astype(float)).max(axis=2)


def render(base, arm, lift):
    frame = base.astype(np.float32)
    arm.draw(frame, lift)
    return np.clip(frame, 0, 255)


class NewYearTest(unittest.TestCase):
    def check_arms(self, image):
        base, arms = locate(image)
        for arm, (x, y) in zip(arms, HANDS):
            self.assertLess(abs(arm.x - x), 8)
            self.assertLess(abs(arm.heights[0] - y), 8)
            self.assertLess(abs(arm.heights[-1] - (y - 100)), 8)
            self.assertTrue(np.all(np.diff(arm.heights) < 0))
            # 数字落在手掌上沿。
            self.assertLess(abs(arm.top + 40), 8)
        return base, arms

    def test_finds_both_arms(self):
        self.check_arms(sheet())

    def test_order_and_repeats_do_not_matter(self):
        self.check_arms(sheet([100, 88, 76, 64, 50, 38, 26, 12, 0]))
        self.check_arms(sheet([0, 0, 26, 26, 50, 50, 76, 76, 100]))

    def test_corrects_small_camera_shift(self):
        cells = split(sheet())
        cells[2] = np.roll(cells[2], 4, axis=1)
        panels = align(join(cells))
        inside = np.s_[60:360, 40:-40]
        self.assertLess(difference(panels[2], panels[4])[inside].mean(), 6)

    def test_only_arms_move(self):
        base, arms = locate(sheet())
        reach = np.zeros((SIDE, SIDE), np.uint8)
        for x, y in HANDS:
            cv.rectangle(reach, (x - 76, CHIN), (x + 76, y + 76), 1, -1)
        moved = []
        for arm in arms:
            touched = np.zeros((SIDE, SIDE), bool)
            for lift in (0, 0.2, 0.5, 0.8, 1):
                touched |= np.any(render(base, arm, lift) != base, axis=2)
            self.assertFalse(touched[reach == 0].any())
            moved.append(touched)
        self.assertFalse((moved[0] & moved[1]).any())

    def test_redrawn_texture_stays_still(self):
        # 模型每格都会重画发丝和花草。按真实底图测得的幅度，只有手臂在动，极端时也不能扩散到远处。
        for strength, reach in ((3, 70), (14, 145)):
            base, arms = locate(redrawn(strength))
            for arm, (x, _) in zip(arms, HANDS):
                for lift in (0, 0.3, 0.7, 1):
                    moved = np.any(render(base, arm, lift) != base, axis=2)
                    moved[:, max(0, x - reach) : x + reach] = False
                    with self.subTest(strength=strength, lift=lift):
                        self.assertFalse(moved.any())

    def test_hair_beside_arm_is_shared(self):
        # 紧挨手臂的头发也统一用同一份，不随格子换样子。
        changed = 0
        for strength in (6, 8):
            base, arms = locate(redrawn(strength))
            for arm, side in zip(arms, (np.s_[152:232], np.s_[594:634])):
                frames = [render(base, arm, lift) for lift in (0, 0.3, 0.7, 1)]
                frames = np.stack([cv.GaussianBlur(f, (0, 0), 2) for f in frames])
                changed += (np.ptp(frames, axis=0).max(axis=2)[:, side] > 12).sum()
        self.assertLess(changed, 3000)

    def test_hand_travels_without_tearing(self):
        base, arms = locate(sheet())
        for arm, (x, y) in zip(arms, HANDS):
            for lift in (0, 0.17, 0.33, 0.55, 0.81, 1):
                frame = render(base, arm, lift)
                hand = (frame[..., 0] > 200) & (frame[..., 2] > 150)
                hand[:CHIN] = False
                hand[:, : x - 70] = False
                hand[:, x + 70 :] = False
                _, _, stats, centres = cv.connectedComponentsWithStats(hand.astype(np.uint8))
                sizes = stats[1:, cv.CC_STAT_AREA]
                # 手始终是一整块，位置随高度匀速变化。
                self.assertGreater(sizes.max() / sizes.sum(), 0.98)
                self.assertLess(abs(sizes.max() / (np.pi * 40**2) - 1), 0.15)
                centre = centres[1 + sizes.argmax()][1]
                self.assertLess(abs(centre - (y - 100 * lift)), 7)
                self.assertLess(abs(centre - arm.height(lift)), 7)

    def test_in_between_has_no_ghost(self):
        # 模型每格画的手大小略有不同，补出来的画面不能同时露出前后两只手。
        inner = SIDE - 2 * TRIM
        cells = []
        for i, lift in enumerate(LIFTS):
            cell = panel((lift, lift), seed=i, size=36 if i % 2 else 44)
            cell = cv.resize(cell, (inner, inner), interpolation=cv.INTER_AREA)
            cells.append(cv.copyMakeBorder(cell, *[TRIM] * 4, cv.BORDER_REPLICATE))
        base, arms = locate(join(cells))
        edges = []
        for arm, (x, _) in zip(arms, HANDS):
            for a, b in zip(arm.heights, arm.heights[1:]):
                middle = ((a + b) / 2 - arm.heights[0]) / (arm.heights[-1] - arm.heights[0])
                red = render(base, arm, middle)[CHIN:, x - 80 : x + 80, 0]
                # 背景和衣服不超过 150，手是 255，之间只应剩一圈抗锯齿边缘。
                edges.append(((red > 160) & (red < 235)).sum())
        self.assertLess(np.mean(edges), 230)

    def test_hand_cut_by_bottom_edge(self):
        # 最低一格的手贴着底边，抬起时不能把边缘像素拉成竖条。
        hands = [(292, 600), (534, 598)]
        base, arms = locate(sheet([0, 24, 36, 46, 56, 66, 78, 88, 100], hands=hands))
        for arm, (x, _) in zip(arms, hands):
            for lift in (8, 11):
                area = np.s_[SIDE - 24 :, x - 45 : x + 45]
                truth = panel((lift, lift), hands=hands)[area]
                frame = render(base, arm, lift / 100)[area]
                with self.subTest(x=x, lift=lift):
                    self.assertLess(difference(frame, truth).mean(), 20)

    def test_pattern_beside_hand_stays_still(self):
        # 毛衣花纹与手同色，每格略有错位；手内侧是身体，花纹不能跟着手移动或变糊。
        cells = split(sheet())
        for i, cell in enumerate(cells):
            for x in range(350, 480, 16):
                for y in range(420, SIDE, 24):
                    spot = (x + (i * 2 % 3 - 1) * 2, y + i % 2 * 3)
                    cv.circle(cell, spot, 5, (255, 226, 194), -1)
        base, arms = locate(join(cells))
        for arm, area in zip(arms, (np.s_[440:630, 354:387], np.s_[440:630, 439:472])):
            frames = [render(base, arm, lift)[area] for lift in np.linspace(0, 1, 12)]
            moved = np.ptp(np.stack(frames), axis=0).max(axis=2) > 40
            self.assertLess(moved.mean(), 0.02)

    def test_rejects_unusable_sheets(self):
        mixed = split(sheet())
        mixed[7] = 255 - mixed[7]
        shifted = split(sheet())
        shifted[1] = np.roll(shifted[1], 60, axis=1)
        cases = {
            "没有手": sheet(hands=[]),
            "只有一只手": sheet(hands=HANDS[:1]),
            "没有抬手": sheet([50] * 9),
            "只抬一只手": sheet([(lift, 50) for lift in LIFTS]),
            "中间缺一大段": sheet([0, 0, 0, 0, 0, 100, 100, 100, 100]),
            "九格不是同一画面": join(mixed),
            "镜头移动过大": join(shifted),
        }
        for name, image in cases.items():
            with self.subTest(name), self.assertRaises(NoArms):
                locate(image)

    def test_loop(self):
        buf = io.BytesIO()
        animate(sheet(), buf)
        gif = Image.open(buf)
        self.assertEqual((gif.size, gif.n_frames, gif.info["loop"]), ((640, 640), 24, 0))
        frames, times = [], []
        for frame in ImageSequence.Iterator(gif):
            times.append(frame.info["duration"])
            frames.append(np.array(frame.convert("RGB")))
        self.assertEqual(sum(times), 970)
        changed = np.any(np.ptp(np.stack(frames), axis=0) > 0, axis=2)
        # 脸、天空、躯干中线和前三个数字在全部编码帧中不变。
        self.assertFalse(changed[:310].any())
        self.assertFalse(changed[:, 408:418].any())
        self.assertFalse(changed[:, :200].any())
        # 手臂以上只有两个数字经过，横向不越出自己的宽度。
        above = changed[:CHIN].copy()
        for x, _ in HANDS:
            above[:, x - 60 : x + 60] = False
        self.assertFalse(above.any())
        # 左右手错开半拍：首帧一低一高，半轮后互换。
        for index, tops in ((0, (560, 458)), (12, (460, 558))):
            for (x, _), y in zip(HANDS, tops):
                colour = frames[index][y + 12 : y + 24, x - 10 : x + 10].mean(axis=(0, 1))
                self.assertGreater(colour[0], 215)
                self.assertGreater(colour[2], 150)


if __name__ == "__main__":
    unittest.main()
