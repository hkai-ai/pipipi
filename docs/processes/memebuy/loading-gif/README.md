# 加载中动图

[`loading-gif/v1` 调用合同](../../api.md#加载中动图)面向 Memebuy 单张照片。Pipipi 负责生成成品，模板上架、审核和展示由产品端另行接入。

## 执行与资源

- [Registration](../../../../src/processes/loading-gif/registration.ts) 使用共享时限和内部图片服务。运行编号作为幂等键，已完成请求复用记录。已进入上传但结果不明时保留占位，不重复写入。运行归档中输入地址只保留摘要。
- 图片服务锁定公网 DNS，限制输入大小和解码像素，使用固定 Python 解释器与 CPU 推理。每实例同一时间仅处理一张照片，忙时返回依赖失败。单次子进程最长 25 秒，取消时结束。通过标准流传照片与 GIF，不向子进程传 URL、模型配置或存储凭据。
- 图片服务先把照片缩到 960 像素以内，经图片模型网关请 `qwen3.7-flash` 挑出该加圈的元素，最多十二个方框。主角必选，另加少量显眼物品，一堆同类则都选，桌椅、窗户等陪衬不选。单次最长 12 秒。出错、超时或没有挑出元素时，由本地模型自行找元素，并输出 `loading_gif_pick_failed` 日志，只含状态码或错误类型。
- [绘制器](../../../../renderers/loading-gif/render.py) 用 YOLO11s-seg 按三种缩放各识别一遍，只取轮廓，不看种类，为每个方框配上最吻合的轮廓。细碎、空心或对不上时，改为在方框内按颜色抠图。大半被更大元素裹住的（如手里的零食）并入大元素一起模糊，不单独加圈；只有少量重叠时，重叠处归较小的元素。再根据掩膜重心和内切圆定圈的位置。自行找元素时不区分主次，可能圈到桌椅和窗户，也可能漏掉卡通角色。仍未找到时明确失败。
- 归一化模糊只采样主体颜色。各帧共用底图和调色板，按 50 个等长时间点绘制伸缩弧线，弧线每个循环正好转一圈且不会消失，未变化的像素写成透明以控制体积。相邻相同帧允许合并。上传前验证 GIF、帧尺寸、无限循环和总时长。生产存储沿用内部图片服务 OSS，须返回 HTTPS URL。

## 本地准备

在项目根目录使用 Python 3.11 或 3.12。使用与 Dockerfile 相同的固定构件，下载仅在准备阶段发生。

```powershell
python -m venv artifacts/loading-gif/venv
artifacts/loading-gif/venv/Scripts/python.exe -m pip install --only-binary=:all: -r renderers/loading-gif/requirements.txt
curl.exe --create-dirs -fL https://huggingface.co/AXERA-TECH/YOLO11-Seg/resolve/9780eeb1abd166b2950d35d2e208a0d36b3c6963/yolo11s-seg.onnx -o artifacts/loading-gif/model.onnx
artifacts/loading-gif/venv/Scripts/python.exe -B renderers/loading-gif/test_render.py
node --import tsx examples/loading-gif.ts photo.jpg
```

Linux 使用虚拟环境中的 `bin/python`。构建和推理前校验 [YOLO11s-seg 权重与来源](../../../../renderers/loading-gif/MODELS.md)。图片等比缩放并补边至 640 × 640，去除重复检测后将实例掩膜还原至成品尺寸。自行找元素时，各种类置信度之和下限为 0.45，最小面积占比 1.2%。

## 本地验收

本地样例启动生产目录和内部图片服务，替换素材读取与对象存储为本地文件，结果在 `artifacts/loading-gif/run-*`。不依赖生图服务。设置 `MODEL_GATEWAY_BASE_URL` 和 `MODEL_GATEWAY_API_KEY` 后与线上一致，由看图模型挑元素，会产生少量调用费用；未设置时只用本地模型。部署时需验证镜像内 CPU 推理、网络下载与 OSS 签名链接回读。
