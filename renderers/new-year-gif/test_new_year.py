"""用随机位移、不同体型和缺失手掌的合成场景验收，不依赖真实用户照片。"""

import io
import unittest

import cv2 as cv
import numpy as np
from PIL import Image, ImageSequence
from render import Forearm, NoArms, animate, locate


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

    def test_fixed_sleeve_and_torso(self):
        # 纹理紧贴掌缘，能发现手臂外侧或下方一同拉伸的情况。
        photo = puppet([(467, 792, 70), (854, 790, 72)])
        rng = np.random.default_rng(72)
        photo = np.clip(
            photo.astype(np.int16) + rng.integers(-14, 15, photo.shape[:2] + (1,)),
            0,
            255,
        ).astype(np.uint8)
        for arm in locate(photo):
            layer = Forearm(photo, arm)
            mask = np.zeros(photo.shape[:2], np.uint8)
            cv.fillPoly(mask, [arm.palm], 1)
            # 两个方向的最大位移，加上接触阴影和边缘抗锯齿。
            allowed = cv.dilate(mask, np.ones((66, 25), np.uint8), anchor=(12, 18))
            for lift in (-38, 0, 9):
                frame = photo.copy()
                layer.project(frame, lift)
                delta = np.any(frame != photo, axis=2)
                self.assertFalse(delta[allowed == 0].any())
                self.assertFalse(delta[: arm.shoulder[1]].any())
                if lift:
                    self.assertGreater(delta.sum(), 5000)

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
        # 验证两掌中间的躯干和手下方仍可见的袖口，包含编码后的全部帧。
        self.assertFalse(changed[440:580, 365:452].any())
        self.assertFalse(changed[575:, :].any())
        for x in [292, 534]:
            self.assertTrue(changed[460:520, x - 52 : x + 52].any())
        self.assertTrue(np.array_equal(frames[1], frames[-1]))


if __name__ == "__main__":
    unittest.main()
