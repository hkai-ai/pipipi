# 跨年举牌慢拍

[`new-year-gif/v1` 调用合同](../../api.md#跨年举牌慢拍)供 Memebuy 使用。模板上架和产品绑定另行接入。

## 执行

- [Registration](../../../../src/processes/loading-gif/registration.ts) 复用共享时限，通过内部图片服务按 runId 占位。输入地址归档仅保留摘要。每实例最多同时执行一个跨年请求。
- [图片适配器](../../../../src/business-api/new-year-gif.ts) 锁定公网 DNS，不跟随重定向。先验证静态照片，再按显示方向缩小至最长边 1280 以内。复用图片网关，由服务端固定 GPT Image 2.6 Flare 和构图，每次只派发一次，一次得到 1920 × 1920 的九宫格，同一玩偶双手一起从腰部逐格抬到胸口。让两手同步抬起比交替抬起更容易画准，交替由本地程序错开。生产不存储中间底图。
- [本地绘制](../../../../renderers/new-year-gif/render.py) 先裁掉每格边缘，以中间一格为底图，按头部和天空校正其余各格的平移。在底图寻找左右手掌，再向两端逐格跟踪同一只手，按实测高度排序并去掉重复的格子，因此不依赖模型画得是否均匀。以手的轨迹为中心比较各格差异得到两侧手臂的范围，离轨迹越远要求差别越大，避免把每格重画的发丝和花草当成手臂；范围内再按手掌和袖子的颜色从每格取出手臂，手内侧超出手掌的部分按身体处理，同色花纹不会被当成手臂；后面的头发和衣服统一用同一份画面；脸、背景和其余衣服始终是底图。相邻高度之间按手掌位移引导光流，平滑后取较近的一格变形补帧，不叠化两格，避免出现半透明的旧手；手贴着底边的一格下方没有画面，改由上面一格往下变形；只有手臂参与变形，后面的画面不动。左右手错开半拍交替抬起，数字横向固定，只随手直上直下。
- 找不到成对手掌、某只手没有抬起、相邻高度相差过大、各格不是同一画面或镜头移动过大时识别失败，不使用默认坐标。各格的布料花纹可能有细微差别，手臂附近的纹理会随格子轻微变化。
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

验收时逐帧检查手臂没有撕裂或残影、手臂以外的衣服和背景不动、数字与掌心同步，并确认人物五官端正、手不是孤立的圆球。上线前应验证生产网关模型权限、容器运行、OSS 上传及动图回读。
