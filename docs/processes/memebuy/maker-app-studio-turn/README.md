# Maker Studio 工作区问答与素材生成

`maker-app-studio-turn/v1` 根据冻结的工作区回答创作者问题，按需生成透明素材并逐张推送到所属回合。调用方提交回合元数据，运行结束后释放文件和参考图。[公开 API](../../../api.md#maker-studio-工作区问答)

## 执行与步骤

1. 使用服务端配置的源站和 Bearer 密钥请求 `GET /maker-studio/turns/{turnId}/workspace`。路径接受 25 位小写 CUID。基线包含 `revision`、文本映射 `files` 与 `assets` 清单。
2. `list_files` 和 `read_file` 访问内存文件映射。按 UTF-8 计量，上限为 32 个文件、单文件 128 KiB、合计 512 KiB。风格参考图复用现有图片解码器，支持短边至少 64 像素的单帧 PNG、JPEG 或 WebP。服务端受控下载并解码一次，Agent 接收图片附件，生图工具复用同一份像素。
3. 工具用固定中文模板生成步骤。向同一路径前缀的 `POST progress` 发送 `{ seq, steps }`，素材采纳步骤携带服务端返回的 `assetIds`。首份快照立即发送，后续按一秒窗口合并。每份都包含此前全部步骤，序号递增，成功回执为 HTTP 204。
4. 模型交付 `{ reply, notes }`，服务端加入工具调用次数、实际模型及版本证据。当前基线只读，编译轮数为零。文件写入和补丁交付由编译流程接入。

## 素材与费用

`generate_assets` 按请求顺序逐张生成。服务端固定使用共享网关的 `gpt-image-1.5`、1024×1024、中等质量和原生透明 PNG。无参考图走生成，有参考图走编辑。收到的 PNG 要有实际透明和可见的像素。无效成图返回 `INVALID_IMAGE`，仍计入本轮生图费用。

每张通过快检的图片通过 `POST /maker-studio/turns/{turnId}/assets` 提交。multipart 字段为 `image`、`clientRef`、`label` 和可选的 `group`，含边界的请求体限 4 MiB。每张图分配独立的 `clientRef`。单次回调超时 10 秒，断线、超时或 HTTP 503 最多尝试三次，原样重发同键同图。401 或 409 结束本回合。回调拒绝重定向。

回执的 `status` 为 `accepted` 时，工具将 `assetId` 和完整 `manifestEntry` 交还 Agent；为 `rejected` 时返回原因 `MODERATION`、`BLOCKED`、`LIMIT` 或 `INVALID_IMAGE`。Agent 只采用已接受的条目，可按拒绝原因补画或少用。收到 `LIMIT`、达到采纳上限，或主账本余额不足下一张估价时，工具保留当前批次的回执并返回 `BUDGET_REACHED`，在最终证据中记录 `budgetStop: "soft"`。

每张成功生成的图按服务端估价 **0.04 USD** 计一次，包括没通过快检或入库审核的图片。图片客户端使用独立的临时账本，主账本记录逐张估价及 Agent 自身费用。推送重试复用已生成的字节。已派发生图后发生回调或交付故障时，回合返回 `DEPENDENCY_FAILURE_AFTER_COMMIT`。

## 验证与发布

[流程实现](../../../../src/processes/maker-app-studio/registration.ts)、[问答测试](../../../../test/maker-app-studio.test.ts)和[素材测试](../../../../test/maker-app-studio-assets.test.ts)覆盖本地 HTTP 入口、回执、参考图、费用、预算和失败边界。镜像在非 root、禁网阶段校验固定的 `maker-app-studio-reader@v3` 摘要。正式发布前按[团队版本管理](../../../runtime-skill-versioning.md)补齐来源标签、提交与目录树记录。

真实验收会产生模型费用并写入 Memebuy。部署素材回调并配置共享模型网关后，在授权回合生成带参考图的素材，核对逐张入库、进度、透明度和实际费用。[启动配置](../../../mvp-release-runbook.md#studio-回合回调)
