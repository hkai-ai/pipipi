# photo-animation/v1

把一张照片做成 512×512 的循环 GIF，供 Memebuy 动图模板（`gallery.photo_animation`）使用。

## 契约

- 输入：`sourceImageUrl`（公网 HTTPS，PNG / JPEG / WebP，至少 320×240）与 `motion`（`wave` 挥手、`nod` 点头、`jump` 蹦跳、`dance` 摇摆）。
- 输出：`{ image: { url, contentType: "image/gif", width, height, expiresAt? } }`。
- 成品：9 帧、每帧 120 毫秒、无限循环、不超过 20 MB；不透明背景，不加水印或文字。静态封面、内容审核与 AI 标识由 Memebuy 处理。

## 执行顺序

1. 下载并校验参考图，统一方向与色彩。
2. 用母版改图同一图片编辑能力生成一张 1536×1536 的 3×3 连续动作图，每次运行最多一次付费调用，`runId` 是下游幂等键。
3. 等分切成 9 帧，每格向内收 2%，合成循环 GIF 并核对帧数与体积。
4. 以内容摘要为名存入对象存储。

流程没有 Agent，也不使用 Runtime Skill；动作指令写在服务端 [`motion.ts`](../../../../src/processes/photo-animation/motion.ts)。新增动作时在该目录登记，并同步 Memebuy 的能力选项；画风不同的动图模板另建准确 Process。

## 失败

| 错误 | 含义 |
| --- | --- |
| `INVALID_INPUT` | 参考图无法读取或格式不受支持，未产生费用 |
| `DEPENDENCY_FAILURE` | 图片服务明确拒绝，或服务未配置图片网关、对象存储 |
| `DEPENDENCY_FAILURE_AFTER_COMMIT` | 付费请求发出后失败，不得直接重放 |

不自动重试。使用默认 Process 时限，内部图片调用沿用 `CRT_IMAGE_TIMEOUT_MS`。

## 代码与测试

- [`src/processes/photo-animation/`](../../../../src/processes/photo-animation)
- [`src/business-api/photo-animation.ts`](../../../../src/business-api/photo-animation.ts)，内部入口 `POST /photo-animations`
- [`test/photo-animation.test.ts`](../../../../test/photo-animation.test.ts)

确定性测试不调用真实模型。人物一致性、帧间抖动与循环衔接只能由真实成片人工验收，不做自动判定。

## 发布门禁

先部署 Pipipi 的 API、Worker 与内部图片服务，再部署 Memebuy 能力并导入模板草稿。
