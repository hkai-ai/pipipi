# 受控 Business Process MVP 发布手册

本手册面向发布与运维人员，用于发布现有同步 Business Process 服务，包括 `minimal-zine-poster/v1`、`crt-interface-image/v1` 等图片 Process。生产 Compose 同时运行主 API 和内部 CRT Business API；后者负责 FAL GPT Image 2、确定性 finalizer 与阿里云 OSS。CRT 候选还依赖产品图片上传和来源权利确认；缺少任一门禁时不得开放该 Process。本文不发布异步作业或公网匿名接口。项目范围以
[`CONTEXT.md`](../CONTEXT.md) 为准；文档维护要求见 [`docs/README.md`](README.md)。

## 发布边界

只允许受控调用方通过私有入口或可信网关访问服务。入口必须终止 TLS、认证调用方，并阻止客户端绕过网关访问容器端口。浏览器通过现有后端或 BFF 调用；服务不启用 CORS。

Pipipi 负责调用方 API Key 认证，部署平台负责可信入口。应用继续根据服务端注册表决定可用的 Business Process、版本、Agent 和 Tool；调用方不能选择模型、Skill、Tool 或下游地址。

## 调用方 API Key 管理与迁移

先应用 `020_caller_api_keys.mjs`：新增密钥和无明文的操作审计表，并给 `process_run_records` 添加可空 `caller_id` / `auth_method`。正常发布沿用既有备份、审计、migration verify 和回滚流程，不执行 production migration down。同步形状也使用 `DATABASE_URL` 持久验证 Key，独立连接池随 API 关闭；无数据库本地开发仅使用进程内 Store。

通过 OpenResty Basic Auth 登录「运行管理 → 调用方密钥」，查看同步认证档位、网关注入兼容状态、存储模式、密钥清单和最近 100 条审计记录。可以按 `callerId` 筛选并刷新。发放时填写调用方 ID 和用途标签，按需填写操作人、备注与未来过期时间。操作人由操作者填写，审计记录以表单值为准。内存开发模式允许操作，重启会清空密钥与审计。

发放成功后，把页面一次性显示的完整密钥保存到调用方的服务端 Secret，再关闭提示。刷新或关闭页面后无法找回明文。不要把密钥写入工单、共享终端日志或业务输入。`keyPrefix` 可用于盘点，只有完整密钥可用于认证。发放结果不明确时，先查看列表和审计，再决定是否发放新密钥。

容器 CLI 也可以进行相同的密钥操作。以下命令会写入当前容器配置的数据库，须在目标环境的受控运维终端执行。CLI 发放的 `key` 同样只显示一次。

```bash
docker exec pipipi node dist/bin/caller-api-keys.js issue \
  --caller-id memebuy-uat --label 'UAT backend' --actor operator-id \
  --expires-at 2027-01-01T00:00:00Z
docker exec pipipi node dist/bin/caller-api-keys.js list --caller-id memebuy-uat
docker exec pipipi node dist/bin/caller-api-keys.js revoke \
  --key-id '<keyId>' --actor operator-id
```

本地等价入口为 `npm run caller-api-keys -- issue --caller-id memebuy-uat --label local`，同样要求 `DATABASE_URL`。省略 `list` 的 caller 过滤可盘点全部调用方；列表包含 active/revoked/expired、创建、过期、吊销和最后使用时间，不含明文或哈希。最后使用时间按一分钟窗口节流，best-effort 写入失败不影响已认证请求。发放和吊销审计记录包含操作、时间、调用方、Key 标识、标签及可选的操作人和备注。

轮换时为同一 callerId 发新 Key，确认调用方已切换，再在列表中按旧 Key 的展示前缀定位，点击「吊销」并在行内确认。CLI 通过旧 keyId 吊销。新 Key 可继续查询旧运行，重放旧 Idempotency-Key；不要为了轮换创建新的 callerId。吊销或过期仅拒绝后续认证，不中断已受理任务。

迁移按以下顺序推进，不预设尚未批准的切换日期：

1. 上线迁移和 API，保留 `EXECUTE_AUTH_MODE=open`、`CALLER_AUTH_GATEWAY_FALLBACK=true`。先检查 OpenResty 对业务路由原样透传 Authorization，删除外部 `x-pipipi-caller-id` / `x-pipipi-gateway-token`；仅为仍用旧网关凭证的已认证调用方注入内部头。旧网关的非 ppk_ Bearer 可继续透传，新 ppk_ Key 必须允许到达应用，不能被旧凭证白名单拦截。
2. 为已知调用方分别发 Key，让 BFF 对同步、异步和 Agent 路由统一带 Bearer。用无费用的非法输入验证认证通过后返回业务 400/404，用错 Key 验证 required 入口返回 401；不打印凭证。
3. 把 `/execute` 切为 `audit`，观察 `execute_anonymous` 以及完成/异步受理日志的 authMethod（api_key/gateway/anonymous）。认不出或认证数据库暂不可用仍放行；匿名日志只含安全标识，不含输入或头原文。
4. 确认调用方完成切换、无匿名调用后，切为 `required`。缺失/无效 Key 返回 401 `CALLER_UNAUTHORIZED`，认证数据库故障返回 503；若切换误伤，恢复上一档配置排查，不重投未知付费请求。
5. 网关调用归零后设 `CALLER_AUTH_GATEWAY_FALLBACK=false`；此时必须配置 `DATABASE_URL`，可移除 ASYNC/AGENT_GATEWAY_SHARED_SECRET，旧网关注入将被拒绝。开关和档位非法值拒绝启动；回落开启且相应异步/Agent 入口启用时，共享密钥仍须至少 32 bytes。

控制台仍由 OpenResty Basic Auth 保护，API Key 不提供控制台登录或 caller 视图隔离。控制台的 `/execute` 调试也受同一档位约束，切 required 前需安排服务端调用凭证或受控网关身份；不要把管理 Key 或数据库凭证放进前端。`/internal/eval/execute` 的原有开关和行为保持不变。调整反代必须保留精确 location、既有控制台鉴权和同步超时，检查配置后平滑重载；失败恢复备份。

## 初始容量与超时

| 控制项 | 初始值 | 约束 |
| --- | ---: | --- |
| 单实例执行并发 | 2–4 | `MAX_CONCURRENT_EXECUTIONS` 必须与平台实例并发相匹配 |
| 最大实例数 | 2–5 | 在平台设置硬上限，形成模型费用上限 |
| 请求体 | 262144 字节 | 用 `HTTP_MAX_REQUEST_BODY_BYTES` 调整 |
| Poster Rendering Capability 超时 | 90 秒 | `POSTER_API_TIMEOUT_MS=90000` |
| CRT Rendering Capability 超时 | 180 秒 | `CRT_API_TIMEOUT_MS=180000` |
| Process Run 超时 | 240 秒 | 本发布显式设置 `PROCESS_TIMEOUT_MS=240000`；代码默认 30 秒。`composed-task/v1` 本发布保持 `COMPOSED_TASK_ENABLED=false`；开启时它自带 `COMPOSED_TASK_TIMEOUT_MS`（默认 600 秒），平台请求超时必须随之调高 |
| 平台请求超时 | 270–300 秒 | 必须长于 Process Run 超时 |

服务在上限以内并发执行请求。每个 Agent 请求建立独立内存会话；实例之间不共享业务会话，因此平台可以水平扩容。提升并发或实例数前，先检查实例内存、P95 延迟、Business Capability 容量、模型配额和单次运行成本。

## 运行配置

部署平台通过环境变量和 Secret 注入配置。镜像不包含 `.env` 文件或凭证。

| 变量 | 要求 |
| --- | --- |
| `CRT_BUSINESS_API_BASE_URL` | 必填；极简海报、CRT 等共享图片服务地址；Compose 固定为 `http://127.0.0.1:4400`，不要写入产品请求 |
| `PORT` | 可选；默认 `3000` |
| `HTTP_MAX_REQUEST_BODY_BYTES` | 正整数；默认 `262144` |
| `MAX_CONCURRENT_EXECUTIONS` | 正整数；默认 `4` |
| `POSTER_API_TIMEOUT_MS` | 正整数；代码默认 `90000`，本发布显式设置 `90000` |
| `CRT_API_TIMEOUT_MS` | 正整数；代码默认 `180000`，本发布显式设置 `180000` |
| `PROCESS_TIMEOUT_MS` | 正整数；代码默认 `30000`，本发布必须显式设置 `240000` |
| `PROCESS_RUN_LOG_LEVEL` | Pino 阈值；默认 `info`，生产建议保留 `info` 以观察完整活动时间线 |
| `ASYNC_PROCESS_RUNS_ENABLED` | 本同步 MVP 必须保持 `false`；异步生产发布使用独立 Runbook |
| `PROCESS_RUN_RECORD_STORE` | `file` 或 `postgres`；默认 `file`，生产 Compose 固定为 `postgres` |
| `DATABASE_URL` | `PROCESS_RUN_RECORD_STORE=postgres` 时必填。必须启用 TLS；自签证书用 `uselibpqcompat=true&sslmode=verify-ca&sslrootcert=<挂载路径>` 固定证书 |
| `PROCESS_RUN_RECORD_POOL_MAX` | 记录存储独占的连接上限；默认 `4`，与异步角色的池分开，避免记录挤占业务连接 |
| `PROCESS_RUN_OBSERVATION_TIMEOUT_MS` | Worker 等待活动冲刷与终态观测写入的上限；默认 `2000`，数据库 Pool 同时设置 query/statement timeout |
| `PROCESS_RUN_RECORD_DIRECTORY` | 文件存储的目录；必须是宿主机卷。生产 Compose 保留为 `/var/lib/pipipi-run-records`，以便回退到文件存储时不改 Compose |
| `PROCESS_RUN_RECORD_CONTENT` | `omit` 或 `accepted-input-and-output`；默认 `omit`，生产设为后者 |
| `PROCESS_RUN_RECORD_RETENTION_DAYS` | 正整数；默认 `30`。应与对象存储生命周期规则对齐 |
| `CONSOLE_ENABLED` | `true` 或 `false`；默认 `false`。为 `true` 时必须配置可用观测存储；文件模式必须设置 `PROCESS_RUN_RECORD_DIRECTORY` |
| `CONSOLE_BASE_PATH` | 控制台挂载路径；默认 `/console`，不得遮蔽 `/execute`、`/process-runs`、`/healthz` 或 `/readyz` |
| `PI_PROVIDER`、`PI_MODEL` | 按组设置；海报与 CRT 流程始终使用 Agent |
| `OPENAI_BASE_URL`、`OPENAI_API_MODE` | 使用 OpenAI 或兼容网关时设置 |
| `PI_POSTER_SKILL_DIRECTORY` | 可选；只覆盖固定的 `minimal-zine-poster-prompt` 路径 |
| `PI_CRT_SKILL_DIRECTORY` | 可选；只覆盖固定的 `tait-crt-interface-prompt` 路径 |
| `PI_PALE_WATERCOLOR_SKILL_DIRECTORY` | 可选；只覆盖固定的 `news-image-pale-watercolor-prompt` 路径 |
| `PI_RAW_HUMANISM_SKILL_DIRECTORY` | 可选；只覆盖固定的 `news-image-raw-humanism-prompt` 路径 |
| `PI_NARRATIVE_MONUMENT_SKILL_DIRECTORY` | 可选；只覆盖固定的 `news-image-narrative-monument-prompt` 路径 |
| `OPENAI_API_KEY` | 执行使用 OpenAI 的 Agent 时由平台 Secret 注入；禁止写入镜像、仓库或普通配置 |
| `FAL_KEY` | 内部 CRT Business API 调用 FAL 的生产 Secret |
| `OBJECT_STORAGE_PROVIDER` | 生产 Compose 固定为 `aliyun-oss` |
| `OSS_REGION`、`OSS_BUCKET`、`OSS_ACCESS_KEY_ID`、`OSS_ACCESS_KEY_SECRET` | CRT 最终 PNG 的持久化配置 |
| `OSS_URL_ACCESS` | `signed` 或 `public`；使用 `public` 时还必须设置 `OSS_PUBLIC_BASE_URL` |

若 Business Capability 需要认证，优先使用私网身份、工作负载身份或服务网格。当前 HTTP Adapter 不发送调用方提供的任意认证头。`POST /posters` 与 `POST /crt-images` 必须以 `Idempotency-Key: <runId>` 去重，并返回在声明期限内可访问的 HTTP(S) 图片 URL；短期签名 URL 必须返回 `expiresAt`。仓库内 `/posters` 在现有持久化目录保存请求摘要及完成结果；相同 `runId` 的未完成记录（含提交未知或上传失败）在重启后仍禁止再次生图，不得为自动恢复而删除记录。新的同步 `/execute` 会生成新 `runId`，不能据此避免重复费用。CRT endpoint 接受经过主 API 校验的公网 HTTPS URL，并原样交给 FAL。生产 Compose 固定 `CRT_IMAGE_EVIDENCE_MODE=off`，产品请求不能覆盖证据策略。

`PROCESS_TIMEOUT_MS=240000` 是本手册的受控发布覆盖值，不改变代码的 30 秒默认值。它必须长于 `CRT_API_TIMEOUT_MS`；候选镜像、部署平台和回滚配置都必须显式保留该覆盖值。启用异步 Worker 时，`PROCESS_RUN_CLAIM_LEASE_MS` 还必须长于 Process 总超时。

## 部署环境预检

构建完成并由平台注入目标环境的变量和 Secret 后，先运行 API 角色预检：

```bash
npm run check:deployment-env -- api
npm run check:deployment-env -- crt-business-api
```

同步 API 的无默认必填项是 `CRT_BUSINESS_API_BASE_URL`（Compose 注入，CI 预检显式传入同一值）；文本网关统一配置 `MODEL_GATEWAY_BASE_URL` 与 `MODEL_GATEWAY_API_KEY`；配置任一新值必须补齐整对。两者均未配置时，先依次尝试完整旧 TEXT_MODEL、CHARACTER_EMOJI 网关对；三组都缺省时，`PI_PROVIDER=openai` 的预检才要求旧 `OPENAI_API_KEY`，并使用配套旧 `OPENAI_BASE_URL`（省略时为官方地址）。API 与 Process Worker 预检还会读取镜像内全部生产 Runtime Skill，校验目录、`SKILL.md`、精确名称与版本、固定哈希和快照内容；失败时只输出脱敏事件并返回非零状态。生产部署在数据库迁移和容器切换前执行该预检，因此旧 `.env` 中失效的 Skill 路径覆盖不会进入活动服务。CRT Business API 预检要求 FAL、存储供应商和 OSS 凭证；Compose 固定供应商为 `fal` 与 `aliyun-oss`。若目标环境设置 `ASYNC_PROCESS_RUNS_ENABLED=true`，API 预检还会检查异步角色变量。缺少任一项时，命令一次列出全部变量名并返回非零状态；它不输出值，也不连接外部系统。

实际生产启动会在创建 Adapter 前重复同一检查，再校验 URL、正整数、枚举和跨字段约束。预检通过不证明 Secret 有效或依赖可达。`PI_PROVIDER` 与 `PI_MODEL`、模型凭证、Business Capability 契约和图片持久化仍按本手册的 smoke 与发布门禁验证。

## 运行时兼容性

当前入口是主动监听 `0.0.0.0:$PORT` 的 Node.js 24 HTTP 进程，并在运行时读取镜像内的 Skill 文件。普通 Docker 主机、Kubernetes 和支持长运行容器的平台可以运行同一镜像。

Vercel Functions、Netlify Functions 和 Cloudflare Workers 不能直接运行当前入口。迁移到函数或边缘运行时前，必须把主动监听改成平台 Handler，并重新设计文件资源、长请求、取消和超时。

## 单服务器 GitHub Actions 发布

仓库通过 [production CI/CD](../.github/workflows/production-ci-cd.yml) 把同步 API 发布到一台 Linux Docker 服务器。Pull Request 并行执行确定性的 `Check and build` 与真实依赖的 `Async durable acceptance`；后者在隔离 PostgreSQL/Redis 中按固定顺序验证 Store、BullMQ/跨 Seam 和构建控制台的浏览器旅程，并始终执行 Compose 清理。新闻图片付费验收默认关闭，不影响非 Pull Request 候选；启用后，相关路径命中时必须先由 required reviewer 批准 `news-image-acceptance` Environment，并让准确 `github.sha` 完成三个真实 Process Run。`main` 推送和手动触发只有免费检查与已启用且需要的付费验收都成功后，才选择候选的发布路径。对已有异步部署，流水线在上传前比较候选镜像与线上实际运行镜像的迁移摘要。摘要一致则直接部署；发生变化同样部署，并在停流排空后自动备份数据库、迁移再切换，Actions 摘要给出线上版本、阶段、候选 SHA、备份 ID 与已应用迁移数。生产 Job 使用 GitHub `production` Environment，并与新闻图片验收及异步 internal 发布共享 `pipipi-production-release` 并发组；服务器的 `shared/deployment.lock` 还会拒绝 Actions 之外的并发发布。

生产镜像固定 Node.js 24、编译产物、生产依赖和 Runtime Skill，不包含源码、`.env` 或凭证。服务器加载 `pipipi:<commit>` 镜像。发布锁内按当前容器选择更新路径：同步部署继续用 [`compose.production.yaml`](../compose.production.yaml) 更新 API 与 Business API；已有异步角色则调用 [`update-async-release.sh`](../ops/update-async-release.sh)，叠加异步 Compose 更新全部六个容器，保留原阶段、Queue identity 和角色环境文件。不完整的异步形状会拒绝发布，不会被当作同步部署覆盖。artifact 同时携带两份 Compose 与更新脚本，均来自本次 CI 的候选 commit。

异步日常更新先核对现有角色版本、候选迁移文件摘要与逐角色环境预检，再暂停新异步提交，最多等待 300 秒排空已接受的 Run，随后切换镜像。迁移摘要不变时不碰数据库；变化时在排空后、切换前自动 `pg_dump` 备份、审计并迁移（细节与恢复见异步手册“日常代码更新”）。它不执行 Queue Recovery，也不改变灰度流量。切换后校验全部角色的 image tag、image ID、revision label、healthz 与 readyz；失败或收到终止信号时恢复原镜像和两份 Compose。只有更新成功或回滚验证成功才解除本次停流；人工已有的停流标记始终保留，回滚失败则保留快照与停流标记等待修复。

异步 `internal` 使用独立的手动 [`Async internal release`](../.github/workflows/async-internal-release.yml)，不属于本同步流水线的自动步骤。它由 `async-internal` Environment 授权并复用本流水线产出的候选 artifact；完整配置、证据和回退要求见[异步发布手册](async-process-runs-runbook.md#受控-internal-发布入口)。

### GitHub 配置

在仓库 Settings → Secrets and variables → Actions 配置部署连接。所有值使用 Repository scope，与现有项目保持一致。

Repository secrets：

| 名称 | 内容 |
| --- | --- |
| `SSH_PRIVATE_KEY` | GitHub Actions 连接部署账户的私钥 |
| `SSH_KNOWN_HOSTS` | 经独立可信渠道核对的目标服务器 host key；`production` 与 `async-internal` Environment 都必须可读取 |

Repository variables：

| 名称 | 内容 |
| --- | --- |
| `REMOTE_HOST` | 服务器域名或 IP |
| `REMOTE_USER` | 部署账户，当前服务器填写 `root` |
| `REMOTE_PATH` | 绝对部署目录，例如 `/opt/pipipi` |
| `CONSOLE_PUBLIC_URL` | 已由入口网关保护的完整 HTTPS 控制台路径；生产发布会在替换容器前验证匿名请求均被拒绝 |
| `NEWS_IMAGE_ACCEPTANCE_ENABLED` | 可选；精确设为 `true` 才启用新闻图片付费验收，缺省或其他值均跳过且不阻塞发布 |

workflow 的生产 Job仍使用 GitHub `production` Environment 记录部署并执行并发控制。应在 Settings → Environments 创建 `production`，配置 required reviewer 和 `main` 分支限制，并把已核对的 `SSH_KNOWN_HOSTS` 保存为该 Environment 的 Secret；`async-internal` Environment 同样保存该值。其他连接 Secret 和 Variable 可使用 Repository scope。

当前无需创建 `news-image-acceptance` Environment；保持 `NEWS_IMAGE_ACCEPTANCE_ENABLED` 未设置即可默认跳过。需要启用时，先创建 required-reviewer 管理并限制为 `main` 的 `news-image-acceptance` Environment，再把 Repository Variable `NEWS_IMAGE_ACCEPTANCE_ENABLED` 设为 `true`。该 Environment 的 Secrets 是 `OPENAI_API_KEY`、`FAL_KEY`、`OSS_ACCESS_KEY_ID`、`OSS_ACCESS_KEY_SECRET` 和可选 `OSS_STS_TOKEN`；Variables 是 `PI_MODEL`、`OPENAI_API_MODE`、可选 `OPENAI_BASE_URL`、`OSS_REGION`、`OSS_BUCKET`、可选 `OSS_ENDPOINT` 与 `OSS_CNAME`、`NEWS_IMAGE_ACCEPTANCE_EXPECTED_OSS_HOST`、`NEWS_IMAGE_ACCEPTANCE_EXPECTED_OSS_PATH_PREFIX` 和两位小数的正数 `NEWS_IMAGE_ACCEPTANCE_COST_LIMIT_USD`。使用最小权限、短期凭证和验收专用对象前缀；reviewer 在批准前确认三次 Agent、三次 FAL 图片生成和三次 OSS PUT 的预算。workflow 不把这些值写入 artifact。

Actions 私钥只用于连接服务器。服务器不需要读取 Git 仓库或访问镜像仓库，因为流水线直接上传 CI 生成的镜像归档和 Compose 文件。

### UAT 同步发布

仓库采用 `develop` → `main` 双分支发布流转：`develop` 作为主力开发分支并对应 UAT 环境，所有改动先合入 `develop` 并由 [UAT CI/CD](../.github/workflows/uat-ci-cd.yml) 发布到独立 UAT 服务器验证；确认无误后再从 `develop` 合并到 `main`，由 [Production CI/CD](../.github/workflows/production-ci-cd.yml) 发布生产。生产 `main` 流水线只在 `refs/heads/main` 上部署，手动从其他分支触发也不会进入生产主机。两条流水线使用不同的 GitHub Environment、并发组和 SSH 变量，UAT 不读取 `REMOTE_HOST`、`SSH_PRIVATE_KEY` 或生产控制台地址。

首次发布默认启动同步 API 与内部图片服务。已启用异步时，UAT 流水线在发布锁内复用六角色更新脚本，保留 UAT 队列、阶段和角色配置；部分角色或目录缺失时终止，禁止退回同步。服务器必须有内容为 `uat` 的 `shared/uat-target`。首次启用异步应准备本机专用 Redis、独立 UAT 数据库、角色环境和受限内部端口，在切换调用方前验证 Bearer、幂等提交、执行和查询。

在 GitHub Environment `uat` 中配置，并把部署分支限制为 `develop`：

| 种类 | 名称 | 内容 |
| --- | --- | --- |
| Secret | `UAT_SSH_PRIVATE_KEY` | 只授权 UAT 部署账户的私钥 |
| Secret | `UAT_SSH_KNOWN_HOSTS` | 经独立渠道核对的 UAT 服务器 host key |
| Secret | `UAT_TEMPLATE_DIAGNOSTICS_TOKEN` | 可选；设置后写入 API 的只读诊断凭证，缺省则不改服务器上的文件 |
| Variable | `UAT_REMOTE_HOST` | UAT 服务器域名或 IP |
| Variable | `UAT_REMOTE_USER` | 部署账户 |
| Variable | `UAT_REMOTE_PATH` | 绝对目录，例如 `/opt/pipipi-uat` |
| Variable | `UAT_CONSOLE_PUBLIC_URL` | 可选；设置后必须是已鉴权的 HTTPS 控制台路径，匿名访问返回 401 或 403 |

服务器准备与生产同步形状相同：安装 Docker 与 Compose，建立 `shared/.env`、`pg-server.crt`、业务数据目录和运行记录目录。`.env` 保持 `ASYNC_PROCESS_RUNS_ENABLED=false`，数据库连接通过与生产相同的只读边界审计。公网防火墙不开放 `4300` 和 `4400`。控制台域名尚未接好时可以不设置 `UAT_CONSOLE_PUBLIC_URL`，首次发布会跳过公网检查。

```bash
sudo mkdir -p /opt/pipipi-uat/shared
sudo chmod 700 /opt/pipipi-uat/shared
printf 'uat\n' | sudo tee /opt/pipipi-uat/shared/uat-target >/dev/null
sudo chmod 600 /opt/pipipi-uat/shared/uat-target
```

### 服务器初始化

以下命令会安装软件和创建系统目录，只能由有 sudo 权限的运维人员在目标服务器执行：

```bash
sudo apt update
sudo apt install -y curl docker.io docker-compose-v2 util-linux
```

1Panel 已安装 Docker 时不要重复安装；只需确认 Docker Engine 与 Compose 可用：

```bash
docker version
docker compose version
```

Node.js 24 和生产 npm 依赖都在镜像内，服务器不需要安装 Node.js、npm 或 PM2。随后建立共享配置目录：

```bash
mkdir -p /opt/pipipi/shared
chmod 700 /opt/pipipi/shared
install -d -m 700 -o 1000 -g 1000 /opt/pipipi/shared/crt-business-api
```

在 `/opt/pipipi/shared/.env` 写入生产配置，并设置权限：

```bash
chmod 600 /opt/pipipi/shared/.env
```

文件至少固定以下值，其他变量按 [环境变量样例](../.env.example) 和本手册“运行配置”补齐：

```dotenv
NODE_ENV=production
PORT=4300
POSTER_API_TIMEOUT_MS=90000
CRT_API_TIMEOUT_MS=180000
PROCESS_TIMEOUT_MS=240000
HTTP_MAX_REQUEST_BODY_BYTES=262144
MAX_CONCURRENT_EXECUTIONS=4
ASYNC_PROCESS_RUNS_ENABLED=false
FAL_KEY=replace-with-production-secret
OBJECT_STORAGE_PROVIDER=aliyun-oss
OSS_REGION=oss-cn-hangzhou
OSS_BUCKET=replace-with-bucket
OSS_ACCESS_KEY_ID=replace-with-production-key
OSS_ACCESS_KEY_SECRET=replace-with-production-secret
OSS_URL_ACCESS=public
OSS_PUBLIC_BASE_URL=https://assets.example.com
CRT_IMAGE_MODEL=gpt-image-2
CRT_IMAGE_QUALITY=low
CRT_IMAGE_TIMEOUT_MS=180000
CRT_IMAGE_OBJECT_PREFIX=crt-interface-image
```

海报和 CRT 流程使用 Agent。生产 catalog 包含这些流程时，必须配置可用的 `PI_PROVIDER`、`PI_MODEL`、`OPENAI_BASE_URL`、`OPENAI_API_MODE` 和对应模型凭证。Compose 会把 `CRT_BUSINESS_API_BASE_URL` 固定到内部 `127.0.0.1:4400`；不要在 `.env` 中覆盖它。极简海报现在使用同一内部图片服务的 `/posters`，不再需要独立海报服务。

### SSH 配置

在可信机器生成专用部署密钥，不要复用个人 SSH 密钥：

```bash
ssh-keygen -t ed25519 -C "pipipi-github-actions" -f ./pipipi-deploy
```

把 `pipipi-deploy.pub` 加入服务器部署账户的 `~/.ssh/authorized_keys`，把私钥正文保存为 Repository secret `SSH_PRIVATE_KEY`。

从服务器控制台或另一条可信管理通道读取 SSH host key 指纹，由两名运维人员与服务器记录核对后，把完整 known_hosts 行保存为 `production` 和 `async-internal` Environment secret `SSH_KNOWN_HOSTS`。流水线固定 `StrictHostKeyChecking=yes`，不在发布网络路径上调用 `ssh-keyscan`；host key 轮换必须先复核并更新两个 Environment，不能临时关闭校验。

### 1Panel、OpenResty 与防火墙

两个生产容器都使用 host 网络。主 API 监听 `0.0.0.0:4300`，保持现有 OpenResty 上游；CRT Business API 只监听 `127.0.0.1:4400`，无需配置 1Panel 网站或安全组规则。服务器防火墙不得向公网开放 `4300` 或 `4400`；1Panel 管理的 OpenResty 只反代主 API。

在 1Panel 应用商店安装 OpenResty后，通过“网站 → 创建网站 → 反向代理”转发到 `http://<服务器内网IP>:4300`。OpenResty 运行在容器中时，不要默认使用指向容器自身的 `127.0.0.1`。以下配置仅用于说明等价的代理参数：

```nginx
server {
    listen 443 ssl;
    server_name process.example.com;

    client_max_body_size 256k;

    location / {
        proxy_pass http://127.0.0.1:4300;
        proxy_http_version 1.1;
        proxy_read_timeout 300s;
        proxy_send_timeout 300s;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

以上片段不包含证书和身份认证。生产入口必须按“发布边界”接入现有可信网关、mTLS 或 `auth_request`，不能直接匿名开放。只允许外部访问 SSH、HTTP 跳转和 HTTPS；阻止公网访问 `4300` 以及 Business API 的内部端口。

#### Studio 回合回调

在 API 和 Process Worker 配置同一 `MAKER_STUDIO_CALLBACK_BASE_URL`（Memebuy 源站）与 `MAKER_STUDIO_CALLBACK_SHARED_SECRET`（与 Memebuy 约定的至少 32 字节 Bearer 密钥）。两项均留空时跳过此 Process，配置不完整时启动失败。素材生成使用已配置的共享模型网关凭证，网关须支持 gpt-image-2.6-sunburst 的生成和编辑接口（含 `background: transparent`）。无共享网关凭证时，Agent 仍可读取、编辑和编译工作区。Studio 的 600 秒回合经异步入口提交、轮询结果。[Studio 发布门禁](processes/memebuy/maker-app-studio-turn/README.md)

#### 同步模板请求的网关超时

`template-from-image/v1` 的 Registration 执行上限为 480 秒，Memebuy 模板调用等待 600 秒。承载该流程的 `location = /execute` 显式设置 `proxy_read_timeout 540s;`，让 Process 先结束，再由网关、调用方依次兜底。上面的 300 秒通用示例不能直接用于模板请求；调整流程预算时同步检查整条链路。

新增精确匹配时，从现有代理保留完整的上游、身份头、鉴权和转发配置，只改变路径匹配与读取超时。生产 1Panel 配置位于 `/opt/1panel/www/sites/pi.ganjiuwanshi.com/proxy/10-pipipi-execute-timeout.conf`；它与 `root.conf` 共享代理行为，后续修改身份头或上游时须同步检查两个 location。

变更前把原配置备份到 include 目录之外。配置检查通过后平滑重载，并检查有效配置、内外网 `/healthz` 和 `/readyz`、`/execute` 非法输入拒绝以及 Console 匿名访问限制。失败时恢复原配置，再检查并重载。重新创建 1Panel 反代后也须核对该超时覆盖。

网关 504 不代表 Process 已停止，晚到的同步结果也不会自动回填调用方。已有失败记录先核对 Run Record；付费提取复测与结果恢复单独执行，避免重复生成。需要可靠接受和结果查询时，使用异步 Interface。

### 首次发布与日常发布

首次发布前，在服务器确认以下命令成功：

```bash
docker version
docker compose version
test -f /opt/pipipi/shared/.env
curl --version
```

随后在 GitHub Actions 手动运行 `Production CI/CD`，或把已评审改动合入 `main`。流水线依次执行确定性检查、构建镜像、验证 Business API 必填变量、用 Compose 重建两个容器、核对 image/revision，并检查两项服务的健康端点。

发布成功后在服务器确认：

```bash
docker compose --project-name pipipi \
  --file /opt/pipipi/shared/compose.production.yaml ps
docker inspect pipipi \
  --format 'image={{.Config.Image}} revision={{index .Config.Labels "com.pipipi.revision"}} status={{.State.Status}} health={{.State.Health.Status}}'
docker inspect pipipi-business-api \
  --format 'image={{.Config.Image}} revision={{index .Config.Labels "com.pipipi.revision"}} status={{.State.Status}} health={{.State.Health.Status}}'
curl --fail http://127.0.0.1:4300/healthz
curl --fail http://127.0.0.1:4300/readyz
curl --fail http://127.0.0.1:4400/healthz
curl --fail http://127.0.0.1:4400/readyz
```

流水线不会运行付费图片流程。完成确定性健康检查后，发布负责人按本手册“发布门禁”从受控入口执行对应 smoke 和图片业务验收。

### 回滚与镜像清理

健康检查失败时，流水线自动恢复部署前的镜像。已经成功发布但随后出现业务问题时，运维人员选择已知正常的本地镜像 tag 手工切换：

```bash
IMAGE="pipipi:<known-good-commit>"
PIPIPI_IMAGE="$IMAGE" \
PIPIPI_REVISION="<known-good-commit>" \
PIPIPI_ENV_FILE="/opt/pipipi/shared/.env" \
  docker compose --project-name pipipi \
  --file /opt/pipipi/shared/compose.production.yaml \
  up -d --force-recreate --no-build
curl --fail http://127.0.0.1:4300/healthz
curl --fail http://127.0.0.1:4300/readyz
curl --fail http://127.0.0.1:4400/healthz
```

确认当前版本和至少一个回滚镜像后，才用 `docker image rm pipipi:<commit>` 删除不再需要的旧镜像。不要删除当前容器或回滚候选使用的镜像，也不要在同一次回滚中修改生产 `.env`。

## Run Record 策略

`PROCESS_RUN_RECORD_STORE` 选择记录存储，两个实现通过同一套契约测试：

| 取值 | 存储 | 必需配置 | 用途 |
| --- | --- | --- | --- |
| `postgres` | PostgreSQL 两张表 | `DATABASE_URL` | 生产。数据库有备份，列表、筛选与聚合是查询而不是手写扫描 |
| `file`（默认） | 按 UTC 日期分文件的 JSONL | `PROCESS_RUN_RECORD_DIRECTORY` | 本地开发与测试，不依赖数据库 |

无论哪种，存储都必须在容器之外：容器每次发布都会重建。文件存储不设置目录时不记录任何内容，行为与引入前一致。

记录**不受 `ASYNC_PROCESS_RUNS_ENABLED` 影响**。同步发布同样需要说清楚自己做过什么，因此记录与异步开关是独立关注点，只共用 `DATABASE_URL`。

Run Record 是给运维看的观测记录，不是异步 Run Store：它只保存已终态的结果，不承载排队与运行中状态，也没有任何代码读它来决定业务状态、重试或投递。

同一个存储还保存 Run Activity 归档（PostgreSQL 的 `process_run_activities` 表，或 `activities-YYYY-MM-DD.jsonl`）。Pino 输出到 stdout 的活动日志会同时写入这里，因此 Attempt 与活动级时间线在容器重建后仍可按 `runId` 还原。Pino 侧行为不变，既有日志采集不受影响；持久化侧失败被隔离，不影响 stdout 输出，也不改变 Process 结果。

两个归档是各自独立的尽力而为写入，不改变 Process 的权威结果。同步 `/execute` 不等待观测，因此响应后记录仍可能稍晚落盘；异步 Worker 在 Store 接受权威终态后，用有界等待先冲刷该进程已接受的活动，再写 Run Record，使控制台看到异步终态记录时也能看到其时间线。超过 `PROCESS_RUN_OBSERVATION_TIMEOUT_MS` 或写入失败会被隔离，不能阻止 Queue 确认或耗尽 Worker concurrency。

`PROCESS_RUN_RECORD_CONTENT` 决定内容边界：

| 取值 | 保存内容 |
| --- | --- |
| `omit`（默认） | 只保存 `runId`、Process、版本、状态、错误码和记录时间 |
| `accepted-input-and-output` | 追加已校验的业务输入与成功输出 |

生产当前使用 `accepted-input-and-output`，以便控制台回看每次执行提交了什么、产出了哪张图。以下边界仍然成立：

1. `crt-interface-image` 的 `sourceImageUrl` 永远只保存 SHA-256 摘要，完整 URL 不进入记录。
2. 不保存系统 Prompt、Tool 过程、模型消息、隐藏推理、无效请求内容或内部错误详情。
3. 记录中的图片 URL 指向对象存储。`PROCESS_RUN_RECORD_RETENTION_DAYS`（默认 30）应与 OSS 生命周期规则对齐，否则过期对象会在控制台留下死链。
4. Adapter 写入失败不得改变 Process Run 的返回结果；记录发生在响应路径之外，因此记录可能比响应稍晚落盘。
5. 保留期以整日文件为单位，超出窗口的文件在启动时删除。

### 数据库前置条件

发布前，`REMOTE_PATH/shared/` 下必须同时具备：

1. `.env` 里的 `DATABASE_URL`，指向应用专用数据库，并带 TLS 参数；
2. `pg-server.crt`，即 `DATABASE_URL` 中 `sslrootcert` 指向的证书。

两者缺任何一个，发布都会在替换容器**之前**失败：部署脚本会先跑 api 角色的环境预检，再检查证书文件是否存在。这是刻意的——记录写入是尽力而为，配置错误不会让服务崩溃，只会让它安静地什么都不记录，因此必须在部署期拦截而不是等到上线后发现空白页面。

证书是公开信息，不是密钥，但不进仓库。导出方式：

```bash
openssl s_client -starttls postgres -connect <数据库主机:端口> </dev/null 2>/dev/null \
  | openssl x509 -outform PEM > /opt/pipipi/shared/pg-server.crt
```

Schema 由部署脚本在激活新容器前执行 `npm run db:migrate` 应用，因此 `node-pg-migrate` 与 `migrations/` 随生产镜像发布。迁移使用 advisory lock，重复执行安全。紧接着，部署脚本在同一镜像和 `DATABASE_URL` 上运行 `npm run audit:production-database`，通过 live session 强制验证 TLS 已启用、数据库不是 `postgres`/template 维护库、登录角色不是 PostgreSQL superuser，不具备建库、建角色、复制或绕过 RLS 等管理权限，不属于任何其他角色，不能连接同集群的其他非模板数据库，且 `session_user` 与 `current_user` 相同。任何一项失败都在替换容器前停止；用 `postgres` 登录再 `SET ROLE` 到应用角色或通过继承角色间接获得权限都不再被接受。共享集群应撤销其他数据库对该登录角色及 `PUBLIC` 的 `CONNECT`，再只向应用角色授予 `pipipi` 数据库所需权限。

若审计失败且不能从脱敏错误分类确定修复方式，可对已上传的候选镜像手动运行 `Production database boundary inspection`。该只读 workflow 绑定 `production-database-inspection` 受保护 Environment，输入活动 revision 与候选 SHA。它报告当前连接是否使用 TLS、是否切换角色、是否拥有管理权限或其他数据库访问，以及固定 CA 后 TLS 和有效角色直登是否可用。`currentConnection.clientTls` 来自候选进程的实际 socket，表示应用到 `DATABASE_URL` 端点这一跳；`currentConnection.tls` 来自 `pg_stat_ssl`，表示执行查询的 PostgreSQL 后端看到的入站连接。两者不一致说明中间可能有数据库代理，不能把任一字段当成端到端加密证明。`connectionTargetPortMatchesBackend` 只比较连接串端口和 PostgreSQL 报告的后端端口，不输出端口值；不相等时，检查器会在同一目标主机的后端端口用固定 CA 做一次只读探测，只有客户端与后端 TLS 都成立且数据库实例身份精确一致，`directBackendEndpointAvailable` 才为真。`serverTlsEnabled` 只表示 PostgreSQL `ssl` 设置已开启；`serverCertificateConfigured` 与 `serverKeyConfigured` 只表示对应 GUC 路径非空，不证明文件存在、可读或匹配。`tlsWithoutCertificateVerificationAvailable` 用 `sslmode=require` 区分“服务端未提供 TLS”和“CA 验证失败”，不能替代固定 CA 门禁。两条 TLS 探针以客户端 socket 为准，其 `FailureReason` 只会是 `none`、认证失败、证书校验失败、服务端 TLS 不可用、会话未使用 TLS、传输失败或未预期失败；成功时必须为 `none`，失败时必须为其他枚举。`directEffectiveRoleLoginWithoutTlsAvailable` 显式关闭客户端 TLS，只用于区分角色凭证/HBA 与 TLS 配置问题，绝不是可接受的生产连接形状；`directEffectiveRoleBoundaryVerified` 仍同时要求客户端与 PostgreSQL 后端两跳都使用 TLS。artifact 不包含数据库名、角色名、主机、端口、连接串或原始错误。检查入口不执行 SQL DDL/DCL、不改 `.env`、不重启容器；修复仍需另行评审和批准。

自签证书且按 IP 连接时不能用 `verify-full`：它校验主机名，而证书的 SAN 通常只有内部主机名。`verify-ca` 配合固定证书等价于证书 pinning，主动中间人无法用另一张证书冒充。`uselibpqcompat=true` 不能省，否则当前 `pg` 版本会把 `verify-ca` 也当成 `verify-full`。

## 运维控制台

`CONSOLE_ENABLED=true` 时，API 在 `CONSOLE_BASE_PATH`（默认 `/console`）挂载一个自包含的运维页面。它是运维 Interface，不属于产品契约，也不在 [`docs/api.md`](api.md) 中记录。

| 路由 | 用途 |
| --- | --- |
| `GET {base}` | 控制台页面。带不带尾斜杠都可以 |
| `GET {base}/assets/<file>` | 构建产物。文件名带内容哈希，因此按不可变缓存返回 |
| `GET {base}/caller-keys?callerId=` | 查看认证档位、网关兼容和存储模式，以及按创建时间倒序的密钥和最近 100 条操作审计。省略 `callerId` 时盘点全部调用方 |
| `POST {base}/caller-keys` | 发放新 Key。成功返回 `201`、一次性明文、元数据和持久化标志 |
| `POST {base}/caller-keys/{keyId}/revoke` | 立即吊销 Key。成功返回 `200`，不存在或已吊销返回 `404 KEY_NOT_FOUND` |
| `GET {base}/runs?limit=&before=&process=&version=&status=&errorCode=&since=&until=` | 按记录时间倒序读取 Run Record；组合筛选 Process、精确版本、状态、错误码和时间范围。`since` 为闭区间、`until` 为开区间；`before` 是服务端返回的不透明稳定游标 |
| `GET {base}/runs/{runId}` | 读取单条 Run Record |
| `GET {base}/runs/{runId}/activities` | 读取该 Run 的 Attempt 与活动时间线，按 Attempt 序号和 sequence 排序 |
| `GET {base}/processes` | 读取生产 catalog：每个精确流程版本当前声明的 Runtime Skill 名称与版本（无绑定时为 `[]`）、固定活动名、Registration 级重试策略，以及输入输出字段表 |
| `GET {base}/skills` | 读取随本次发布安装、并被已启用 Process 绑定的 Runtime Skill：精确 `name`/`version`/SHA-256、`description`、绑定它的 Process id、`SKILL.md` 指令正文、快照文件清单、封面信息与 `SOURCE.md` 来源记录 |
| `GET {base}/skills/{name}@{version}/cover` | 读取该 Skill 快照目录内的封面图。无封面、身份不精确或格式不合法时返回 `404`；响应带 ETag，按 `no-cache` 重验证 |
| `GET {base}/stats?hours=` | 窗口内的执行计数、按 Process 汇总、UTC 每日吞吐与错误码分布、按业务版本与错误码聚合的全部失败及最近发生时间、最近成功时间、最近十条失败、Attempt 耗时分位数，以及当前 API 进程并发占用。`hours` 为 1–720，缺省 24 |

页面是 Vite + Preact 构建的单页应用，主导航包含概览、运行记录、异常排查与调用方密钥；Process 目录、Skill 目录和提交任务归入开发工具。页面由 `npm run build` 构建到 `dist/console`，随镜像发布，由 API 同源提供。Worker 部署形状不因控制台迭代改变。

密钥接口沿用当前控制台路径的 Basic Auth，响应均使用 `Cache-Control: no-store`。写入要求 `Content-Type: application/json`、合规的请求体大小以及 `X-Pipipi-Console-Action: 1`。浏览器提供 `Sec-Fetch-Site` 时仅接受 `same-origin` 或 `none`，提供 `Origin` 时，其 host（含非默认端口）必须与请求的 `Host` 一致。若回环反代设置了 `X-Forwarded-Host`，则以其中单个有效的 host 为准。反代应覆盖客户端传入的 `X-Forwarded-Host`，使用浏览器请求的 Host（含非默认端口）。应用不开放 CORS。列表和审计只返回密钥元数据。

概览默认查询最近 24 小时，可切换 1 小时、7 天或 30 天，支持手动刷新与可选的 30 秒自动刷新。统计响应的 `since`（含）与 `until`（不含）界定同一窗口，`generatedAt` 标记窗口截止时间。JSONL 与 PostgreSQL 的计数、活动耗时和最近失败均按该窗口读取；这不保证多个查询之间的数据库事务快照。`failures` 按 Process、version、errorCode 聚合完整窗口，并提供 count 与 latestAt；`latestSucceededAt` 在窗口内无成功记录时省略。兼容旧 Adapter 时这些新增字段可缺省，页面明确显示未提供，不用最近十条失败代替完整聚合。

业务排行、失败聚合和 UTC 日柱可下钻到同一时间范围的记录。记录筛选保存在 hash 链接中，可分享、刷新或从详情返回；返回后重新读取第一页，再按需加载更早记录。未知业务或未注册版本仍可按归档原值筛选；缺失身份显示并按 `unknown` 查询。详情先显示结果和最后 Attempt 的失败活动，再展示时间线及默认折叠的输入输出 JSON。复制排障摘要仅包含运行标识、状态、时间、错误码和活动元数据，不包含业务正文或图片 URL。

运行列表展示已归档的终态。使用 PostgreSQL 的运行详情还会读取异步队列的实际状态和时间。日统计使用 UTC 日界，其他时间按浏览器本地时区显示；Attempt 分位数不是端到端耗时，API 进程并发不包括其他实例或异步 Worker。调用方与用户身份尚未采集，不推算人数或产品来源。接口失败会显示读取失败，不以零调用或无异常代替。失败提示只提供排查方向，不自动重放任务。

本机查看正在执行的同步请求时，先运行 `npm run build`，再运行 `NODE_ENV=development CONSOLE_ENABLED=true CONSOLE_LOCAL_TRACE=true PROCESS_RUN_RECORD_DIRECTORY=./artifacts/local-run-records npm run dev:api`。浏览 `http://127.0.0.1:4300/console/`（如设置过 `PORT` 或 `CONSOLE_BASE_PATH` 则使用对应地址），打开「本地实时调试」，再从正常业务入口发送 `POST /execute`。活跃列表会在响应返回前列出 runId。开启后 API 仅监听 IPv4 回环地址，请直接连接本机服务。

角色表情包的模型输入显示实际提交的 `idea`、`captionRule`，每轮同时显示实际候选提示规则、发往模型的完整 Schema 的 SHA-256 和画面字段的静态类型与长度约束，来源枚举与角色身份不随 Schema 展开。工具参数显示模型传给 `search_memes` 的 `focus`。模型回复仅展开从最终文本提取的 `scene` 或分格 `panels[i].scene`。搜索返回内容、来源与改编材料、推理及凭证不进入该接口。工具返回与校验结果各自标明来源，正式业务输出由原 `POST /execute` 返回。活跃请求保存在 API 内存中，完成或客户端断开后删除。历史与独立 Worker 的轨迹从运行详情读取，既有 Run Record 的业务输入输出仍按其独立配置保存；若要让测试输入也只保留在内存，请设置 `PROCESS_RUN_RECORD_CONTENT=omit`。

「运行记录 → 最近启动的任务」每 3 秒查询近一小时内已开始、尚未记录结束的最近 100 个根运行。首次 Attempt 写入后即可点击 runId，模板详情同时跟踪编译子运行的当前步骤。列表来自 API 与 Worker 共用的活动归档；机器异常中断可能留下缺少结束事件的记录。排队尚未开始的异步任务可用受理时返回的 runId 查询。

在「开发工具 → 业务流程」展开具体版本，即可查看当前发布为该版本声明的 Runtime Skill。目录独立于运行归档，尚无执行记录的版本也会列出。核对历史运行的实际加载情况，应查看该次运行的会话记录。

Skill 目录来自生产 Composition Root 构建 Process 时使用的同一组 Skill 绑定，因此它只会列出本次发布真正装载、且被启用 Process 精确绑定的版本；被 `enabled` 关闭的 Process 不会贡献 Skill。目录只读：安装、更新或移除 Skill 仍是代码评审与发布动作，Skill 目录不提供写入。封面按目录约定读取——在 Skill 快照目录放置 `cover.png`、`cover.jpg`、`cover.jpeg`、`cover.webp` 或 `cover.gif`（按此顺序取第一个非空、不超过 10 MiB 的文件）即可，不需要改 `SKILL.md`，也不影响其 SHA-256 完整性校验。封面在启动时定位、首次请求时读入并常驻内存。

构建工具与框架是 devDependencies，生产镜像用 `--omit=dev` 安装运行时依赖，因此它们不进入运行时容器，只有构建产物进入。

资源路由只提供构建输出 `assets` 目录下的单个文件，文件名按严格模式校验而不是解析为路径，因此请求无法走出构建目录。页面本身按部署的 `CONSOLE_BASE_PATH` 注入 `<base>`，所以改路径不需要重新构建。

提交表单由 `{base}/processes` 返回的 Schema 生成：新增 Process 或改字段不需要改控制台。Console Process Run Client 在首次 POST 前把请求 SHA-256 摘要、幂等键、创建时间和恢复分类写入 tab-scoped `sessionStorage`；收到 `202` 后再保存 `runId` 与公开 Process identity。它不保存业务输入、输出、凭证或隐藏运行配置。响应丢失、可重试 admission 和刷新后的恢复都复用同一 key；未确定或可重试操作只有在操作者点击“明确开始新提交”时才会被替换。accepted 映射不能被新提交覆盖，必须等终态完成或由操作者点击“移除恢复记录”。Storage 读取、写入或清理失败时，Client 返回结构化不可用结果，且在无法完成首次持久化时禁止发送 POST。

页面只调用 Console Process Run Client Interface。该 Module 在运行时校验提交、拒绝和查询响应，向页面公开 accepted/observed 进度，以及 succeeded、failed、结果过期、查询超时、客户端取消、acceptance unknown、可重试 admission、明确拒绝、恢复冲突、恢复存储不可用和协议错误；非 JSON、缺字段、未知状态、不一致的 `runId`，以及跨源或错误资源形状的 `Location` 都不会被页面当成有效 Process Run。刷新后，页面可继续查询已接受的 Run；未确定提交要求操作者重新填写相同输入，Client 以摘要匹配后才允许同 key 重放。

恢复记录按浏览器标签页隔离，只解决同一标签页刷新与单一活动操作，不跨标签共享。可信网关必须保证一个控制台标签页内的 caller session 稳定；切换 caller 前必须先处理或明确移除该标签页的恢复记录，不能把旧 caller 的 uncertain 操作带入新身份。

`{base}/processes` 的字段表由每个 Process Registration 自己的 Zod Schema 推导，因此不会与 `accept` 实际执行的校验漂移。它**不取代** [`docs/api.md`](api.md)：错误语义、计费边界、提交后依赖失败不可自动重试这类约束无法从 Schema 推导，仍以那份文档为准。某个 Schema 无法表示为 JSON Schema 时，该字段被省略而不是让整个目录视图失败。

注意 `retry` 报告的是 Registration 级策略。`crt-interface-image` 在图片调用前对无副作用 Agent 编译的重试发生在 Registration 内部，不计为 Attempt，因此不出现在这里。

启用前必须理解的四件事：

- **控制台没有自带鉴权。** 页面上的提交表单会真实调用 `POST /process-runs`，每次都可能产生图片费用。公网入口必须在 OpenResty 一侧加 Basic Auth 或 `auth_request`；可信网关还必须按异步 Interface 的要求注入 caller 身份。缺少任一层保护时，不得开放提交页面。
- **必须先配置 `PROCESS_RUN_RECORD_DIRECTORY`。** 缺少它时部署环境预检和启动构造都会直接失败，避免上线一个永远空白的页面。
- **提交依赖异步运行角色。** 基础同步 Compose 仍保持 `ASYNC_PROCESS_RUNS_ENABLED=false`；部署方必须先按[异步发布手册](async-process-runs-runbook.md)完成 migration、角色、身份和容量门禁，再开放控制台提交。
- **页面默认查询 300 秒。** 期限从 durable acceptance 后开始。有效 `Retry-After` 限制在 1–30 秒；缺失或无效时使用 1、2、4、8、16、30 秒的有界退避。瞬时 GET transport，以及 `429`、`502`、`504` 和经过验证的 `500`/`503` 服务失败会在期限内恢复；稳定 `401`/`404` 与协议错误立即结束当前等待。查询超时、AbortSignal 或关闭页面只会中止 transport、timer 与 polling，不会请求服务端取消；恢复映射保留，操作者仍可用同一 `runId` 继续查询，终态随后写入 Run Record。

OpenResty 上为控制台加 Basic Auth 的等价配置：

```nginx
location /console {
    auth_basic "pipipi console";
    auth_basic_user_file /etc/nginx/conf.d/console.htpasswd;
    proxy_set_header Host $http_host;
    proxy_pass http://<服务器内网IP>:4300;
}
```

### 控制台网关维护与验收

控制台网关配置由部署平台维护；1Panel 管理的虚拟主机通过其配置入口修改。仓库日常发布只更新应用容器，控制台网关变更单独执行。以下操作会访问生产网关和数据库，配置修改会影响访问控制，应在受控运维会话中执行。

1. 变更前确认活动容器 revision、实际生效的虚拟主机与配置来源，备份本次要修改的配置和认证文件。修改前再次核对配置摘要；存在并发变更时停止并重新核对，避免覆盖平台更新。
2. 为 `CONSOLE_BASE_PATH` 及其子路由配置鉴权，保留已有精确 location 的鉴权、caller 身份头、反代目标和超时。通过 `openresty -t` 或对应网关的配置检查后 reload；检查失败时保留原配置，不激活候选。
3. 分别从网关本机 HTTPS 与公网访问控制台页面、`{base}/processes`、`{base}/stats?hours=1` 和 `{base}/caller-keys`。使用 Basic Auth 时，匿名请求必须返回带 `WWW-Authenticate: Basic` 的 `401`；其他认证方式必须按部署策略拒绝匿名访问，不能把上游错误当成鉴权成功。认证请求必须返回 `200`，并分别核对控制台 HTML、非空 Process catalog JSON、统计 JSON 和密钥接口的认证态势；响应的 `x-pipipi-revision` 必须与活动应用 revision 一致。
4. 使用 PostgreSQL 观测时，在活动 API 容器内执行 `node dist/bin/audit-production-database.js`，确认 TLS、专用数据库和最小权限边界。异步部署同时核对 Process Worker revision、readiness、PostgreSQL 观测和完整输入输出记录配置。备份平台应提供同一数据库的真实备份与恢复记录：备份不超过 24 小时，恢复验证不超过 90 天，剩余保留期不少于 30 天。
5. 保存 revision、配置摘要、检查时间、状态码、备份引用和验收结论，保留 90 天；不保存凭证、响应正文、完整网关配置或原始数据库错误。鉴权、响应契约或版本检查失败时恢复本次变更前的配置及认证文件，重新检查并 reload；回滚后仍失败则关闭控制台公网入口，由运维人员排查。

上述步骤完成前，不开放控制台提交能力。异步角色、迁移及流量晋级继续遵循[异步发布手册](async-process-runs-runbook.md)，网关检查通过不替代这些门禁。

## 构建并检查镜像

Dockerfile 在成品镜像内以非 root 身份、禁网调用 `createProductionSkillBindings`，校验完整 production catalog 的固定 Skill（含可选 `composed-task`）。文件缺失、目录被 `.dockerignore` 过滤或摘要不匹配会直接使构建失败，不等到服务器激活。新增 Runtime Skill 时同步维护 Dockerfile 的复制清单和 `.dockerignore` 的允许清单。

从干净的发布提交构建镜像，并记录生成的镜像摘要：

```bash
docker build --pull -t pi-business-processing-service:rc .
docker image inspect pi-business-processing-service:rc --format '{{.Id}}'
```

发布系统应扫描镜像。推送仓库后，记录 registry 返回的 RepoDigest，并按该摘要部署。运行镜像前检查非 root 身份、生产依赖和 Skill：

```bash
docker run --rm --entrypoint id pi-business-processing-service:rc -u
docker run --rm --entrypoint sh pi-business-processing-service:rc -c \
  'test -f llms.txt && test -f docs/api.md && test -f .pi/skills/minimal-zine-poster-prompt/SKILL.md && test -f .pi/skills/tait-crt-interface-prompt/SKILL.md && test -f .pi/skills/news-image-narrative-monument-prompt/SKILL.md && test -f .pi/skills/news-image-pale-watercolor-prompt/SKILL.md && test -f .pi/skills/news-image-raw-humanism-prompt/SKILL.md && test ! -d node_modules/typescript && test ! -d node_modules/vitest'
```

用生产形状的非秘密配置启动候选镜像。健康检查不得访问模型或 Business Capability：

```bash
docker run --rm -d --name pi-business-processing-rc \
  -p 127.0.0.1:4300:4300 \
  -e CRT_BUSINESS_API_BASE_URL=http://127.0.0.1:4400 \
  -e POSTER_API_TIMEOUT_MS=90000 \
  -e CRT_API_TIMEOUT_MS=180000 \
  -e PROCESS_TIMEOUT_MS=240000 \
  -e HTTP_MAX_REQUEST_BODY_BYTES=262144 \
  -e MAX_CONCURRENT_EXECUTIONS=4 \
  -e ASYNC_PROCESS_RUNS_ENABLED=false \
  pi-business-processing-service:rc

curl --fail --silent http://127.0.0.1:4300/healthz
curl --fail --silent http://127.0.0.1:4300/llms.txt | grep -Fq '# Pipipi Business Process API'
curl --fail --silent http://127.0.0.1:4300/docs/api.md | grep -Fq '# 业务接口文档'
docker stop pi-business-processing-rc
```

## 发布门禁

候选版本必须依次通过以下门禁：

```bash
npm ci
npm run check
npm run typecheck
npm test
npm run build
docker build -t pi-business-processing-service:rc .
```

随后完成环境验收：

1. 从公网直接访问容器地址必须失败。
2. 授权调用方必须能通过 TLS 网关访问 `/healthz`、`/execute` 和 `/internal/eval/execute`；公开 Agent 必须能读取 `/llms.txt` 和 `/docs/api.md`，且两个文档来自同一候选镜像。网关未放行 `/internal/eval/execute` 时会先返回 `401`，请求不会到达应用。
3. 网关请求超时必须长于 `PROCESS_TIMEOUT_MS`。
4. 平台实例并发不得高于应用并发闸门；平台必须设置最大实例数。
5. 日志系统必须收到 Pino 单行 JSON，识别数值 `level`，能按 `runId`、`process`、`status|outcome` 和 `errorCode` 检索，并能按 `attemptNumber + sequence` 还原固定活动时间线；日志中不得出现业务内容、Prompt、Tool 参数、模型消息或内部异常正文。
6. `CRT_BUSINESS_API_BASE_URL` 必须连接内部图片 Business API。
7. `POST /posters` 必须按 `runId` 去重，并验证图片 URL 的访问控制、有效期、媒体类型和尺寸。
8. `POST /crt-images` 必须按 `runId` 去重，并验证资产权限、GPT Image 2 编辑、finalizer、PNG 引用、费用和删除生命周期；生产证据模式必须为 `off`，或有单独批准的数据保留策略。
9. 启用 `NEWS_IMAGE_ACCEPTANCE_ENABLED=true` 后，新闻图片相关候选必须让同一 commit 的三个固定 Process 经真实 Agent、FAL 和 OSS 各成功一次，并验证准确 style、单次图片生成、批准的 OSS 路径和 1600×1200 PNG；未启用时跳过该付费门禁。
10. 若候选版本注入了 Run Record Adapter，必须验证成功和失败记录可按 `runId` 查询，并验证存储故障不影响 `/execute` 结果。

从授权入口检查已部署镜像（只验证健康检查与空输入拒绝契约，不产生费用）：

```bash
STAGING_SERVICE_BASE_URL=https://private-agent.example.internal \
STAGING_AUTHORIZATION='Bearer replace-with-short-lived-token' \
npm run smoke:staging
```

该命令检查健康状态、一次结构化成功结果和一个字段严格受限的 `INVALID_INPUT` 失败响应；它不比较精确文案，也不输出业务内容或认证值。

海报候选还必须运行本地业务验收。它会从产品 `POST /execute` 进入 production catalog，调用真实 Agent、production HTTP Adapter、受控 `POST /posters` Capability 与所选图片 Adapter；配置 OSS 时还会写远端对象。先确认测试主题、凭证、bucket、对象前缀和费用范围：

```bash
npm run accept:poster-business
```

通过后检查报告中的 `POST /execute` HTTP 200、单次 `POST /posters`、`runId` 幂等键、`minimal-zine-poster/v1`、四段 Prompt、六轴 recipe、图片字节、3:5 尺寸和 URL 下载哈希。该命令使用本地受控 Business API，不替代目标部署对 `POST /posters` 容量、权限和 URL 生命周期的验收。

CRT 候选先运行显式 GPT Image 2 edit smoke。它读取本地参考图、产生模型费用并写 `artifacts/`；确认图片不敏感、凭证和费用范围后再运行：

```bash
CRT_SOURCE_IMAGE_FILE=/absolute/path/to/non-sensitive-test-image.png \
npm run smoke:crt-gpt-image
```

该 smoke 不运行 Runtime Skill Agent、production catalog 或 finalizer。随后用一条 FAL 可读取的公网 HTTPS 图片 URL 运行完整业务验收：

```bash
CRT_SOURCE_IMAGE_URL=https://images.example.com/source.png \
IMAGE_PROVIDER=fal \
FAL_KEY=replace-with-local-secret \
npm run accept:crt-business
```

该命令进入产品 `POST /execute`，验证真实 Agent、单次 `POST /crt-images`、`runId` 幂等、FAL GPT Image 2 URL 编辑、确定性 finalizer、目标尺寸与调色板及结果下载。默认 `full` 证据模式按 `runId` 保存模型原始图、最终图和脱敏 manifest；配置 `OBJECT_STORAGE_PROVIDER=aliyun-oss` 后还验证 OSS 输出。

新闻图片候选不需要发布人员在普通提交上手工运行付费命令。默认未设置 `NEWS_IMAGE_ACCEPTANCE_ENABLED` 时，`Production CI/CD` 跳过该 Job 且不阻塞部署。显式设为 `true` 后，workflow 只在相关路径变化时进入受保护的 `news-image-acceptance` Environment；reviewer 确认准确 revision、费用上限、最小权限凭证、bucket 和批准的 host/path prefix 后放行。Job 临时启动当前 commit 的 production Composition 与图片 Business API，从产品 `POST /execute` 依次运行三个准确 Process，并要求三次 FAL 生成、三次 OSS PUT、三个不同 `runId`、固定 style 和可下载的 1600×1200 PNG。证据保留 90 天，只含 revision、Process identity、Run ID、图片摘要/尺寸/字节数、访问判据和费用批准摘要，不含测试新闻、Prompt、图片 URL、签名参数或凭证。启用后失败或未批准时，生产部署保持阻塞。

本地通过仍不满足生产发布门禁。发布前必须按 [`processes/common/crt-interface-image/`](processes/common/crt-interface-image/) 完成来源授权、生产上传的身份与资产安全、生产 `POST /crt-images`、持久化 URL、删除生命周期、九种调色板、四种画幅和人工视觉验收，并按 [CRT 图片证据保留](processes/common/crt-interface-image/evidence-retention.md) 确认生产模式与清理责任。

## 发布与回滚

保留上一版本的镜像摘要。先把少量受控流量切到新 revision，观察 5xx、503、超时、内存、模型配额和下游错误，再逐步增加流量。

出现以下任一情况立即回滚：授权路径不可用、容器端口公开可达、错误响应泄露内部信息、持续 5xx、超时显著增加、模型费用越过预算，或 Business Capability 饱和。回滚时把流量切回上一镜像摘要，停止新 revision，验证旧版本 `/healthz`，并用结构化日志保存受影响的 `runId`。

## 本次不发布

本次 MVP 不增加应用用户系统、RBAC、多租户、数据库、持久化或跨实例执行历史、Run Record 查询接口、通用幂等、队列、自动重试、CORS、生成后自动视觉质检、自动重绘或全量基础设施即代码。CRT 产品请求只提交公网 HTTPS `sourceImageUrl`；FAL 和 OSS 配置由服务端拥有。两个图片流程都有模型费用和图片持久化副作用，必须保持调用权限、`runId` 幂等、并发和费用门禁。

## 照片海报发布检查

统一模型诊断现已复用到极简海报、CRT、新闻图片、内容优化和模板编译。未接入专用分类的失败活动记录未知原因；整体超时和取消诊断记录在 Attempt 终态，控制台优先展示。无需新增环境变量、外部监控服务或模型调用；不得通过采集完整异常来替代固定诊断。字段迁移仍按下一段执行。

异步 Pi 轨迹使用 `016_activity_pi_sessions.mjs` 的可空活动身份和会话列。PostgreSQL 按上述备份与显式迁移流程升级后再切换 API 与 Worker；两者使用同一运行数据库。旧记录保留原有活动信息，JSONL 无需迁移。控制台按 runId 从任务表读取受理、启动和终态时间，步骤事件按执行轮次和序号归并。

照片编译诊断写在 `process_run_activity_finished.diagnostic`，控制台运行详情显示中文原因、排查方向和净化校验路径。按 `runId` 关联；旧活动没有此字段时保持原因未知。PostgreSQL 部署须按既有备份与显式迁移发布流程应用 `014_activity_diagnostics.mjs` 后再切换镜像；普通更新不代跑迁移。JSONL 归档无需迁移。诊断存储失败不改变业务结果，但不能据此宣称归档完整；回滚应用可保留新增可空列。

本批照片海报 Process 尚未部署。发布前核对全部固定 Skill 的 LICENSE/SOURCE，包括摄影剪贴与涂鸦小人的来源授权；镜像预检必须包含新增 Runtime Skill。主 API 与内部图片服务使用同一镜像，`PHOTO_POSTER_API_TIMEOUT_MS` 默认 180000；图片服务需要供应商出站连接和工作目录容量。回滚恢复上一镜像及对应 catalog。真实验收见 [照片海报实验](experiments.md#照片海报业务验收)。

#### 模板解析、母版与模板存储

同步模板请求中最长的是 480 秒的 `template-from-image`，网关超时按上文 `proxy_read_timeout 540s;` 的要求核对；为已下线的 570 秒 `template-from-source` 设置过 600 秒的网关仍有余量，本次下线无需调整。`template-master/v1` 的 Registration 预算为 2400 秒，只经 `/process-runs` 调用，不放进同步网关。网关修改保留原 Basic Auth、调用方身份头、精确 location 与其他路由；语法检查、匿名拒绝和鉴权访问均通过后再 reload。

模板历史步骤查询使用独立只读凭证。将与 Memebuy 配置中心一致的值（32–512 个 Base64 或 URL 安全字符）保存在 GitHub `production` Environment 的 `MEMEBUY_TEMPLATE_DIAGNOSTICS_TOKEN`。常规部署经 SSH 原子写入 API 专用的 `shared/template-diagnostics.env`（0600）；同步和异步模式都只挂到 API。更新凭证后重新部署并用原运行号执行只读验收。

母版改图与商品做同款在内部图片服务复用既有图片网关配置（`OPENAI_IMAGE_*` 优先于 `MODEL_GATEWAY_*`，再兼容 `OPENAI_*`）；仅内部图片服务读取图片专用凭证，启动前须检查整对配置。FAL_KEY 继续服务 CRT 等 FAL 图片通道。模板存储仅在 `OSS_PUBLIC_BASE_URL=https://assets.memebuy.cn` 时装配为公读地址，不改变其他图片业务的访问策略；先核验 bucket/CDN 的公读映射与权限，再允许付费改图。缺少模板存储时母版上传失败，改图模型与单次派发由服务端固定，不由环境或请求覆盖。

异步 Worker 租约不填写时由完整目录推导：当前最长为 `template-master/v1` 的 2400000ms，默认租约 2430000ms；显式 `PROCESS_RUN_CLAIM_LEASE_MS` 必须严格大于该值。

#### 旧模板三阶段链路下线

Memebuy 已于 2026-11-17 下线「生成方案」入口。`template-image-plan/v1`、`template-image-render/v1` 与 `template-from-source/v1,v2,v3` 不再注册，内部 Business API 的 `/template-productions/*` 与 Runtime Skill `template-image-preparer` 同时移除。在途候选直接放弃：不恢复、不对账、不迁移，也不再查询历史 FAL 请求或核对未知提交。

发布前：

1. 确认 Memebuy 已关闭剩余的生图和编译入口（hkai-ai/memebuy_monorepo#1151）。若 Pipipi 先发布，残余调用会因 `PROCESS_NOT_FOUND` 被拒绝，不产生费用。
2. 在 Process Run Store 确认这 5 个 Process 没有未结束的运行。Memebuy 对它们只用同步 `/execute`，预期结果为空：

```sql
SELECT process, version, status, count(*)
FROM process_runs
WHERE process IN ('template-image-plan', 'template-image-render', 'template-from-source')
  AND status IN ('queued', 'running')
GROUP BY process, version, status;
```

发布后按标准流程先在 UAT 核对 `GET /processes`：不再列出上述 5 个版本，`template-from-image/v3` 与 `template-master/v1` 仍在。需要费用的 `template-master` 真实回归单独执行，不混入确定性验证。历史 Run Record 与活动归档留在控制台，保留期内可查看，不补写也不迁移。

`CRT_IMAGE_WORK_DIRECTORY/template-productions`（宿主机为 `REMOTE_PATH/shared/crt-business-api/template-productions`）不再被任何代码读写，但仍含未公开源图、审核图片与批准记录。由运维在生产服务器手动处理，本仓库与 CI 不执行：

1. 新版本发布并通过验收后，以 root 打包备份到与数据库备份同等权限的独立目录（目录 `0700`、文件 `0600`）。不要放进 `shared/db-backups`，避免被 `pipipi-pg-*` 的 14 份保留策略混淆：

```sh
shared=/opt/pipipi/shared # 替换为实际的 REMOTE_PATH/shared
umask 077
mkdir -p "$shared/retired-backups"
tar -C "$shared/crt-business-api" -czf "$shared/retired-backups/template-productions-$(date -u +%Y%m%dT%H%M%SZ).tar.gz" template-productions
sha256sum "$shared"/retired-backups/template-productions-*.tar.gz
```

2. 用 `tar -tzf` 抽查归档可读，记录备份文件名、sha256 与日期。
3. 30 天后删除该备份与原目录 `template-productions`。删除不可恢复；先确认没有新的恢复需求，只删除这两个精确路径，不批量清理 CRT 工作目录的其他子目录。

共享模型网关配置与渠道启用分开迁移：MODEL_GATEWAY 整对同时用于文本与已启用图片主用，API/Worker 和内部 CRT Business API 可读取同一凭证。内部图片服务继续使用 shared/.env，独立图片供应商与 OSS 密钥不得复制到 API/Worker 角色文件。Flare 开关缺省保留旧 image key 启用行为；旧主用部署先设置 `CHARACTER_EMOJI_IMAGE_ENABLED=true` 再移除旧图片 key，Magikaru-only 不开启该开关。通用 OpenAI 图片覆盖优先于共享对，FAL 和 Magikaru 的选择及凭证不变。
