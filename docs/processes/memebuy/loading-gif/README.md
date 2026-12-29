# 加载中动图

[`loading-gif/v1` 调用合同](../../api.md#加载中动图)面向 Memebuy 单张照片。Pipipi 负责生成成品，模板上架、审核和展示由产品端另行接入。

## 执行与资源

- [Registration](../../../../src/processes/loading-gif/registration.ts) 使用共享时限和内部图片服务。运行编号作为幂等键，已完成请求复用记录。已进入上传但结果不明时保留占位，不重复写入。运行归档中输入地址只保留摘要。
- 图片服务锁定公网 DNS，限制输入大小和解码像素，使用固定 Python 解释器与 CPU 推理。每实例同一时间仅处理一张照片，忙时返回依赖失败。单次子进程最长 25 秒，取消时结束。通过标准流传照片与 GIF，不向子进程传 URL、模型配置或存储凭据。
- [绘制器](../../../../renderers/loading-gif/render.py) 使用 YOLO11s-seg 做实例分割，根据掩膜重心和内切圆选择最多十二个位置。目标包括常见交通工具、宠物、随身物品、餐具、食品和桌面物品，跳过路人。全身照可能落在躯干，遮挡时可能漏选或误选。未选中时明确失败。
- 归一化模糊只采样主体颜色。各帧共用底图和调色板，按 44 个时间点绘制伸缩弧线，未变化的像素写成透明以控制体积。相邻相同帧允许合并。上传前验证 GIF、帧尺寸、无限循环和总时长。生产存储沿用内部图片服务 OSS，须返回 HTTPS URL。

## 本地准备

在项目根目录使用 Python 3.11 或 3.12。使用与 Dockerfile 相同的固定构件，下载仅在准备阶段发生。

```powershell
python -m venv artifacts/loading-gif/venv
artifacts/loading-gif/venv/Scripts/python.exe -m pip install --only-binary=:all: -r renderers/loading-gif/requirements.txt
curl.exe --create-dirs -fL https://huggingface.co/AXERA-TECH/YOLO11-Seg/resolve/9780eeb1abd166b2950d35d2e208a0d36b3c6963/yolo11s-seg.onnx -o artifacts/loading-gif/model.onnx
artifacts/loading-gif/venv/Scripts/python.exe -B renderers/loading-gif/test_render.py
node --import tsx examples/loading-gif.ts photo.jpg
```

Linux 使用虚拟环境中的 `bin/python`。构建和推理前校验 [YOLO11s-seg 权重与来源](../../../../renderers/loading-gif/MODELS.md)。图片等比缩放并补边至 640 × 640，去除重复检测后将实例掩膜还原至成品尺寸。常规置信度下限 0.45，有可靠餐具时碗类降至 0.15，最小面积占比 1.2%。

## 本地验收

本地样例启动生产目录和内部图片服务，替换素材读取与对象存储为本地文件，结果在 `artifacts/loading-gif/run-*`。不依赖生图服务。部署时需验证镜像内 CPU 推理、网络下载与 OSS 签名链接回读。
