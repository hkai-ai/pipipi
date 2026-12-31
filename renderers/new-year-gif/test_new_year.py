"""用合成的十二格玩偶验收，不依赖真实用户照片。"""

import io
import unittest

import cv2 as cv
import numpy as np
from PIL import Image, ImageSequence
from render import CHIN, COLUMNS, POSES, ROWS, SIDE, TRIM, NoArms, align, animate, locate

HANDS = [(292, 560), (534, 558)]
LIFTS = [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100]


def panel(lifts=(0, 0), hands=HANDS, seed=1, shift=0, size=40, skin=(255, 226, 194)):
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
        cv.circle(image, (x, y - lift), size, skin, -1)
    noise = np.random.default_rng(seed).normal(0, 1.5, image.shape)
    return np.roll(np.clip(image + noise, 0, 255).astype(np.uint8), shift, axis=1)


def sheet(lifts=LIFTS, **options):
    # 每格四周按裁边比例缩进，裁完正好还原。
    cells = []
    for i, lift in enumerate(lifts):
        pair = lift if isinstance(lift, tuple) else (lift, lift)
        cells.append(shrink(panel(pair, seed=i, **options)))
    # 最后一格是没有手臂的身体。
    return join([*cells, shrink(panel(seed=POSES, hands=[]))])


def shrink(cell):
    inner = SIDE - 2 * TRIM
    cell = cv.resize(cell, (inner, inner), interpolation=cv.INTER_AREA)
    return cv.copyMakeBorder(cell, *[TRIM] * 4, cv.BORDER_REPLICATE)


def join(cells):
    return np.vstack([np.hstack(cells[i : i + COLUMNS]) for i in range(0, POSES + 1, COLUMNS)])


def split(image):
    return [
        image[y : y + SIDE, x : x + SIDE].copy()
        for y in range(0, ROWS * SIDE, SIDE)
        for x in range(0, COLUMNS * SIDE, SIDE)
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
        self.check_arms(sheet(LIFTS[::-1]))
        self.check_arms(sheet([0, 0, 14, 28, 28, 42, 56, 56, 70, 85, 100]))

    def test_corrects_small_camera_shift(self):
        cells = split(sheet())
        cells[2] = np.roll(cells[2], 4, axis=1)
        panels = align(join(cells))
        inside = np.s_[60:360, 40:-40]
        self.assertLess(difference(panels[2], panels[POSES])[inside].mean(), 6)

    def test_only_arms_move(self):
        base, arms = locate(sheet())
        reach = np.zeros((SIDE, SIDE), np.uint8)
        for x, y in HANDS:
            # 上臂的顶端在下巴线以上一点。
            cv.rectangle(reach, (x - 76, CHIN - 60), (x + 76, y + 76), 1, -1)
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
        for strength, reach in ((3, 82), (14, 145)):
            base, arms = locate(redrawn(strength))
            for arm, (x, _) in zip(arms, HANDS):
                for lift in (0, 0.3, 0.7, 1):
                    moved = np.any(render(base, arm, lift) != base, axis=2)
                    moved[:, max(0, x - reach) : x + reach] = False
                    with self.subTest(strength=strength, lift=lift):
                        self.assertFalse(moved.any())

    def test_hair_beside_arm_is_shared(self):
        # 手臂边上留一圈找接缝，再往外的头发统一用底图，不随格子换样子。
        changed = 0
        for strength in (6, 8):
            base, arms = locate(redrawn(strength))
            for arm, side in zip(arms, (np.s_[152:212], np.s_[614:640])):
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
        cells = split(sheet())
        for i, lift in enumerate(LIFTS):
            cells[i] = shrink(panel((lift, lift), seed=i, size=36 if i % 2 else 44))
        base, arms = locate(join(cells))
        edges = []
        for arm, (x, _) in zip(arms, HANDS):
            for a, b in zip(arm.heights, arm.heights[1:]):
                middle = ((a + b) / 2 - arm.heights[0]) / (arm.heights[-1] - arm.heights[0])
                red = render(base, arm, middle)[CHIN:, x - 80 : x + 80, 0]
                # 背景和衣服不超过 150，手是 255，之间只应剩一圈抗锯齿边缘。
                edges.append(((red > 160) & (red < 235)).sum())
        # 原画自身约 170，前后两只手叠在一起时约 680。
        self.assertLess(np.mean(edges), 260)

    def test_hand_cut_by_bottom_edge(self):
        # 最低一格的手贴着底边，抬起时不能把边缘像素拉成竖条。
        hands = [(292, 600), (534, 598)]
        base, arms = locate(sheet([0, 20, 28, 36, 44, 52, 62, 72, 82, 91, 100], hands=hands))
        for arm, (x, y) in zip(arms, hands):
            for place in (0.05, 0.1, 0.2):
                lift = round(y - arm.height(place))
                area = np.s_[SIDE - 24 :, x - 45 : x + 45]
                truth = panel((lift, lift), hands=hands)[area]
                frame = render(base, arm, place)[area]
                with self.subTest(x=x, place=place):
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

    def test_dark_hands(self):
        # 黄身体、深棕色手的角色；深浅与常见玩偶相反。
        cells = split(sheet(skin=(100, 70, 25)))
        for cell in cells:
            hand = np.linalg.norm(cell[CHIN:].astype(float) - (100, 70, 25), axis=2) < 25
            body = np.zeros(hand.shape, bool)
            body[:, 200:626] = True
            cell[CHIN:][body & ~hand] = (240, 185, 50)
        _, arms = locate(join(cells))
        for arm, (x, y) in zip(arms, HANDS):
            self.assertLess(abs(arm.x - x), 8)
            self.assertLess(abs(arm.heights[0] - y), 8)

    def test_still_circles_are_not_hands(self):
        # 肩膀、口袋也可能是一对更圆更亮的形状，但不会随手抬起。
        cells = split(sheet(skin=(165, 150, 130)))
        for cell in cells:
            for x in (HANDS[0][0] - 45, HANDS[1][0] + 45):
                cv.circle(cell, (x, 440), 32, (255, 250, 245), -1)
        _, arms = locate(join(cells))
        for arm, (x, _) in zip(arms, HANDS):
            self.assertLess(abs(arm.x - x), 8)

    def test_hands_drifting_inward_at_top(self):
        # 最后两格不再抬高，只往胸口收拢，手会离开正上方的数字。
        cells = split(sheet())
        for i, drift in ((9, 20), (10, 40)):
            hands = [(HANDS[0][0] + drift, HANDS[0][1]), (HANDS[1][0] - drift, HANDS[1][1])]
            cells[i] = split(sheet([80 + 6 * (i - 8)] * POSES, hands=hands))[i]
        _, arms = locate(join(cells))
        for arm, (x, y) in zip(arms, HANDS):
            self.assertLess(abs(arm.x - x), 8)
            self.assertLess(abs(arm.heights[-1] - (y - 80)), 5)

    def test_cut_hand_does_not_flash(self):
        # 只有最低一格的手被底边裁掉，它没法与上一格衔接，不能单独闪现一帧。
        hands = [(292, 604), (534, 602)]
        _, arms = locate(sheet([0, 46, 54, 62, 70, 78, 86, 94, 101, 108, 116], hands=hands))
        for arm, (_, y) in zip(arms, hands):
            self.assertLess(abs(arm.heights[0] - (y - 46)), 5)

    def test_flat_palms(self):
        # 摊平的手掌不是圆形，上亮下暗，按移动也能找到。
        cells = split(sheet(hands=[]))
        for cell, lift in zip(cells, LIFTS):
            for x, y in HANDS:
                cv.ellipse(cell, (x, y - lift), (52, 24), 0, 180, 360, (185, 140, 95), -1)
                cv.ellipse(cell, (x, y - lift), (52, 24), 0, 0, 180, (30, 20, 15), -1)
        _, arms = locate(join(cells))
        for arm, (x, _) in zip(arms, HANDS):
            self.assertLess(abs(arm.x - x), 30)

    def test_hands_raised_to_face(self):
        # 没有脖子的角色会把手抬到脸旁；底图没有手臂，脸旁的格子也照常使用。
        _, arms = locate(sheet([0, 20, 40, 60, 80, 100, 120, 140, 160, 182, 205]))
        for arm, (_, y) in zip(arms, HANDS):
            self.assertLess(abs(arm.heights[0] - y), 8)
            self.assertLess(abs(arm.heights[-1] - (y - 205)), 8)

    def test_high_hand_leaves_no_ghost(self):
        # 中间一格的手已经抬过下巴线，不能留在底图上，否则每帧都有半只旧手。
        base, arms = locate(sheet([0, 20, 40, 60, 80, 105, 150, 160, 170, 185, 205]))
        for arm, (x, y) in zip(arms, HANDS):
            for lift in (0, 0.3):
                top = round(arm.height(lift)) - 60
                area = render(base, arm, lift)[300:top, x - 35 : x + 35]
                skin = np.linalg.norm(area - (255, 226, 194), axis=2) < 60
                self.assertEqual(skin.sum(), 0)

    def test_elbow_moves_with_hand(self):
        # 手臂与身体同色，只有伸出身体轮廓的手肘看得出变化；手放低后手肘不能留在高处。
        cells = split(sheet())
        for cell in cells:
            cv.rectangle(cell, (230, 330), (596, SIDE), (240, 185, 50), -1)
        for cell, lift in zip(cells, LIFTS):
            for (x, y), side in zip(HANDS, (-1, 1)):
                elbow = (x + side * 62, y - 40 - lift)
                cv.line(cell, (x + side * 45, 345), elbow, (240, 185, 50), 50)
                cv.line(cell, elbow, (x, y - lift), (240, 185, 50), 50)
                cv.circle(cell, (x, y - lift), 40, (100, 70, 25), -1)
        plain = align(join(cells))
        base, arms = locate(join(cells))
        frame = base.astype(np.float32)
        for arm in arms:
            arm.draw(frame, 0)
        # 逐行比较外轮廓：手肘要跟着放低，上臂和前臂之间也不能有凹口。
        for band in (np.s_[385:620, 150:228], np.s_[385:620, 600:680]):
            still = (difference(plain[POSES], plain[0])[band] > 60).sum(axis=1)
            self.assertGreater(still.max(), 15)
            self.assertLess((difference(frame, plain[0])[band] > 60).sum(axis=1).max(), 5)

    def test_body_outline_joins_plate(self):
        # 底图的身体比有手臂的格子略宽，手臂下方的轮廓不能出现台阶。
        cells = split(sheet())
        for i, cell in enumerate(cells):
            wide = 6 if i == POSES else 0
            outline = [(230 - wide, 376), (596 + wide, 376), (596, SIDE), (230, SIDE)]
            cv.fillPoly(cell, [np.int32(outline)], (240, 185, 50))
        for cell, lift in zip(cells, LIFTS):
            for x, y in HANDS:
                cv.circle(cell, (x, y - lift), 40, (255, 240, 225), -1)
        base, arms = locate(join(cells))
        for arm, side in zip(arms, (np.s_[200:260], np.s_[566:626])):
            frame = render(base, arm, 1)[500:, side]
            width = (np.linalg.norm(frame - (240, 185, 50), axis=2) < 60).sum(axis=1)
            self.assertLessEqual(np.abs(np.diff(width)).max(), 3)

    def test_shadow_fades_at_bottom(self):
        # 手下方的阴影被底边截断；手上移后不能露出一道齐边。
        cells = split(sheet())
        for cell, lift in zip(cells, LIFTS):
            for x, y in HANDS:
                cv.rectangle(cell, (x - 38, y - lift), (x + 38, y - lift + 90), (120, 40, 10), -1)
                cv.circle(cell, (x, y - lift), 40, (255, 226, 194), -1)
        base, arms = locate(join(cells))
        for arm, (x, y) in zip(arms, HANDS):
            for lift in (0.03, 0.05):
                frame = render(base, arm, lift)[y + 50 :, x - 20 : x + 20].mean(axis=1)
                steps = np.abs(np.diff(frame, axis=0)).max(axis=1)
                self.assertLess(steps.max(), 25)

    def test_dark_rim_of_hand_stays(self):
        # 手掌下缘在暗处，又贴近底边；淡出阴影时不能把手也淡掉。
        hands = [(292, 580), (534, 580)]
        cells = split(sheet(hands=hands))
        for cell, lift in zip(cells, LIFTS):
            for x, y in hands:
                below = np.zeros(cell.shape[:2], np.uint8)
                cv.circle(below, (x, y - lift), 40, 1, -1)
                below[: y - lift + 18] = 0
                cell[below > 0] = (150, 133, 114)
        plain = align(join(cells))
        base, arms = locate(join(cells))
        for arm, (x, y) in zip(arms, hands):
            rim = np.s_[y + 32 : y + 44, x - 12 : x + 12]
            frame = render(base, arm, 0)
            self.assertLess(difference(frame, plain[0])[rim].mean(), 12)

    def test_bad_last_panel_is_never_shown(self):
        # 模型常把没有手臂的一格画坏：衣服变色、残留手臂。它只用来对齐，不能出现在成品里。
        cells = split(sheet())
        cells[POSES][CHIN:] = cells[POSES][CHIN:] // 2 + np.uint8((40, 60, 120))
        good, _ = locate(sheet())
        base, arms = locate(join(cells))
        self.assertLess(difference(base, good)[CHIN + 10 :].mean(), 8)
        for arm in arms:
            self.assertGreater(len(arm.keys), 6)

    def test_bad_panels_are_dropped(self):
        # 个别格子画坏时只丢那几格，其余的照常合成。
        hidden = split(sheet())
        # 最低一格的左手没画出来。
        hidden[0] = split(sheet([(0, 0)] * POSES, hands=HANDS[1:]))[0]
        cases = {
            "有一格左右手高度不同": (sheet([*LIFTS[:3], (30, 70), *LIFTS[4:]]), 0),
            "最低一格离得太远": (sheet([0, *range(70, 120, 5)]), 70),
            "最低一格少一只手": (join(hidden), 10),
        }
        for name, (image, lowest) in cases.items():
            with self.subTest(name):
                _, arms = locate(image)
                for arm, (x, y) in zip(arms, HANDS):
                    self.assertLess(abs(arm.x - x), 8)
                    self.assertLess(abs(arm.heights[0] - (y - lowest)), 8)
                    self.assertGreater(len(arm.keys), 6)

    def test_rejects_unusable_sheets(self):
        mixed = split(sheet())
        mixed[7] = 255 - mixed[7]
        shifted = split(sheet())
        shifted[1] = np.roll(shifted[1], 60, axis=1)
        cases = {
            "没有手": sheet(hands=[]),
            "只有一只手": sheet(hands=HANDS[:1]),
            "没有抬手": sheet([50] * POSES),
            "只抬一只手": sheet([(lift, 50) for lift in LIFTS]),
            "中间缺一大段": sheet([0] * 5 + [100] * 6),
            "各格不是同一画面": join(mixed),
            "镜头移动过大": join(shifted),
        }
        for name, image in cases.items():
            with self.subTest(name), self.assertRaises(NoArms):
                locate(image)

    def test_loop(self):
        buf = io.BytesIO()
        animate(sheet(), buf)
        gif = Image.open(buf)
        self.assertEqual((gif.size, gif.n_frames, gif.info["loop"]), ((640, 640), 28, 0))
        frames, times = [], []
        for frame in ImageSequence.Iterator(gif):
            times.append(frame.info["duration"])
            frames.append(np.array(frame.convert("RGB")))
        self.assertEqual(sum(times), 1120)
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
        for index, tops in ((0, (560, 458)), (14, (460, 558))):
            for (x, _), y in zip(HANDS, tops):
                colour = frames[index][y + 12 : y + 24, x - 10 : x + 10].mean(axis=(0, 1))
                self.assertGreater(colour[0], 215)
                self.assertGreater(colour[2], 150)


if __name__ == "__main__":
    unittest.main()
