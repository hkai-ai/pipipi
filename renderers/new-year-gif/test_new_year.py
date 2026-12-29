"""用随机位移、不同体型和缺失手掌的合成场景验收，不依赖真实用户照片。"""

import io
import unittest

import cv2 as cv
import numpy as np
from PIL import Image, ImageSequence
from render import Forearm, NoArms, animate, bend, locate, uncover


def puppet(points):
    image = np.full((1024, 1024, 3), [80, 48, 39], dtype=np.uint8)
    for x, y, r in points:
        cv.ellipse(
            image, (x, y - r), (r + 12, 2 * r + 12), 0, 0, 360, (146, 89, 55), -1
        )
        cv.circle(image, (x, y), r, (255, 226, 194), -1)
    return image


class NewYearTest(unittest.TestCase):
    def test_tracks_moving_arms_and_outline(self):
        for points in [
            [(367, 734, 58), (743, 732, 58)],
            [(519, 844, 84), (901, 828, 80)],
            [(415, 791, 72), (769, 812, 68)],
        ]:
            arms = locate(puppet(points))
            for a, (x, y, r) in zip(arms, points):
                self.assertLess(np.hypot(a.x - x, a.y - y), 12)
                self.assertLess(abs(a.radius - r), 12)
                self.assertLess(a.shoulder[1], y - r)
                self.assertGreater(
                    cv.pointPolygonTest(a.outline, (x, y), True), r * 0.76
                )
                self.assertLess(cv.pointPolygonTest(a.outline, (x + 2 * r, y), True), 0)

    def test_no_fallback_for_missing_or_misaligned_pair(self):
        for points in [[], [(451, 793, 73)], [(451, 699, 73), (865, 877, 73)]]:
            with self.assertRaises(NoArms):
                locate(puppet(points))

    def test_round_dots_are_not_arms(self):
        image = puppet([])
        for x in [391, 805]:
            cv.circle(image, (x, 778), 72, (245, 233, 210), -1)
        with self.assertRaises(NoArms):
            locate(image)

    def test_forearm_moves_without_clothes(self):
        photo = puppet([(467, 792, 70), (854, 790, 72)])
        rng = np.random.default_rng(72)
        photo = np.clip(
            photo.astype(np.int16) + rng.integers(-14, 15, photo.shape[:2] + (1,)),
            0,
            255,
        ).astype(np.uint8)
        arms = locate(photo)
        layers = [Forearm(a) for a in arms]
        still = uncover(photo, layers)
        self.assertTrue(np.array_equal(bend(photo, still, layers, (0, 0)), photo))
        for lift in (-26, 26):
            frame = bend(photo, still, layers, (lift, -lift))
            for layer, d in zip(layers, (lift, -lift)):
                x, y, r = layer.arm.x, layer.arm.y, layer.arm.radius
                # 手掌整体平移，不变形。
                box = np.s_[y - r // 2 : y + r // 2, x - r // 2 : x + r // 2]
                moved = np.s_[y - r // 2 + d : y + r // 2 + d, box[1]]
                error = np.abs(frame[moved].astype(int) - photo[box].astype(int))
                self.assertLess(error.mean(), 2)
                # 手腕跟随手掌，肩部不动，中间连续过渡且不折叠。
                column = layer.along
                self.assertGreater(column[round(y - 0.95 * r)], 0.9)
                self.assertLess(column[layer.arm.shoulder[1]], 0.02)
                self.assertLess(np.abs(np.diff(layer.along)).max() * 27, 0.9)
            # 手臂层扫过的范围以外，衣服和背景逐像素不变。
            swept = np.maximum.reduce([layer.alpha for layer in layers]) > 0
            swept = cv.dilate(swept.astype(np.uint8), np.ones((55, 1), np.uint8))
            self.assertTrue(np.array_equal(frame[swept == 0], photo[swept == 0]))
            top = min(a.shoulder[1] for a in arms) - 12
            self.assertTrue(np.array_equal(frame[:top], photo[:top]))
            middle = np.s_[:, 648:672]
            self.assertTrue(np.array_equal(frame[middle], photo[middle]))

    def test_slow_loop(self):
        buf = io.BytesIO()
        animate(puppet([(467, 792, 70), (854, 790, 72)]), buf)
        gif = Image.open(buf)
        self.assertEqual(
            (gif.size, gif.n_frames, gif.info["loop"]), ((640, 640), 24, 0)
        )
        frames = [np.array(f.convert("RGB")) for f in ImageSequence.Iterator(gif)]
        self.assertEqual(
            sum(f.info["duration"] for f in ImageSequence.Iterator(gif)), 970
        )
        changed = np.any(np.ptp(np.stack(frames), axis=0) > 0, axis=2)
        self.assertFalse(changed[:255].any())
        self.assertFalse(changed[:, :142].any())
        # 验证两臂之间的躯干和画面底边不动，包含编码后的全部帧。
        self.assertFalse(changed[:, 405:420].any())
        self.assertFalse(changed[600:, :].any())
        for x in [292, 534]:
            self.assertTrue(changed[460:520, x - 52 : x + 52].any())
        self.assertTrue(np.array_equal(frames[1], frames[-1]))


if __name__ == "__main__":
    unittest.main()
