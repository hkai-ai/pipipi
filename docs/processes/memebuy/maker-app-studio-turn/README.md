# Maker Studio 工作区问答、编辑与素材生成

`maker-app-studio-turn/v1` 从本回合的冻结文件回答问题或修改代码。创作者可提供风格参考图，按需生成的透明素材逐张推送到本回合。文件仅在内存中编辑，Memebuy 负责最终应用补丁。[Studio API](../../../api.md#maker-studio-工作区问答与编辑)

## 执行与步骤

1. 使用服务端配置的源站和 Bearer 密钥请求 `GET /maker-studio/turns/{turnId}/workspace`。路径接受 25 位小写 CUID。基线包含 `revision`、文本映射 `files` 与 `assets` 清单。
2. Agent 可列举、读取、写入和删除虚拟文件。可编辑路径包括根清单、已有的根级脚本和样式，以及 `src/` 下的 JS、TS（含 JSX、TSX 与模块扩展名）、CSS、JSON。路径段由字母、数字、下划线、连字符和非首位的点组成，禁止 `node_modules` 目录。清单必须保留应用 slug 和 `vendorVersion: "v1.1.0"`，禁止删除。基线与每次写入均按实际内容检查 32 个文件、单文件 128 KiB、总计 512 KiB 的上限。风格参考图复用现有图片解码器，支持短边至少 64 像素的单帧 PNG、JPEG 或 WebP。服务端受控下载并解码一次，Agent 接收图片附件，生图工具复用同一份像素。
3. `compile` 将当时的完整文件映射发送到回合的 `POST compile`，固定 `publishPreview: false`。编译诊断供模型修正。每次 `OK` 才保存送编快照与返回的哈希。每轮最多编译 `min(limits.maxCompiles, 6)` 次，自动补编计入同一额度。收到 `RATE_LIMITED` 时，显式编译和补编都按 `retryAfterSeconds` 等待，最多重试两次。等待超出回合的 540 秒时限时直接返回限流结果。
4. 模型交付 `{ reply, notes }`。正常结束时，若当前文件与最后成功快照有差异（从未成功时与基线比较），且还有编译次数，服务端自动补编一次。服务端仅将最后成功快照相对基线的差异组装为补丁，附带同次哈希。仍有未通过编译的改动时，在 `qaReport.notes` 注明丢弃。无成功快照或成功快照与基线相同时省略补丁和哈希。`rounds` 只统计返回成功或编译诊断的次数，限流与暂不可用均不扣额度，`compilePassed` 表示本轮有过成功编译。
5. 工具通过固定中文模板向 `POST progress` 发布步骤全量快照。素材采纳步骤携带回执中的 `assetIds`。首份立即发送，后续按一秒窗口合并，序号递增，成功回执为 HTTP 204。

工作区、进度和编译回调单次超时 10 秒，遇到网络中断、超时或 HTTP 503 时，一个请求在 30 秒内最多尝试三次。素材回调单次超时 25 秒，遇到网络中断、超时、HTTP 5xx 或 `409 {"status":"retry-later"}` 时，在 60 秒内最多推送八次。重试遵守 `Retry-After`，为仍在处理的素材保留跨过 30 秒接管阈值的机会。重发进度复用原快照和序号，进度暂不可用时记录告警并继续。401、403 和其余 409 结束整轮。回调拒绝重定向。

## 预算与收尾

前 36 次工具调用可用，第 37 次起所有工具返回 `BUDGET_REACHED`。已知费用达到本轮美元额度的 90% 时也停止全部工具。编译次数耗尽只限制编译，素材额度耗尽只限制生图。模型正常结束且还有编译次数时，服务端仍可补编待交付的修改。

Pi 的硬上限为 44 次工具调用。540 秒自停从回合开始计时，为外层 600 秒时限预留 60 秒。Agent 超限、超时、执行失败或最终答复未通过 JSON 语法或字段校验时，已有成功快照就交付该快照和固定答复，否则整轮失败。素材、编译或进度回调鉴权失败或回合已终态时，结束本轮并返回依赖失败。

## 素材与费用

`generate_assets` 按请求顺序逐张生成。服务端固定使用共享网关的 `gpt-image-2.6-sunburst`、1024×1024、中等质量和原生透明 PNG。无参考图走生成，有参考图走编辑。收到的 PNG 要有实际透明和可见的像素。无效成图返回 `INVALID_IMAGE`，仍计入本轮生图费用。

每张通过快检的图片通过 `POST /maker-studio/turns/{turnId}/assets` 提交。multipart 字段为 `image`、`clientRef`、`label` 和可选的 `group`，含边界的请求体限 4 MiB。每张图分配独立的 `clientRef`。重试时原样重发同键同图。

回执的 `status` 为 `accepted` 时，工具将 `assetId` 和完整 `manifestEntry` 交还 Agent；为 `rejected` 时返回原因 `MODERATION`、`BLOCKED`、`LIMIT` 或 `INVALID_IMAGE`。入库回调持续不可用时，工具将当张标为 `CALLBACK_UNAVAILABLE` 并继续处理下一张。Agent 只采用已接受的条目，被拒的素材不补画。被拒或生成失败的素材由流程在回复末尾逐条列出（最多八条，超出的计数），正文过长时截断正文、保留清单。收到 `LIMIT`、达到采纳上限，或主账本余额不足下一张估价时，工具保留当前批次的回执并返回 `BUDGET_REACHED`，后续生图调用也会收到该提示。仅在工具实际返回过预算提示且模型正常收尾时记录 `budgetStop: "soft"`。

每张成功生成的图按服务端估价 **0.04 USD** 计一次，包括没通过快检或入库审核的图片。单张生图失败时工具返回 `GENERATION_FAILED` 并继续生成下一张，供应商报错原文只写入 `maker_studio_asset_generation_failed` 日志，不回给 Agent。发出前失败或供应商明确以 4xx 拒绝时记零，发出后超时等可能计费的失败记为未知。图片客户端使用独立的临时账本，主账本记录逐张估价及 Agent 自身费用。推送重试复用已生成的字节。已派发生图且整轮无法交付时，回合返回 `DEPENDENCY_FAILURE_AFTER_COMMIT`。

## 验证与发布

[流程实现](../../../../src/processes/maker-app-studio/registration.ts)、[问答与编辑测试](../../../../test/maker-app-studio.test.ts)和[素材测试](../../../../test/maker-app-studio-assets.test.ts)覆盖本地 HTTP 入口、素材回执、参考图、费用、工具保护、编译额度、补编与回退。镜像在非 root、禁网阶段校验固定的 `maker-app-studio-reader@v6` 摘要。来源为团队 Skills 仓库标签 `maker-app-studio-reader/v6`，升级按[团队版本管理](../../../runtime-skill-versioning.md)同步。

真实验收会产生模型费用并写入 Memebuy。部署素材回调并配置共享模型网关后，在授权回合生成带参考图的素材，核对逐张入库、进度、透明度和实际费用。再要求“把标题改成红色”，核对代码补丁与编译哈希。[启动配置](../../../mvp-release-runbook.md#studio-回合回调)
