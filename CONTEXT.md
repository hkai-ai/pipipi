# Business Processing 项目上下文

本文记录项目长期稳定的业务背景、范围和共同语言。它帮助产品、开发者和自动化工具在修改代码前建立同一套理解；安装命令、实现细节和发布步骤分别放在对应专题文档中。

## 项目目的

Business Processing Service 让产品调用方通过一个稳定的 HTTP Interface 执行版本化的业务处理。调用方只需选择明确的 Business Process 版本并提交业务输入，不需要知道流程内部使用本地逻辑、远程 Business Capability，还是受限 Agent。

项目要解决的核心问题是：让实现方式可以演进，同时让产品契约保持明确。服务端集中拥有 Process Definition、输入输出 Schema、获准依赖和运行策略，避免这些知识散落到每个调用方。

## 与 Memebuy 的职责边界

Memebuy 定义面向用户的业务，维护产品目录和素材，决定谁能提交、交付物应满足什么要求、何时需要用户确认，以及如何计费、审核与交付。委托执行时，Memebuy 提供已经解析的业务资料、获准读取的素材引用和本次要求。

Pipipi 提供 Agent 运行环境（harness）和场景 skill。Process Registration 约定能接收的输入和能返回的结果，场景 skill 决定怎样构思和处理这些材料，运行环境负责模型、工具、预算和执行状态。产品增加可由现有能力处理的资料时，由调用方随任务提供。改进创作方法由 Pipipi 维护。输入、产物或错误语义发生跨仓变化时，两侧共同演进协议，已受理的运行按原身份和协议恢复。这是新增与改造 Memebuy 接入时遵循的架构约定，已发布 Process 的具体行为见[业务 API](docs/api.md)。

## 产品场景

仓库服务多个产品场景。Memene 当前拥有三个新闻图片 Business Process；Memebuy 拥有图片转模板 `template-from-image/v1` 的产品合同，当前通过模板素材箱提取 Worker 对接，候选经人工确认后保存为投稿人的草稿；部署与真实页面验收另行完成；跨产品原样复用或契约本身与产品无关的 Process 归入 `common`。场景归属组织代码阅读与文档，不改变 Process identity、版本或统一 HTTP Interface。

新增 Process 时先确认调用产品。产品专属契约进入 `docs/processes/<product>/`；多个产品共享同一准确契约时进入 `docs/processes/common/`。当前归属以 [`docs/processes/README.md`](docs/processes/README.md) 为入口。

## 产品契约

模板图的原始附件始终是视觉依据。`template-from-image/v3` 输出 v4 正交轴（纯色衬底 `backdrop` 记录 `paperColor`、无框满版海报 `load_bearing + container.kind=none` 不编造外框、自带外框 `container.kind=own`）与单主体 1 对 N 重复字段 `subject.occurrences`，默认主体、文字与配色保留原图，输入槽和 `followsSubject` 表达后续替换，并拦截执行字段中的审阅草稿词与「未知」疏密。`template-master/v2` 按显式修图意图（仅透明底 / 去水印 / 实拍提取平面印花）单次调用 `gpt-image-2.6-sunburst`（`quality=medium`），只做确定性 PNG 与透明/可见像素校验后交付人工核对，不做 LLM 二次校验或多轮重试；`template-master/v1` 保留兼容滚发，重绘时对照原图校验印花设计保真。单一背景上可分离的内容带可附加像素轮廓测量；测量只辅助同次观察，不能代替视觉判断或成为公开模板字段。

模板任务由 Memebuy 决定何时需要人工确认与是否直出原图；Pipipi 只执行单次解析（`template-from-image/v3`）或显式母版修图（`template-master/v2`，保留 `v1` 兼容），不保存候选、审核者或批准状态。旧「方案 → 生图 → 编译」三阶段链路已于 2026-11-17 下线，`template-image-plan`、`template-image-render` 与 `template-from-source` 不再注册，在途候选直接放弃。

调用方必须知道：

- Business Process 的标识和准确版本；
- 该版本的输入、输出和公开错误；
- 同步请求可能超时，容量已满时应按 `Retry-After` 重试；
- 使用异步 Interface 时必须提供 caller-scoped `Idempotency-Key`，并用返回的 `runId` 查询公共状态。

服务端负责决定：

- Process Definition 及其执行顺序；
- Schema、Business Capability、Agent、Skill 和 Tool；
- 超时、并发、记录和错误净化策略；
- 哪些 Process Registration 进入生产 Process Registry。

步骤、脚本、模型、Skill、Tool、依赖服务地址和运行配置由 Pipipi 服务端确定。产品素材地址属于业务输入，由具体 Process 的 Schema 声明，按该字段约定的来源和访问方式处理。

开发者可以在 authoring 阶段向 Codex 提供自然语言流程描述，或提供 Skill 的本地路径、Git 仓库和网页地址。Codex 必须先把它们收敛为经过审查、固定版本且由服务端拥有的代码或本地资源，再通过明确的 Process Registration 发布；这些 authoring 输入不会成为产品契约。具体流程见 [`docs/authoring-business-processes.md`](docs/authoring-business-processes.md) 和 [`docs/integrating-runtime-skills.md`](docs/integrating-runtime-skills.md)。

## 当前能力

Memebuy 的 `new-year-gif/v1` 由内部图片服务调用一次受控图片编辑，从生成底图的十一格掌心朝上的抬手姿势中取出手臂和不动的身体，左右错开半拍，合成跨年慢拍 GIF。只接收 `sourceImageUrl`，不接受坐标、文字、速度或模型。生图派发后禁止自动重试。

Memebuy 的 `loading-gif/v1` 由内部图片服务请看图模型挑出该加圈的元素，再对单张照片做分割和局部虚化，绘制循环动图。模型（qwen3.7-flash 挑元素、YOLO11s-seg 取轮廓）、选区、动画节奏由 Pipipi 固定，调用方接收单个 GIF 成品。该流程不使用生成式图片模型。

生产 catalog 当前登记三十个精确版本，其中 `composed-task/v1` 与 `maker-app-studio-turn/v1` 默认关闭：

| 场景 | Business Process | 输入 | 输出 | 实现选择 |
| --- | --- | --- | --- | --- |
| `memebuy` | `template-from-image/v1` | `{ imageUrl, note? }` | `{ template }` | 受控下载与真实视觉附件；无 Tool Agent 编译并验证 Gallery v2 草稿，不生图、不入库 |
| `memebuy` | `template-master/v2` | `{ imageUrl, operation, transparent, watermarkNote?, template? }` | `{ preparedImage, master }` | 显式单次修图（`transparent_only` / `remove_watermark` / `extract_from_photo`）；调用 `gpt-image-2.6-sunburst`（`quality=medium`）与原生 `background`，仅执行确定性 PNG/尺寸/透明像素校验，无 LLM 二次校验、不重试 |
| `memebuy` | `template-master/v1` | 原图、预算，以及 `sourceRunId`（直读同 caller 上游产物）或兼容直传 v4 草稿、原图状况与可选 `sourceTexts`（二选一） | 母版 PNG 与校验报告 | 受理阶段按 caller 校验并快照上游产物；干净且未触发权威逐字文字冲突的平面稿直接用原图，轻档零模型调用，抠底失败可保留背景。中档修复、重档重绘后执行模型校验；预算耗尽时可返回文字差异类别 |
| `memebuy` | `maker-app-studio-turn/v1` | 回合元数据、创作请求、历史与可选风格参考图 | 答复、QA 与执行证据；有已通过编译的变更时附补丁与哈希 | 按需生成透明素材并推送入库，在回合内存中编辑，从最后一次成功编译的快照交付差异。工具共享调用与费用预算，编译与生图分别限额。Agent 硬熔断、自停或最终答复未通过校验时可交付该快照 |
| `memebuy` | `photo-animation/v1` | `{ sourceImageUrl, motion }` | `{ image }` | 单次生成九宫格连续动作，服务端切帧合成 512×512 循环 GIF 并存储；无 Agent |
| `memebuy` | `product-remix/v1` | 原印花 URL、可选 0–9 张参考图 URL、编辑意图、可选尺寸与预算上限 | `{ image, modelName, resolvedTier }` | 单层视觉基准；无 Tool Agent 加载固定 Runtime Skill 自动分档（`light` / `medium` / `heavy`）、执行多图编辑与 VLM 质检闭环，硬超时 660 秒，严禁回显输入图 URL |
| `common` | `minimal-zine-poster/v1` | `{ brief: string, text?: string }` | `{ prompt, recipe, interpretation, image }` | 无 Tool Agent 编译固定 Runtime Skill；Poster Rendering Capability 复用内部图片服务生成并持久化图片 |
| `common` | `crt-interface-image/v1` | `{ sourceImageUrl, palette, aspectRatio }` | `{ aspectRatio, image }` | 无 Tool Agent 编译固定 Runtime Skill；CRT Rendering Capability 用公网 HTTPS 参考图执行 FAL GPT Image 2 编辑、后处理并持久化 PNG |
| `memene` | `news-image-narrative-monument/v1` | `{ title, summary }` | `{ style, image }` | 固定人物叙事碑式封面 Runtime Skill |
| `memene` | `news-image-pale-watercolor/v1` | `{ title, summary }` | `{ style, image }` | 固定淡彩绘本 Runtime Skill |
| `memene` | `news-image-raw-humanism/v1` | `{ title, summary }` | `{ style, image }` | 固定原质人文主义 Runtime Skill |
| `common` | `composed-task/v1` | `{ goal, material?, constraints? }` | `{ summary, steps, result }` | 默认关闭；Planner Agent 只获得 allow-list 中其他 Process 的 Step Tool，在服务端预算内组合它们 |
| `common` | `dopamine-photo-poster/v1` | `{ sourceImageUrl, text? }` | `{ style, image }` | 多巴胺摄影插画海报；固定无 Tool Skill，单次编辑与存储 |
| `common` | `mono-color-photo-poster/v1` | `{ sourceImageUrl, text? }` | `{ style, image }` | 双色油墨图文海报；固定无 Tool Skill，单次编辑与存储 |
| `common` | `mono-color-photo-poster/v2` | 原图、两墨色值与完整设计参数 | `{ style, image }` | 调用方冻结商品搭配；Registration 绑定 Flare 编辑模型，图片服务映射渠道名称 |
| `common` | `travel-abstraction-photo-poster/v1` | `{ sourceImageUrl, phrase, archiveNumber?, capturedOn? }` | `{ style, image }` | 摄影抽象记忆海报；固定无 Tool Skill，单次编辑与存储 |
| `common` | `crayon-photo-poster/v1` | `{ sourceImageUrl, text? }` | `{ style, image }` | 彩色蜡笔抽象海报；固定无 Tool Skill，单次编辑与存储 |
| `common` | `monochrome-photo-poster/v1` | `{ sourceImageUrl, text? }` | `{ style, image }` | 黑白蜡笔摄影海报；固定无 Tool Skill，单次编辑与存储 |
| `common` | `woodcut-photo-poster/v1` | `{ sourceImageUrl, text? }` | `{ style, image }` | 限色木刻摄影海报；固定无 Tool Skill，单次编辑与存储 |
| `common` | `photo-doodle-collage/v1` | `{ sourceImageUrl, text? }` | `{ style, image }` | 摄影剪贴与互动黑线小人；固定无 Tool Skill，单次编辑与存储 |
| `common` | `photo-fashion-manga/v1` | `{ sourceImageUrl, text?, kicker?, caption? }` | `{ style, image }` | 日式时装漫画；固定红蓝配色，服务端逐项解析文案，单次编辑与存储 |
| `common` | `manga-panels/v1` | `{ sourceImageUrl, preset?, background? }` | `{ style, image }` | 漫画分镜；细节三格与粗笔拼页，无文字和对话框，单次编辑与存储 |
| `common` | `memory-checklist-photo-poster/v1` | `{ sourceImageUrl, background? }` | `{ style, image }` | 上下分屏记忆清单；上半保留原片，下半 3×3 蜡笔记忆点，单次编辑与存储 |
| `common` | `risograph-album/v1` | `{ sourceImageUrl, background? }` | `{ style, image }` | 1:1 复古唱片封面；固定 i'm ok 与 HAPPY EVERYDAY，单次编辑与存储 |
| `common` | `character-emoji/v2` | `{ cast, idea, captionSetting? }` 或 `{ mode: "comic", cast, idea }` | `{ image, mode, caption?, plan }` | 每格唯一 scene；角色与准确文字独立绑定；专用 DeepSeek 4.1 Flash Pi Agent、按模式加载的固定 Skill 与 DeepSeek 联网搜梗 Tool，Memene GPT Image 2.5 Flare（报错后尝试一次 Magikaru，取消或总截止除外） 多参考图编辑 |
| `common` | `character-emoji/v3` | `{ cast, idea, captionSetting? }` 或漫画输入 | `{ image, mode, caption?, plan }` | 角色 + appearance 身份；同角色双版本；新版场景参考图；其余执行治理复用 v2 |
| `common` | `character-emoji/v4` | 单图或漫画模式、阵容、创意和画面选项 | `{ image, mode, caption?, plan }` | 调用方传入角色、形象、人设、名称和参考图，Pipipi 按本次阵容构思和渲染，已派发但结果未知时保留原运行身份 |

照片海报正式输出默认是完整 1200×1600 风格化成品，原图仅作参考输入；旅行抽象只叠加档案字样，不拼接原图。记忆清单是例外：上半保留参考照片，下半为同一张照片的 3×3 涂鸦。唱片封面是 1200×1200，文字由服务端固定。

时装漫画沿用原始手刻粗字与略不齐的字形、字距和基线，印色完整、不透明；人物下缘可局部遮挡首行文字且保持可读。取景跟随原照片与版面，不固定裁腿、小字坐标或做旧纹理。

Mono Color v2 由产品侧展开预设，Pipipi 按输入色值和版式编译绘图规则；v1 支持五个按配色与版式命名的可编辑预设，旧标识在输入处兼容转换，供 Memebuy 的五个固定预设 C 类模板复用，保留旧调用行为；服务端在 Agent 编译前解析标题用色、分行、穿插与印刷约束，并在最终图片指令中重申，默认近白纸底与细网点。油墨分工跟随最终版式与配色，用户原文优先于分行，参考主体动作不变。用户原图、文字和补充说明不进入文本 Agent。参数契约见 [API 文档](docs/api.md#mono-color-可编辑预设)。

全部生产 Runtime Skill 的可编辑正本位于团队私仓，Pipipi 按[版本管理规则](docs/runtime-skill-versioning.md)选择标签并随镜像保留快照。生产 Composition Root 通过 Installed Skill Catalog 校验默认启用的 Runtime Skill 的准确名称、版本和 SHA-256。Process 只绑定通过校验的准确版本；Catalog 不发现、下载或更新 Skill。

默认 HTTP Interface 提供健康检查和同步 `POST /execute`。异步提交、owner 查询、PostgreSQL Store、BullMQ Worker、Webhook、恢复和保留已经实现，但入口默认关闭。精确行为见 [异步设计](docs/async-process-runs-design.md)。

production Agent catalog 当前为空：原 `design-assistant/v1` 已下线，待重新开发后再登记；此时开启 `AGENT_CONVERSATIONS_ENABLED=true` 会在启动时失败。Agent Conversations Module 保留可靠多轮文本、owner-scoped 图片资源、受控 Business Process Tool、PostgreSQL 权威状态和可恢复的 BullMQ 执行。Agent Registration 固定指令、Runtime Skill 摘要、Conversation-scoped Context/Memory、请求级 Pi Session、准确 Tool allow-list、模型、Tool 预算和输出；catalog 统一固定 30 天保留，并把行为配置的确定性 `configRevision` 写入 Conversation。调用方用准确 Agent id/version 和 `Idempotency-Key` 创建首轮，用最后接受的 `afterTurnId` 追加，并按 owner 分页查询或删除。PostgreSQL Store 在一个事务内写入 Turn、单调 sequence、幂等 fingerprint 与最小调度 Outbox；行锁和数据库约束保证单活动 Turn，API 重启后仍可查询和重放。Dispatcher 对 Outbox 做 claim、ack 和失败 release；Worker 只凭最小 Turn identity 从 Store 认领准确 revision，并用 lease、attempt、revision 和 fencing 提交终态；Reconciler 可恢复租期过期或 Redis 中缺失的 Job。图片块只接受稳定 `resourceId`；priced Tool 进入结果不确定窗口后，Turn 以 `DEPENDENCY_FAILURE_AFTER_COMMIT` 失败且不自动重试。删除或过期会立即 fencing，并给出不超过 24 小时的物理清理期限；Cleaner 用短事务、`SKIP LOCKED` 和持久游标级联清理。production Composition Root 已装配 API、Dispatcher、Worker、Resource Resolver、revision drift readiness 和 Cleaner；`AGENT_CONVERSATIONS_ENABLED=false` 是默认发布门禁，所以默认服务仍返回 404。

调用方本地开发可以使用 `npm run dev:agent` 启动只绑定回环地址的单进程文本契约服务。它复用正式 HTTP Interface 与内存 Store、Queue、Worker，以确定性 Scripted Agent 完成 Turn；不访问模型、资源服务或外部基础设施，退出即清空，因此不代表生产持久化和恢复形状。

海报、CRT、Memene 新闻图片和角色表情包 Process 会调用模型并持久化图片。产品只接收图片引用；真实验收、证据与费用必须显式启用。CRT 和新闻图片上游来源的许可证仍是发布门禁。角色表情包使用 CC BY-NC-SA 4.0 来源素材，只能用于非商业验证；商用发布前须确认授权并保留署名与相同方式共享要求。

角色表情包 Flare 参考图复用服务端 OSS 配置读取原始字节，不压缩或转码；未配置 OSS 的独立运行保留公网取图。请求参数对齐已核验的 Memebuy 调用，省略质量与输出格式参数，不继承 CRT 设置；成图仍按现有 PNG 与图片引用合同交付。

## 运行与信任模型

默认发布是受控、同步的 Node.js HTTP 服务；异步入口和 Agent Conversations 默认关闭。Pipipi 通过唯一 CallerIdentityResolver 校验自管 API Key，以稳定 callerId 隔离归属；一个 caller 可持有多把可轮换 Key，服务端只保存哈希和无秘密的展示前缀。OpenResty Basic Auth 保护的运维控制台可发放、盘点、吊销 Key，查看操作审计与认证态势。发放响应只显示一次明文，管理和业务认证共用同一 Store。同步入口默认 open 不认人，可经 audit 过渡到 required；网关注入兼容默认开启，可配置关闭。部署平台负责 TLS、私有入口、实例上限和 Secret 注入。生产形状、门禁与回滚由 [同步 Runbook](docs/mvp-release-runbook.md)、[异步 Runbook](docs/async-process-runs-runbook.md) 和 [Agent Conversations Runbook](docs/agent-conversations-runbook.md) 拥有。

显式启用异步入口后，PostgreSQL 保存权威 Process Run，Redis/BullMQ 只负责调度。API、Dispatcher、Process Worker、Webhook Worker 和 Retention Cleaner 是独立角色。Queue 只承诺至少一次投递；Business Capability 使用稳定 `runId` 控制重复副作用。网关删除调用方伪造的身份头，并注入稳定 caller subject；查询、幂等和 Webhook 按 owner 隔离。

本地调试正文按同步请求隔离，由对应 Adapter 选择可展示字段，请求完成或客户端断开时清除。Run Observation 归档继续保存脱敏轨迹。

当前 Runtime Skill 绑定随服务端构建的精确 Process Registration 进入目录。版本启用后即可查阅，历史会话的实际加载情况以该次运行的观测为准。

运维控制台以概览、运行记录和异常排查组织已归档终态，支持按准确 Process 版本和同一时间窗口下钻。它不把执行次数解释为用户人数，不把 API 进程并发解释为全局 Worker 状态，也不通过错误码推断供应商根因或自动重试付费操作。

Run Observation Module 同时服务同步 API 和异步 Worker。Run Record 与活动日志只用于观测，不决定业务状态、重试或投递；写入失败不能改变 Process Result。模型执行使用共享诊断分类，活动保留固定阶段、净化原因码和校验路径，控制台据此解释原因；未知异常、取消和整体超时分别收口，缺少诊断的旧记录不推断根因。模板编译成员的具体规则由子活动归档，父运行详情按成员运行 ID 查询。异步调用方始终通过 owner-scoped Process Run Store 查询权威状态。运维控制台从同一数据库只读任务状态和时间；归档按 runId、Attempt、事件序号合并重复展示，活动身份在所属 Attempt 内有效。 公开失败说明与运维建议分开投影；公开文案保留明确的副作用约束，运维排查留在控制台。依赖失败的活动诊断不能覆盖副作用标题，不能改变业务副作用或重试合同。默认诊断不覆盖已知业务总类；最终失败证据只取本轮最后结束的失败活动或有效终态诊断，成功摘要不输出失败诊断。

Agent 只获得 Registration 固定绑定的 Runtime Skill 与窄 Tool。海报、CRT 和新闻图片 Agent 没有 Tool，只编译待校验计划；`character-emoji/v2` 的 Pi Agent 默认无 Tool，仅服务端识别到明确检索或近期事实要求时开放 `search_memes` Tool，由其内部调用固定 DeepSeek Responses 原生 `web_search`，首轮接收服务端挑选的本地短卡，允许无需搜索直接提交经校验的改编或原创方案；开放工具后按需搜索，搜索失败直接原创；`composed-task` 的 Planner Agent 只获得 allow-list 中其他 Process 的 Step Tool，每个 Step 仍经 Member Registration 自己的校验、幂等键和错误净化。Agent 不获得 Shell、文件读写、代码编辑或任意远程工具。Runtime Skill 随应用发布，调用方不能选择、增加或排序。

图片 Process 的模型、FAL、OSS、证据和保留策略由服务端 Adapter 与部署环境拥有。产品只提交业务字段并接收图片引用。真实模型、存储和付费验收必须显式运行，凭证与敏感内容不进入日志、正式输出或证据。

Studio 允许 Agent 在单个应用的内存工作区读取、写入和删除获准的源码文件。每轮最多 32 个文件、单文件 128 KiB、合计 512 KiB。宿主文件系统、Shell 和依赖安装均在工具权限之外。素材工具通过固定模型网关生图，并向该回合鉴权回调推送字节。入库暂不可用只影响当前素材。回调鉴权失败或回合已终止时，停止整轮交付。

## 当前不做

项目当前不提供：

- 动态 Process Definition、运行时注册、自动发现、默认版本或版本回退；
- 调用方定义的工作流、已开放的生产 Queue、调用方自定义 Agent、跨 Conversation 长期记忆、SSE、Canvas Document 或调用方控制的重试；服务端只提供 `composed-task/v1` 对 allow-list Process 的受控组合，组合深度为一层；Agent Conversations 的多轮 Context 只来自同一 Conversation 的成功公共历史；
- 应用内用户系统、RBAC、多租户、CORS 或公网匿名调用；
- 运维控制台的应用内鉴权、按 caller 隔离的记录视图、聊天历史或通用幂等；
- 允许 Agent 使用 Coding Tools 的通用 Skill 执行环境；
- `minimal-zine-poster/v1` 的参考图片输入，以及任一图片流程的自动视觉检查、跨 Run 变化记忆或自动重绘。

`minimal-zine-poster/v1` 与 `crt-interface-image/v1` 会产生模型费用和图片持久化副作用。海报 Registration 不重试 Agent；CRT Registration 可以在任何图片调用前重试一次无副作用的 Agent 编译。两个 Registration 都只调用一次图片 Capability，并把稳定 `runId` 作为下游幂等键；部署方仍须限制调用权限、并发、超时和费用。CRT 流程还处理用户上传资产，必须在产品图片服务中明确所有权、保留、删除和敏感内容策略。新增发布、扣费、发送等副作用前，必须先明确幂等、审计和补偿策略。

异步执行能力已经实现但默认关闭。开放任何外部异步流量前，部署方必须完成身份、容量、恢复、安全、观测和 staged rollout 门禁。

## Module 模型

项目把复杂行为放在少量稳定 Interface 后面：

| Module | 外部 Interface | 隐藏的 Implementation |
| --- | --- | --- |
| Startup Construction | `constructProcessingService(environment)` | 配置翻译、校验、Adapter 选择和完整生产组装 |
| Async Role Construction | `constructProcessDispatcherService`、`constructProcessWorkerService`、`constructRetentionCleanerService` | 角色专属配置、依赖和生命周期组装 |
| Processing Application | `listen`、`close` | Node HTTP 生命周期 |
| Process Executor | `execute(request)` | 查找、超时、取消、错误转换和 Run Record |
| Process Registration | `identity`、`retryPolicy`、`accept(input)`、`run(acceptedInput, context)` | Schema、JSON-safe accepted input、Process Definition、依赖、服务端重试策略和输出验证 |
| Process Attempt Runner | `run({ runId, registration, acceptedInput, attemptNumber? })` | 预分配 runId、超时、取消、公开错误净化和活动时间线 |
| Process Tool Runtime | `createProcessToolRuntime({ specs, registry, attemptRunner, owner })` | 受限 Agent 共用的准确 Process allow-list、Tool Schema 推导、稳定子 Run identity、Attempt 执行和净化结果；调用方 Module 自己拥有预算与账本 |
| Agent Conversations | `open`、`continue`、`find`、`remove` | 准确 Agent Registration、多轮 Turn、caller ownership、操作级幂等、单活跃 Turn、游标分页、删除和公共状态投影 |
| Agent Conversation Store | `accept`、`acceptTurn`、`findOwnedPage`、`deleteOwned`、`claim`、`completeClaim`、`releaseClaim`、`findRecoverable` | 提供内存与 PostgreSQL Adapter；PostgreSQL 原子保存权威 Turn、幂等、Outbox、Attempt、lease、revision、删除/过期墓碑和 fencing |
| Agent Conversation Cleaner | `runSweep()`、`cleanupBatch()` | 以持久审计、短事务、`SKIP LOCKED` 和 opaque cursor 分批冻结过期 Conversation，并级联清理到期墓碑 |
| Agent Turn Outbox | `claim`、`markPublished`、`release` | 带租期的 PostgreSQL 最小 Turn Job，支持 Dispatcher 重启后重新 claim |
| Agent Turn Dispatcher | `dispatchOnce()`、`ready()` | Outbox claim、BullMQ publish、ack/失败 release，以及数据库与 Redis readiness |
| Agent Turn Reconciler | `reconcileOnce()` | 从 PostgreSQL 权威 queued/过期 running Turn 恢复 Redis 中缺失、终态或损坏的最小 Job |
| Agent Turn Queue / Worker | `enqueue`、`inspectJobs`、`process` | BullMQ 至少一次调度；Worker 按准确 Agent revision 执行并以 claim token fencing 提交，Queue 不保存业务输入或运行配置 |
| Agent Registration | `identity`、`revision`、`limits`、`accept`、`run` | 文本/图片引用 Schema、不可变 accepted input、图片与 Context 上限、Interactive Agent、准确 Process Tool allow-list、输出校验和稳定错误 |
| Agent Tool Ledger | `bind(request)`、`records(turnId)`、`findRecords(turnId)` | 提供内存与 PostgreSQL Adapter；持久 invocation、准确 Process、稳定子 Run、输入 fingerprint、execution fencing、跨 Worker 预算、净化结果和 priced after-commit 语义 |
| Agent Resource Resolver | `inspectInput`、`inspectOutput`、`acquire`、`project` | owner-scoped 稳定图片元数据、模型内容、获准输出证明和读取时短期 URL；不提供上传或任意抓取 |
| Process Run Activity Logging | `runActivity(name, operation)`、`ProcessRunLogSink` | 声明检查、Attempt 关联、顺序、耗时、结果净化，以及 Pino 与内存 Adapter |
| Async Process Runs | `submit(request, context)`、`find(runId, context)` | 输入接受、owner、幂等摘要和公共状态投影 |
| Console Process Run Client | `execute(request, options)`、`pending()`、`dismiss()` | 浏览器 transport、稳定幂等操作、请求摘要、本地恢复状态、轮询、运行时响应校验、同源结果地址与结构化页面结果 |
| Async Operations | `snapshot()`、staged release readiness | PostgreSQL 与 BullMQ 指标、容量/恢复发布门禁和无内容结构化日志 |
| Process Run Store | 接受 Run、owner 查询、claim、终态转换 | accepted input、attempt、revision 和 fencing；提供内存与 PostgreSQL Adapter |
| Process Work Queue | `enqueue({ schemaVersion, runId })`、`close()` | 去重、容量和调度；提供确定性内存与 BullMQ Adapter |
| Outbox Dispatcher | `dispatchOnce()` | PostgreSQL claim、BullMQ publish、ack 与失败 release |
| Process Run Reconciler | `reconcileOnce()` | 长期 queued 与过期 running Run 扫描、最小 Job 重投 |
| Process Recovery | `recover({ mode, dryRun, cursor })` | Queue 缺失检查、Outbox 对账、租约分类、修复审计和批次指标 |
| Process Worker | `process(job)` | exact Registration 查找、Attempt 执行和受控状态转换 |
| Runtime Role Application | `listen`、`close` | Dispatcher/Worker liveness、readiness 和 HTTP 生命周期 |
| Webhook Delivery | `claim`、`reschedule`、`complete`、`replay` | 加密 Endpoint、固定公网目标、Standard Webhooks 签名、Attempt 审计和重放 |
| Retention Cleaner | `runSweep({ asOf, cursor, signal })` | 分层期限、短事务批次、引用保护、审计和游标续跑 |
| Business Capability | 窄业务方法 | 远程协议、认证、超时和供应商细节 |

Startup Construction 是生产组装 Seam；Process Executor 是同步传输与 Process Runtime 之间的主 Seam；Async Process Runs 是异步 HTTP 与权威 Store 之间的主 Seam；Console Process Run Client 是浏览器页面与异步 HTTP Interface 之间的主 Seam；Process Registration 是编写一个 Business Process 版本的 Seam；Process Attempt Runner 让同步入口和异步 Worker 复用同一执行治理。Adapter 只有在 Seam 上存在真实替换需求时才引入。

详细 invariant、错误归属和测试面见 [`docs/process-runtime-design.md`](docs/process-runtime-design.md)。

## 共同语言

- **Business Process**：产品调用方可执行的版本化业务用例。避免使用：Workflow、pipeline。
- **Process Definition**：由代码拥有的某个 Business Process 版本的业务行为与契约。避免使用：Workflow definition、process configuration。
- **Process Registration**：经过校验、可执行的单个 Business Process 版本。它把 Process Definition、获准依赖和服务端策略绑定在一起。避免使用：registry entry、raw Process Definition。
- **Process Registry**：不可变的 Process Registration catalog，以 Business Process 标识和版本寻址。它只做精确查找，不选择默认或回退版本。避免使用：process map、process list。
- **Process Runner**：治理一次已解析 Process Registration 执行的 Runtime。它统一处理运行规则，但不知道具体流程的策略或依赖形状。避免使用：workflow engine、Process Registry。
- **Execution Context**：Process Runner 在输入被接受后提供的请求级元数据。它只包含 `runId`、`AbortSignal` 等运行信息；获准依赖和稳定策略属于 Process Registration。避免使用：global capability bag、dependency bag。
- **Business Capability**：Process Definition 获准调用的窄业务能力。远程协议或供应商 SDK 留在 Adapter 的 Implementation 内。
- **Process Run**：一个 Business Process 的执行实例，以独立 `runId` 标识。同步入口在请求内返回终态；异步入口在持久化接受后允许跨请求查询。
- **Process Attempt**：异步 Worker 对同一个 Process Run 的一次执行尝试。重试产生新 Attempt，但不产生新 Process Run。
- **Queue Job**：唤醒异步 Worker 的内部调度消息。它不是产品任务、Process Run 或权威状态，不进入公开 Interface。
- **Process Event**：Process Run 状态变化后产生的不可变事实，可投影为 Webhook payload。
- **Webhook Delivery**：一个 Process Event 向一个已注册 Webhook Endpoint 的投递记录。重复 Delivery 是正常的至少一次语义。
- **Run Record**：一次 Process Run 的派生观测元数据。它不参与状态转换或恢复，不是聊天记录，也不应默认保存业务内容或 Agent 内部过程。
- **Process Run Activity Log**：一次 Process Attempt 的 best-effort 结构化观测时间线。活动名由 Process Registration 固定声明；它不是 Process Event、权威状态、业务审计或隐藏推理。
- **Agent Registration**：一个准确 Agent id/version 的服务端行为定义，固定指令、Runtime Skill、Context/Memory、模型、Tool、预算、输出与保留。它不等于 Process Registration，也不能由产品请求创建。
- **Agent Conversation**：属于一个 caller、创建时固定到准确 Agent Registration revision 的多轮交互聚合；它与 Business Process 并列，不覆盖 Process 内部请求级 Agent。
- **Agent Turn**：Agent Conversation 中一次按 sequence 接受的用户增量输入及其单一公共终态。Queue Job 只唤醒执行，不是 Agent Turn 的事实来源。
- **Conversation Memory**：同一 Conversation 的成功公共历史与可重建 Working Summary。它不是跨 Conversation 用户画像，也不包含 Prompt、隐藏推理或 provider 原始消息。
- **Agent configRevision**：由 Registration 全部行为配置确定性计算的 SHA-256 identity。新 Conversation 使用当前 revision；既有 Conversation 继续使用显式保留的旧 revision，直到删除或过期。

设计讨论统一使用 **Module**、**Interface**、**Implementation**、**Seam** 和 **Adapter**。Interface 包含调用方必须知道的全部约束，不只包含 TypeScript 类型。

## 事实来源

| 问题 | 主要来源 |
| --- | --- |
| 项目为何存在、范围和术语 | 本文 |
| 项目是什么、如何完成最短体验 | [`README.md`](README.md) |
| 业务认证、执行模式、费用、重试、Webhook 与行为边界 | [`docs/api.md`](docs/api.md) |
| 精确 OpenAPI 3.1 路由与字段 Schema | `GET /openapi.json` 与 `GET /openapi/processes/{process}/{version}.json`（由 `src/api/openapi.ts` 启动时从 `ProcessRegistry` 派生） |
| Agent 可直接读取的生产调用入口 | [`llms.txt`](llms.txt)，并由 `/llms.txt` 公开提供 |
| 精确运行行为和公开错误 | `src/` 与 `test/` |
| Module、Interface、invariant 和测试面 | [`docs/process-runtime-design.md`](docs/process-runtime-design.md) |
| 异步提交、查询、Queue 与 Webhook 设计 | [`docs/async-process-runs-design.md`](docs/async-process-runs-design.md) |
| 异步本地开发与验证 | [`docs/async-process-runs-development.md`](docs/async-process-runs-development.md) |
| 异步部署、观测、故障演练与回滚 | [`docs/async-process-runs-runbook.md`](docs/async-process-runs-runbook.md) |
| 本地开发与改动流程 | [`docs/development.md`](docs/development.md) |
| 从自然语言封装 Business Process | [`docs/authoring-business-processes.md`](docs/authoring-business-processes.md) |
| 查看各 production Business Process | [`docs/processes/README.md`](docs/processes/README.md) |
| 从本地或远程来源集成 Skill | [`docs/integrating-runtime-skills.md`](docs/integrating-runtime-skills.md) |
| 同步 MVP 部署、验收和回滚 | [`docs/mvp-release-runbook.md`](docs/mvp-release-runbook.md) |
| 异步角色部署、验收和回滚 | [`docs/async-process-runs-runbook.md`](docs/async-process-runs-runbook.md) |
| Agent catalog、revision、容量、资源与回滚 | [`docs/agent-conversations-runbook.md`](docs/agent-conversations-runbook.md) |
| 配置键与示例值 | [`.env.example`](.env.example) 与配置解析测试 |

若文档与代码行为冲突，先按测试确认当前事实，再在同一改动中更新受影响的文档。项目目的、范围或共同语言发生变化时，必须同时更新本文。

图片转模板的 `promptTemplate` 是用户可编辑的草稿业务内容，可以随正式结果返回；内部编译指令、复核证据和模型配置仍不返回。

图片转模板按原 Skill 保留逐区文字分类、布局、位置和路由依据，原始观察与选定稳定规则分开保存；共同语义模型生成正式草稿，由独立复核核对。保留完整来源业务规则，槽位取舍直接复用来源原文并复核未入选候选，重复事实由服务端引用投影，内部执行“生成分析与草稿 → 独立看图复核并返回必要补丁 → 程序投影与完整校验”。正常两次模型调用；首轮 JSON 或候选结构不可读可重新编译一次，v2 最终校验发现可修正问题时，可对上次已修订计划追加一次独立看图修正，并重新执行完整校验；独立复核不重写完整候选，也不默认追加模型复核，部分分析采用紧凑行，特征权限及复核报告采用具名对象；九轴权限只要求身份替换槽位提供，其他槽位为 null。证据按来源要求非空且具体，不额外设置四字符下限。修正上下文直接读取引用计划，程序展开后执行完整校验。公开 Gallery v2 草稿合同保持不变；执行失败区分编译、独立复核和本地校验阶段，仅返回安全归类提示。实现与边界见 [图片转模板](docs/processes/memebuy/template-from-image/README.md)。

CRT 与照片海报将背景模式作为可选业务参数；省略时保持原行为，透明成品需通过透明与可见像素校验。公开合同见 [图片背景参数](docs/api.md#图片背景参数)。

角色表情包由同一个 DeepSeek 4.1 Flash Pi Agent 调用 DeepSeek 搜梗，从最多两个候选中按行为关系选材，以 low 推理预算构思、自检并提交，不启动独立复核会话。搜索资料由服务端生成同次 ID，可用原生摘要直接绑定，缺失时标为未核验灵感；搜索调用失败直接原创，用户取消与整体截止仍停止。初稿及修正均校验同次材料身份。Agent 创作的构图、笑点细节和连续性保留，程序按角色 ID 绑定参考图、生成编号并保留 Agent 的自由布局，接受角色错序；JSON格式错误、可定位的画面字段结构错误与台词错误共用一次原会话修正机会；可读取候选冻结未报错字段，JSON重交则重新检查完整合同。来源错误或角色不匹配仍停止。搜索采用独立上限和有界资料，兜底原因与调用耗时通过不含正文的请求级观测记录。台词与标识保持准确，场景辅助文字交由 Agent 与绘图模型适量处理，明确无字要求优先；单图白底贴纸为默认风格。内部候选与来源不持久化、不进入公开输出，结构及引用通过不代表事实或画面语义正确。 构思及修正采用上游默认输出额度，不发送输出 token 上限，仍保留120秒共享截止时间。

角色表情包主用 Flare 按 Memebuy 方式将参考图读入内存、按顺序通过 multipart 文件表单上传，不落临时文件；备用 Magikaru 保持公网 URL 直传。角色表情包按所选角色注入已维护的创作背景；v2 漫画由 Agent 决定自由布局和各格大小，程序仅补编号。每格仍只有一份 scene；page 与 frame 只描述画格几何，关键行动或可辨认痕迹在 scene 呈现，同次自检核对肢体占用与道具支撑；配字优先级及创作规则见[角色表情包专题](docs/processes/common/character-emoji/README.md)。

豆包支持 Q 版（`Doubao:Chibi`），调用示例见[角色表情包 API](docs/api.md#角色表情包)。

## 模板视觉归属 v3

`template-from-image/v2` 输出 `runtimeSemantics.version=3`；`inputSchema.version` 仍为 2。目标外观写入 `targetInstances[].appearance`，姿势与位置写入 `pose`，全局视觉合同只保留非目标事实。旧 v1 接口继续输出运行语义 v2，恢复既有运行不切换版本。两端发布与验收见 [模板归属升级](docs/processes/memebuy/template-from-image/visual-ownership-v3.md)。

## 模型网关配置

文本模型网关由 Composition Root 统一解析：优先使用完整的 `MODEL_GATEWAY_BASE_URL` / `MODEL_GATEWAY_API_KEY`，两者都未配置才依次兼容 TEXT_MODEL、CHARACTER_EMOJI、OPENAI 旧网关整对配置。表情包构思与搜梗也复用同一对；旧 PLANNER 网关覆盖不再生效。模型、协议与调用预算保持各 Registration 原定义，共享网关也作为图片默认凭证；图片渠道启用与主备策略独立，详见配置说明。

模板制作工作台可随同步回执保存脱敏步骤，也可按原运行查询保留期内的 `template-from-image` 步骤记录；见[模板执行步骤](docs/api.md#模板执行步骤)。

Pi 会话轨迹属于实际执行的 Attempt 和活动实例。Skill 取自会话加载结果，工具权限取自当轮最终请求，调用结果按标识归属。模型输入输出及工具参数不进入轨迹归档。

印花拆解使用 `template-from-image/v3`，交付运行语义 V4；复用人工采用与模板版本，v1/v2 和冻结历史不迁移。同一 Process 各版在生产装配时精确选择自己的固定 Skill，不能覆盖旧版规则。见 [印花拆解候选](docs/processes/memebuy/template-from-image/print-design-v4.md)。

控制台用首次 Attempt 事件发现近期执行，父 runId 在模板编译与复核期间即可查询。活动归档只用于观测。`POST /process-runs` 与 `POST /execute` 的 HTTP 400 入参/上游引用拒收返回统一字段级 `error.details`，并在不入队、零费用、不占用 `Idempotency-Key` 的前提下写入脱敏观测记录（保留独立解析出的 `process`/`version`、`callerId`、`Idempotency-Key`、`traceId` 与失败字段路径，剥离 URL 签名查询参数与凭证），供控制台「异常排查」与「运行详情」定位；由 `sourceRunId` 发起的 `template-master/v1` 运行在详情页展示并链接上游运行。

## 商品做同款

`product-remix/v1` 面向 Memebuy「商品做同款」，坚持单层视觉基准、内部自动分档与预算受控的 VLM 质检闭环，保留一个原印花基准并最多按上传顺序接收九张用户参考图。契约与专项说明见 [API 文档](docs/api.md#商品做同款product-remixv1) 与 [商品做同款专题](docs/processes/memebuy/product-remix/README.md)。
