# 跨年举牌慢拍

[`new-year-gif/v1` 调用合同](../../api.md#跨年举牌慢拍)供 Memebuy 使用。模板上架和产品绑定另行接入。

## 执行

- [Registration](../../../../src/processes/loading-gif/registration.ts) 复用共享时限，通过内部图片服务按 runId 占位。输入地址归档仅保留摘要。每实例最多同时执行一个跨年请求。
- [图片适配器](../../../../src/business-api/new-year-gif.ts) 锁定公网 DNS，不跟随重定向。先验证静态照片，再按显示方向缩小至最长边 1280 以内。复用图片网关，由服务端固定 GPT Image 2.6 Flare 和构图，每次只派发一次，得到 1024 × 1024 的正面毛绒角色。生产不存储中间底图。
- [本地绘制](../../../../renderers/new-year-gif/render.py) 在画面下部寻找圆形亮色手掌，按梯度、大小、高差和间距配对。单独跟踪闭合掌缘与袖口边界，沿两侧寻找肩部。手掌和袖子作为一层上下移动，位移沿手臂向肩部连续归零，手腕不会断开。衣服、躯干和背景逐像素固定，手臂移开后露出的窄边用轮廓外侧的镜像纹理补上。两手交替举起数字。识别依赖清晰正面、两手分开、与袖子存在反差的构图。袖口和掌心的位置为视觉估计，轮廓漏掉袖口时，漏掉的部分会留在原处。识别失败不使用默认坐标。
- Python 子进程只接收生成底图，最长 25 秒。复用图片服务的 OSS 上传，上传前检查尺寸、帧数、时长和循环。已完成的同键请求回放成品，生图发出后即使识别失败也保留占位，禁止自动重试。不同输入复用同键拒绝执行。

## 本地验收

Python 3.11 或 3.12，虚拟环境与加载中动图共享。首次安装需要联网，已有环境可直接运行测试。

```powershell
python -m venv artifacts/loading-gif/venv
artifacts/loading-gif/venv/Scripts/python.exe -m pip install --only-binary=:all: -r renderers/loading-gif/requirements.txt
artifacts/loading-gif/venv/Scripts/python.exe -B renderers/new-year-gif/test_new_year.py
npm test -- test/new-year-gif.test.ts test/loading-gif.test.ts
```

以下命令会将输入照片发往配置的图片网关，每张可能产生一次生图费用。仅在获准后使用。通过本地两个 HTTP 入口运行，以本地文件代替公网下载及 OSS，将验收底图与 GIF 存放于 `artifacts/new-year-gif/run-*`，不要提交这些文件。

```powershell
node --env-file=.env --import tsx examples/loading-gif.ts --new-year-live pet.jpg portrait.jpg
```

验收时检查手腕和袖口始终与前臂相连、手臂旁的衣服图案不变形、肩部以上固定、数字与掌心同步，并确认人物五官端正、手不是孤立的圆球。上线前应验证生产网关模型权限、容器运行、OSS 上传及动图回读。
