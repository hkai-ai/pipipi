# 加载中动图分割模型

元素由 `qwen3.7-flash` 经模型网关挑选，轮廓由本地模型提取。本地模型使用 Ultralytics YOLO11s-seg，输入为 640 × 640 的 RGB 图片。构建时从 [AXERA-TECH 的固定版本](https://huggingface.co/AXERA-TECH/YOLO11-Seg/blob/9780eeb1abd166b2950d35d2e208a0d36b3c6963/yolo11s-seg.onnx) 下载未裁剪的 `yolo11s-seg.onnx`，保存为 `artifacts/loading-gif/model.onnx`。

- SHA-256 为 `8f1d774af7212af31a43c6a658660c7beeee89b04bc669bf7583680f97ffc694`。
- ONNX 元数据标注 Ultralytics 8.3.0、AGPL-3.0。上线前请核对 [Ultralytics 授权条款](https://www.ultralytics.com/license) 和项目实际授权范围。
