"""用合成色块验证圆心约束、循环节奏和静止背景，不需要模型权重。"""

import io
import unittest
from unittest.mock import patch

import numpy as np
from PIL import Image, ImageSequence
from render import (
    background,
    encode,
    layout,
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

    def test_selection_and_padding(self):
        # 路人、手袋、碗、瓶子、重复手袋和小碎片。瓶子达到阈值才降低碗的门槛。
        predictions = np.zeros((6, 116), np.float32)
        predictions[:, :4] = [
            [320, 320, 640, 256],
            [160, 256, 320, 128],
            [480, 384, 320, 128],
            [480, 256, 320, 128],
            [160, 256, 320, 128],
            [160, 384, 8, 8],
        ]
        predictions[np.arange(6), 4 + np.array([0, 26, 45, 39, 26, 16])] = [
            0.99,
            0.9,
            0.2,
            0.3,
            0.7,
            0.8,
        ]
        predictions[:, 84] = 1
        prototypes = np.ones((32, 160, 160), np.float32)
        args = (predictions, prototypes, (80, 200), (0, 192, 640, 256, 3.2))
        selected = list(select_masks(*args))
        self.assertEqual(len(selected), 1)
        self.assertEqual(selected[0].shape, (80, 200))
        self.assertEqual(selected[0][:40, :100].sum(), 4000)
        self.assertEqual(selected[0].sum(), 4000)
        predictions[3, 4 + 39] = 0.6
        selected = list(select_masks(*args))
        self.assertEqual(len(selected), 3)
        self.assertEqual(selected[1][5, 150], 1)
        self.assertEqual(selected[2][70, 150], 1)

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
        total = 0
        changed = np.zeros(image.shape[:2], bool)
        first = np.asarray(gif.convert("RGB"))
        for frame in ImageSequence.Iterator(gif):
            total += frame.info["duration"]
            changed |= np.any(first != np.asarray(frame.convert("RGB")), axis=2)
        self.assertEqual(total, 1830)
        self.assertGreater(gif.n_frames, 30)
        yy, xx = np.indices(changed.shape)
        for x, y, radius, mask in circles:
            self.assertTrue(mask[y, x])
            region = np.hypot(xx - x, yy - y) <= 1.3 * radius + 3
            self.assertTrue(changed[region].any())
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
