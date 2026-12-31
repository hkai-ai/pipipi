"""用合成色块验证圆心约束、循环节奏和静止背景，不需要模型权重。"""

import io
import unittest
from unittest.mock import patch

import numpy as np
from PIL import Image, ImageSequence
from render import (
    background,
    detect,
    encode,
    fit,
    layout,
    match,
    open_model,
    prepare,
    read_photo,
    select_masks,
)


class RenderTest(unittest.TestCase):
    def test_preparation(self):
        photo = np.full((80, 200, 3), [255, 0, 0], np.uint8)
        tensor, padding = prepare(photo)
        self.assertEqual(tensor.shape, (1, 3, 640, 640))
        self.assertEqual(tensor.dtype, np.float32)
        self.assertEqual(padding, (0, 192, 640, 256, 3.2))
        np.testing.assert_allclose(tensor[0, :, 191, 0], 114 / 255)
        np.testing.assert_array_equal(tensor[0, :, 192, 0], [1, 0, 0])

    def test_detects_anything_whatever_its_label(self):
        # 人、手袋和重复的手袋、种类拿不准的角色、把握不足的瓶子、小碎片。
        predictions = np.zeros((6, 116), np.float32)
        predictions[:, :4] = [
            [160, 256, 320, 128],
            [480, 256, 320, 128],
            [480, 256, 316, 128],
            [160, 384, 320, 128],
            [480, 384, 320, 128],
            [480, 440, 8, 8],
        ]
        predictions[range(5), 4 + np.array([0, 26, 26, 15, 39])] = [
            0.9,
            0.8,
            0.7,
            0.3,
            0.3,
        ]
        predictions[3, 4 + 16] = 0.3
        predictions[5, 4] = 0.9
        predictions[:, 84] = 1
        prototypes = np.ones((32, 160, 160), np.float32)
        args = (predictions, prototypes, (80, 200), (0, 192, 640, 256, 3.2))
        masks = select_masks(detect(*args))
        self.assertEqual([mask.sum() for mask in masks], [4000] * 3)
        self.assertEqual(masks[0][:40, :100].sum(), 4000)
        self.assertEqual(masks[1][:40, 100:].sum(), 4000)
        self.assertEqual(masks[2][40:, :100].sum(), 4000)
        # 有方框对照时保留把握不足的对象，自行找元素时仍不采用。
        items = list(detect(*args, 0.05))
        self.assertEqual(len(items), 4)
        self.assertEqual(len(select_masks(items)), 3)

    def test_matches_boxes_to_outlines(self):
        photo = np.full((400, 400, 3), 240, np.uint8)
        person = np.zeros((400, 400), np.uint8)
        person[50:350, 50:250] = 1
        cup = np.zeros_like(person)
        cup[200:260, 180:240] = 1
        table = np.ones_like(person)
        # 衣服上的图案会在轮廓里留下空洞。
        printed = person.copy()
        printed[100:140, 100:140] = 0
        items = [(0.9, table), (0.6, printed), (0.1, cup)]
        boxes = [(50, 50, 250, 350), (180, 200, 240, 260)]
        # 杯子被人整个裹住，跟着人一起模糊；没有被挑中的桌子不加圈。
        for order in (boxes, boxes[::-1]):
            (mask,) = match(photo, items, order)
            self.assertGreater(mask[100:140, 100:140].mean(), 0.99)
            self.assertGreater(mask[200:260, 180:240].mean(), 0.99)
            self.assertLess(mask.sum(), 1.02 * person.sum())
            self.assertEqual(len(layout([mask])), 1)

    def test_keeps_separate_ring_for_item_sticking_out(self):
        photo = np.full((400, 400, 3), 240, np.uint8)
        person = np.zeros((400, 400), np.uint8)
        person[50:350, 50:250] = 1
        cup = np.zeros_like(person)
        cup[200:260, 225:300] = 1
        boxes = [(50, 50, 250, 350), (225, 200, 300, 260)]
        first, second = match(photo, [(0.9, person), (0.8, cup)], boxes)
        # 重叠处归较小的元素。
        self.assertGreater(np.mean(second[202:258, 227:298]), 0.99)
        self.assertFalse(np.any(first & second))
        self.assertEqual(len(layout([first, second])), 2)

    def test_cuts_out_when_no_outline_fits(self):
        photo = np.full((300, 300, 3), (90, 140, 230), np.uint8)
        photo[80:220, 90:210] = (230, 120, 40)
        # 只有边缘的空心轮廓不能用。
        ring = np.zeros((300, 300), np.uint8)
        ring[78:222, 88:212] = 1
        ring[84:216, 94:206] = 0
        self.assertLess(fit(ring, (90, 80, 210, 220)), 0.6)
        (mask,) = match(photo, [(0.9, ring)], [(90, 80, 210, 220)])
        self.assertGreater(mask[85:215, 95:205].mean(), 0.98)
        self.assertLess(mask[:70].sum() + mask[230:].sum(), 1)
        # 方框占满画面也不报错。
        match(photo, [], [(0, 0, 300, 300)])

    def test_model_digest_required_before_loading(self):
        with (
            patch("pathlib.Path.open", return_value=io.BytesIO(b"unverified")),
            patch("render.ort.InferenceSession") as load,
        ):
            with self.assertRaisesRegex(RuntimeError, "分割模型校验失败"):
                open_model()
            load.assert_not_called()

    def test_animation(self):
        image = np.random.default_rng(1).integers(0, 256, (300, 500, 3), dtype=np.uint8)
        masks = []
        for offset in (0, 170, 340):
            mask = np.zeros(image.shape[:2], np.uint8)
            mask[45:250, offset : offset + 150] = 1
            mask[45:200, offset : offset + 50] = 0
            masks.extend([mask, mask])
        circles = layout(masks)
        self.assertEqual(len(circles), 3)
        flat = background(image, circles)
        self.assertTrue(np.array_equal(flat[0], image[0]))
        stream = io.BytesIO()
        encode(flat, circles, stream)
        gif = Image.open(stream)
        self.assertEqual(gif.info["loop"], 0)
        durations = []
        arcs = []
        changed = np.zeros(image.shape[:2], bool)
        first = np.asarray(gif.convert("RGB"))
        for frame in ImageSequence.Iterator(gif):
            durations.append(frame.info["duration"])
            pixels = np.asarray(frame.convert("RGB"))
            changed |= np.any(first != pixels, axis=2)
            arcs.append(np.all(pixels == 255, axis=2))
        self.assertEqual(durations, [30] * 50)
        yy, xx = np.indices(changed.shape)
        for x, y, radius, mask in circles:
            self.assertTrue(mask[y, x])
            region = np.hypot(xx - x, yy - y) <= 1.3 * radius + 3
            self.assertTrue(changed[region].any())
            # 含末帧回到首帧，圆弧每帧都要接着上一帧的位置，不能消失或跳开。
            for before, after in zip(arcs, arcs[1:] + arcs[:1]):
                self.assertTrue((before & after & region).any())
            changed[region] = False
        self.assertFalse(changed.any())

    def test_table_of_dishes(self):
        # 一桌菜每个碗盘都有加载圈，数量超过上限时截断；复杂画面的体积也要远低于 12 MB 的接收上限。
        image = np.random.default_rng(1).integers(0, 256, (900, 900, 3), dtype=np.uint8)
        masks = []
        for i in range(16):
            mask = np.zeros(image.shape[:2], np.uint8)
            y, x = 225 * (i // 4), 225 * (i % 4)
            mask[y + 20 : y + 205, x + 20 : x + 205] = 1
            masks.append(mask)
        self.assertEqual(len(layout(masks[:8])), 8)
        circles = layout(masks)
        self.assertEqual(len(circles), 12)
        stream = io.BytesIO()
        encode(background(image, circles), circles, stream)
        self.assertLess(stream.tell(), 4_000_000)

    def test_rejects_unreadable_small_and_animated_inputs(self):
        for size, fmt in [((64, 64), "PNG"), ((180, 180), "WEBP")]:
            stream = io.BytesIO()
            image = Image.new("RGB", size)
            if fmt == "WEBP":
                image.save(
                    stream,
                    fmt,
                    save_all=True,
                    append_images=[Image.new("RGB", size, "red")],
                )
            else:
                image.save(stream, fmt)
            with self.assertRaises(SystemExit) as failure:
                read_photo(stream)
            self.assertEqual(failure.exception.code, 2)
        with self.assertRaises(SystemExit):
            read_photo(io.BytesIO(b"failed"))
        self.assertEqual(layout([]), [])


if __name__ == "__main__":
    unittest.main()
