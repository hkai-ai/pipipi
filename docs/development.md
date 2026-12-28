# 开发指南

本文面向修改 Business Processing Service 的开发者。它说明本地开发、代码结构、常见改动路径和完成标准；项目范围与术语以 [`../CONTEXT.md`](../CONTEXT.md) 为准，发布操作见 [`mvp-release-runbook.md`](mvp-release-runbook.md)。

## 开发前提

- Node.js 24 或更高版本；
- npm 与仓库中的 `package-lock.json`；
- Direct 路径可访问的 Business Capability；
- 仅在运行 Agent 或真实模型实验时需要模型凭证；
- 仅在运行 PostgreSQL/Redis 集成测试时需要 Docker Compose。

首次安装：

```bash
npm install
cp .env.example .env
```

`.env` 已被 Git 忽略。只在本地填写真实值，不要提交、粘贴到 issue，或写入测试夹具。CI 和可复现验证优先使用 `npm ci`。

Pi 依赖按准确版本升级并同步锁文件。Session 配置边界见 [项目级 Agent 与 Skill](integrating-runtime-skills.md#项目级-agent-与-skill)；[`test/agent-runtime.test.ts`](../test/agent-runtime.test.ts) 用真实 SDK 离线创建 Session，验证本地配置隔离、Tool 白名单与不落盘行为。默认测试不调用真实模型。

### 分支与发布流转

仓库长期维护 `develop` 与 `main` 两个分支：

- `develop`：主力开发分支，对应 UAT 环境。日常开发与功能改动先合入 `develop`，由 [UAT CI/CD](../.github/workflows/uat-ci-cd.yml) 自动构建并部署到 UAT 服务器验证；
- `main`：生产分支，对应生产环境。仅在 `develop` 于 UAT 验证通过后，再将 `develop` 合并到 `main`，触发 [Production CI/CD](../.github/workflows/production-ci-cd.yml) 发布生产。

## 本地开发

只联调 Agent Conversations HTTP 契约时运行单进程文本服务：

```bash
npm run dev:agent
```

该入口只监听 `127.0.0.1:4300`，使用内存 Store、Queue、Worker 和确定性 Scripted Agent（沿用 `design-assistant/v1` 作为调用方契约桩；生产 Agent catalog 当前为空，原设计 Agent 已下线待重新开发）；默认 Bearer Token 是 `pipipi-local-development-token`。可用 `PIPIPI_LOCAL_AGENT_PORT`、`PIPIPI_LOCAL_AGENT_ACCESS_TOKEN` 和 `PIPIPI_LOCAL_AGENT_CALLER_ID` 覆盖本地值。它提供正式的四个 v1 Conversation 路由，但只接受文本；不启动 PostgreSQL、Redis、Dispatcher、Cleaner 或资源服务，不访问模型，不执行 Process Tool，退出后清空所有 Conversation。它不能替代持久化、图片、真实 Agent 或故障恢复验收，也禁止在 `NODE_ENV=production` 下启动。

创建首轮后按 `Location` 轮询：

```bash
curl --fail -X POST http://127.0.0.1:4300/agent-conversations \
  -H 'authorization: Bearer pipipi-local-development-token' \
  -H 'content-type: application/json' \
  -H 'idempotency-key: local-design-001' \
  -d '{
    "agent": { "id": "design-assistant", "version": "v1" },
    "input": { "content": [{ "type": "text", "text": "分析这个版式" }] }
  }'
```

Memebuy 等调用方通过 BFF 把该 Base URL 和 Token 作为本地外部服务配置；浏览器仍不应直连。需要验证 owner 隔离、PostgreSQL 权威状态、BullMQ 恢复、图片和真实 Tool 时，再使用 Agent Conversations Runbook 的完整形状。

终端一启动内部图片 Business API：

```bash
npm run dev:business-api
```

终端二启动服务并监听源码变化：

```bash
npm run dev
```

复制 `.env.example` 后，`CRT_BUSINESS_API_BASE_URL` 指向 `http://127.0.0.1:4400`，服务监听 `4300` 端口。用以下命令确认进程和 `/execute` 链路；空输入在调用模型或图片服务前返回 `400 INVALID_INPUT`，不产生费用：

```bash
curl --fail http://127.0.0.1:4300/healthz

curl -X POST http://127.0.0.1:4300/execute \
  -H 'content-type: application/json' \
  -d '{
    "process": "minimal-zine-poster",
    "version": "v1",
    "input": {}
  }'
```

`constructProcessingService` 是生产启动的唯一 Construction Seam。它在监听端口前完成配置解析、跨字段校验、Adapter 选择和 Application 组装。启动失败时先修正配置，不要把校验移到请求路径。

母版改图与商品做同款在内部图片服务复用 `resolveModelGateway(..., "image")` 与 OpenAI 文件表单编辑 Adapter（`src/business-api/template-image-editor.ts`），固定模型、质量和 PNG，不受 CRT 的 FAL 开关影响；确定性测试见 `test/template-master-service.test.ts` 与 `test/product-remix-service.test.ts`，付费验证须单独执行。

联调极简海报时，内部图片服务提供正式 `POST /posters`，复用现有 FAL 与 OSS 配置；文本编译仍需 Pi 模型凭证。图片服务启动不生图，实际图片请求会产生费用与外部写入。配置说明见 [发布手册](mvp-release-runbook.md)，不付费的完整 HTTP 链路验证见 `test/poster-process.test.ts`。

### 新闻图片内部评测

设置 `INTERNAL_EVAL_ENABLED=true` 后，可调用 `POST /internal/eval/execute`；生产当前已开启。该调用会访问文本模型、图片供应商和对象存储，产生费用和外部写入。该入口保持现有行为，不使用 `/execute` 三档认证；入口访问控制仍由部署网关负责。完整请求、响应和错误契约见[内部新闻图片评测接口](api.md#内部新闻图片评测)。

`EXECUTE_AUTH_MODE` 默认 `open`，可选 `audit`、`required`；`CALLER_AUTH_GATEWAY_FALLBACK` 默认 `true`。required 或关闭回落要求 DATABASE_URL。契约见 [API 认证](api.md#调用方认证)，控制台、CLI 与切换步骤见[同步 Runbook](mvp-release-runbook.md#调用方-api-key-管理与迁移)。内存与 PostgreSQL 共用 `test/support/caller-api-key-contract.ts`，隔离数据库运行 `npm run test:integration:caller-keys`；默认 npm test 不连接数据库。

## 常用命令

日常开发只需要以下入口：

| 命令 | 用途 | 外部影响 |
| --- | --- | --- |
| `npm run dev` | 监听源码并启动同步 API | 请求时访问模型与内部图片服务 |
| `npm run dev:agent` | 单进程启动文本 Agent Conversations 联调 API | 无；进程退出后清空内存数据 |
| `npm run dev:business-api` | 启动共享内部图片 Business API | 请求时调用图片供应商并写入对象存储 |
| `npm run dev:console` | 启动 Vite 控制台 | 需要另行启动 API |
| `npm run dev:phoenix` | 启动本机 [Phoenix trace 控制台](http://127.0.0.1:16006)，就绪后打印地址 | 需要 Docker Compose，首次缺少镜像时联网拉取。SQLite 保存在 Docker 数据卷中，`npm run stop:phoenix` 可停止服务并保留记录。新环境首次启动为空，可通过本机 `/v1/traces` 接收 OTLP/HTTP 数据 |
| `npm run check` | 只读检查格式、lint 和 import 顺序 | 无 |
| `npm run check:fix` | 应用 Biome 格式和安全修复 | 修改工作区 |
| `npm run typecheck` | 检查服务端与控制台 TypeScript | 无 |
| `npm test` | 运行确定性测试 | 无 |
| `npm run test:watch` | 监听并运行 Vitest | 无 |
| `npm run test:integration:agent-postgres` | 验证 Agent Conversation migration、事务、重启、Outbox、删除/过期 fencing 和清理续跑 | 写入专用 `_test` PostgreSQL 数据库 |
| `npm run test:integration:agent-runtime:local` | 在临时 Docker PostgreSQL/Redis 中验证 Agent Turn 发布、重投、Worker 重启和 Queue 重建 | 创建并清理隔离容器与 `_test` 数据库 |
| `npm run test:integration:agent-tools:local` | 在临时 Docker PostgreSQL 中验证 Tool Ledger 重放、预算、fencing 和 after-commit | 创建并清理隔离容器与 `_test` 数据库 |
| `npm run build` | 构建服务端与控制台 | 重建 `dist/` |

控制台只读页面修改后，先运行 `npm run build`，再用 `RUN_CONSOLE_OBSERVATION_BROWSER=1 npx vitest run test/console-observation.browser.test.ts` 验证概览、精确版本下钻、流程版本链接与缺失提示、中文失败悬浮提示、侧栏固定、分页、详情返回、移动端、深色模式和读取失败。该测试使用本地 JSONL 与实际 HTTP Interface，不加载 `.env`、不调用模型，截图输出到 `artifacts/console-iteration/`；需要本机 Chrome，可用 `CHROME_PATH` 指定可执行文件。观测存储变更另用 `ASYNC_INTEGRATION_TEST_SCRIPT=test:integration:observation node --import tsx tools/run-async-integration.ts` 在自动清理的本地 PostgreSQL/Redis 容器中核对两套 Adapter 合同；首次运行可能下载镜像。

修改异步执行、PostgreSQL、Redis、Queue、Webhook、恢复或控制台异步提交时，转到 [异步 Process Run 开发指南](async-process-runs-development.md)。修改或启用交互式 Agent 时同时阅读 [Agent Conversations 设计](agent-conversations-design.md) 与 [发布运维手册](agent-conversations-runbook.md)。真实 Agent、图片、模型、OSS 和已部署环境验证转到 [实验与真实集成](experiments.md)。

`package.json` 是脚本名称的事实来源。开发文档只保留选择依据、危险边界和环境无法表达的约束，不复制完整脚本清单。

## 常见问题

| 现象 | 先检查 | 下一步 |
| --- | --- | --- |
| `npm run dev` 启动失败 | Node.js 版本、`.env` 和启动错误中的配置名 | 对照 [配置规则](#配置规则) 与 `.env.example` |
| `/healthz` 可用但执行失败 | `npm run dev:business-api` 是否运行、`CRT_BUSINESS_API_BASE_URL` 是否指向它 | 用本页的 `/execute` 请求复现 |
| PostgreSQL 或 Redis 测试跳过 | 对应测试 URL 是否设置 | 阅读 [异步开发指南](async-process-runs-development.md) |
| 浏览器验收找不到 Chrome | 本机 Chrome 路径 | 设置 `CHROME_PATH=/absolute/path` |
| 图片或 Agent 验收失败 | 是否明确提供凭证并批准费用和外部写入 | 阅读 [实验与真实集成](experiments.md) |
| 构建通过但部署预检失败 | 是否已构建、目标角色是否完整注入 Secret | 阅读对应发布 Runbook |

## 代码地图

`ops/` 保存由 GitHub Actions 调用的服务器运维脚本，按以下职责维护；低频初始化与晋级门禁不进入日常更新路径。控制台网关由部署平台维护，操作与验收要求见[控制台网关维护与验收](mvp-release-runbook.md#控制台网关维护与验收)。

| 运维职责 | 文件 | 调用入口 |
| --- | --- | --- |
| 日常异步更新与失败回滚 | `update-async-release.sh` | `production-ci-cd.yml` |
| UAT 同步发布 | `deploy-uat-release.sh` | `uat-ci-cd.yml`，仅 `develop` |
| 初始化与前置检查 | `inspect-async-production-prerequisites.sh`、`inspect-production-database-boundary.sh`、`provision-async-production-environments.sh`、`finalize-async-production-environment-evidence.sh`、`validate-production-ssh-target.sh` | 异步前置检查、数据库边界检查与环境准备 Actions |
| 首次部署与阶段晋级 | `deploy-async-internal.sh`、`promote-async-release.sh` | `async-internal-release.yml`、`async-promote-release.yml` |
| 内部 smoke 与停流控制 | `verify-async-internal-release-evidence.sh`、`set-async-internal-smoke-lease.sh`、`set-async-internal-intake.sh`、`collect-async-internal-smoke-evidence.sh` | `async-internal-smoke.yml`；结果供晋级入口核验 |
| 监控与告警规范 | `async-observability.json` | [异步 Runbook](async-process-runs-runbook.md#运维快照dashboard-与日志)与观测配置测试 |

`src/` 按拥有行为的 Module 分组。目录表达代码所有权；Adapter 与其实现的 Interface 保持在同一 Module 内。

| 目录 | Module 职责 |
| --- | --- |
| `src/bin/` | API、CRT Business API、Dispatcher、Worker、Cleaner、Operations、Recovery 和 Availability Monitor 的可执行入口；不放业务规则 |
| `src/app/` | 各可执行角色的 Composition Root、启动配置和后台角色生命周期；只做环境翻译与 Adapter 选择，不拥有可独立测试的行为 |
| `src/api/` | HTTP Application、路由、caller identity、控制台 Process 目录投影和文件控制的异步 intake 开关；不组装业务与基础设施 |
| `src/run-observation/` | 同步与异步 Run 共用的运维观测：Run Record 归档、Attempt 活动归档、统计汇总，以及 JSONL 与 PostgreSQL 两套 Adapter 和 Pino 活动日志 Sink；只供操作者查看，不决定业务状态 |
| `src/release/` | 发布门禁逻辑：异步 internal smoke、付费 CRT 异步 smoke、新闻图片业务验收、smoke 状态审计、生产数据库身份审计和 migration 二次验证；只由 `bin/`、`examples/` 和 CI 调用，不进入请求路径 |
| `src/process-runtime/` | 跨 Business Process 复用的 Registration、Registry、Runner、Attempt、结果和观测治理 |
| `src/agent-runtime/` | 跨 Business Process 复用的 Pi provider 配置、请求级 Session 支撑、无 Tool 与带 Tool 两种 Structured Agent Session、Agent JSON 解析、Installed Skill Catalog 和 Runtime Skill 精确加载 |
| `src/processes/` | production catalog 与生产装配契约，以及按 `poster/`、`crt/`、`news-image/`、`character-emoji/`、`product-remix/`、`template-*`、`composed/` 分组的具体 Business Process；不放通用 Runtime |
| `src/process-runs/` | Async Process Runs，以及按 `store/`、`queue/`、`outbox/`、`worker/`、`recovery/`、`retention/` 和 `ops/` 分组的内部 Module |
| `src/webhooks/` | Webhook Delivery，以及按 `delivery/`、`store/`、`queue/`、`outbox/` 分组的内部 Module |
| `src/availability/` | 一次性 Availability Monitor、HTTP/Redis Probe 和异常 Webhook Notifier |
| `src/network/` | 跨 Adapter 复用的公网地址校验、DNS 解析与 IP-pinned HTTP transport；不拥有业务重试或 payload 语义 |
| `src/business-api/` | CRT Business API、图片编辑与上传（含 `product-remix.ts`）、FAL、finalizer、证据和对象存储 Adapter |
| `migrations/` | 受版本和 advisory lock 管理的 PostgreSQL schema 变化 |
| `test/` | 跨公开 Seam 的确定性行为验证 |
| `examples/` | 本地依赖、真实集成、业务验收和可复现实验 |

关键 Interface 和 Composition Root 位于：

| 路径 | 职责 |
| --- | --- |
| `src/bin/api.ts`、`dispatcher.ts`、`process-worker.ts`、`webhook-worker.ts`、`retention-cleaner.ts` | 分别调用对应 `app/` Composition Root 构造角色服务并监听端口 |
| `src/bin/operations.ts`、`recover.ts`、`availability-monitor.ts` | 分别构造 Operations、Recovery、Availability Monitor 命令，执行一次性运维操作并输出报告 |
| `src/bin/check-deployment-environment.ts` | 校验指定部署角色所需环境变量（及生产环境下的 Runtime Skill 绑定），用于部署前检查 |
| `src/bin/migrate-and-verify.ts` | 通过 node-pg-migrate 执行数据库迁移并验证结果 |
| `src/bin/audit-production-database.ts`、`audit-async-smoke-state.ts` | 连接生产数据库分别采集审计证据、审计异步冒烟测试状态（支持等待投递覆盖完成） |
| `src/bin/crt-business-api.ts` | 校验部署环境后装配 CRT 图像生成、对象存储与证据策略，启动 CRT Business API |
| `src/app/api.ts` | API 配置翻译、校验、Adapter 选择和完整生产组装 |
| `src/app/business-processes.ts` | production Business Process Runtime：向 catalog 中每个 Process 提供共享配置并组装 Runner |
| `src/app/runtime-skills.ts` | 由 production catalog 派生的 Runtime Skill 安装集合、启动完整性校验和精确 Process 绑定 |
| `src/app/run-observation.ts`、`postgres-pool.ts` | 按环境选择 JSONL 或 PostgreSQL 观测 Adapter；从启动环境构造各角色共用的 pg Pool |
| `src/app/process-dispatcher.ts`、`process-worker.ts`、`retention-cleaner.ts` | 各后台角色独立的配置和 Adapter 组装 |
| `src/app/process-recovery.ts`、`async-operations.ts` | 一次性运维命令的资源组装 |
| `src/app/webhook-worker.ts` | Webhook Worker 的 Delivery、Outbox、Queue 和 HTTP Sender 组装 |
| `src/app/availability-monitor.ts` | Availability Monitor 的 Probe、Notifier 与部署配置组装 |
| `src/app/config.ts` | 从启动环境字符串解析端口、正整数、布尔值、连接 URL 等基础配置值并校验合法性 |
| `src/app/deployment-environment.ts` | 按 Role 声明并校验部署所需的环境变量，缺失或生产环境不合规时报错 |
| `src/app/process-run-config.ts` | 解析 Process Runner 所需的数据库、Redis 连接及队列命名配置 |
| `src/app/role.ts` | 为后台 Role 组装健康检查、就绪探测的 HTTP Runtime，并管理其生命周期 |
| `src/release/news-image-acceptance.ts` | 三个新闻图片 Process 的真实 HTTP/OSS 验收、下载限制、PNG 检查和无 URL 证据投影 |
| `src/release/async-internal-smoke.ts`、`paid-async-image-smoke.ts`、`async-smoke-state.ts` | 异步网关 smoke 与回滚验证、受控付费 CRT 异步 smoke，以及 smoke 之后的数据库状态审计 |
| `src/release/production-database-audit.ts`、`migration-verification.ts` | 生产数据库身份、TLS 与最小权限审计；migration 应用后的二次空跑验证 |
| `src/api/process-catalog.ts`、`async-intake.ts` | 从 Registration Schema 推导控制台 Process 目录；文件标记控制的 `POST /process-runs` intake 开关 |
| `src/api/openapi.ts` | 启动时从 `ProcessRegistry` 派生不可变 OpenAPI 3.1.0 公开契约（`/openapi.json`）与单 Process 切片（`/openapi/processes/{process}/{version}.json`），严格隔离内部 Skill 与活动信息 |
| `src/api/application.ts` | 组装 HTTP Server 生命周期，把监听/关闭封装成 Processing Application |
| `src/api/http.ts` | Composition Root：按路由把执行、异步 Process Run、控制台 Run Record 查询分发给各协作者 |
| `src/api/console-contract.ts` | 控制台共享响应与查询类型；前端不导入 HTTP 路由实现 |
| `console/main.tsx`、`overview.tsx`、`runs.tsx`、`timeline.tsx` | 页面装配、概览与异常聚合、记录筛选与详情、活动时间线 |
| `console/tools.tsx`、`routing.ts`、`resource.ts`、`diagnostics.ts` | 既有开发工具、可分享筛选与返回位置、异步读取状态、无正文的排障摘要 |
| `src/api/console-assets.ts` | 从构建产物目录按白名单模式提供控制台文档与静态资源 |
| `src/api/identity.ts`、`src/app/caller-auth.ts` | 唯一 CallerIdentityResolver 接缝：API Key 优先、受控网关回落与启动配置校验 |
| `src/caller-api-keys/`、`src/bin/caller-api-keys.ts` | 密钥存储契约、内存/PostgreSQL Adapter、节流使用观测、审计与 CLI |
| `src/api/public-documents.ts` | 缓存并按固定路径提供随版本发布的只读文档（如 `llms.txt`） |
| `src/run-observation/records.ts`、`activities.ts`、`stats.ts` | Run Record 归档、活动归档与统计汇总的 Interface，以及两套 Adapter 共用的游标、分页上限、净化和聚合规则；`stats.ts` 拥有 `RunObservationSummary` |
| `src/run-observation/jsonl.ts`、`postgres.ts` | 同一组 Interface 的 JSONL Adapter（含按 UTC 日分片的 `day-files.ts` 内部 Seam）与 PostgreSQL Adapter |
| `src/run-observation/pino.ts` | 带脱敏的 Pino 活动日志 Sink |
| `src/process-runtime/registration.ts` | 定义 Process Registration：校验输入输出 Schema、快照化 JSON、声明可用活动与重试策略，产出可执行的 Registration |
| `src/process-runtime/registry.ts` | 按 id/version 索引 Process Registration 集合，提供按身份查找与全量有序列表 |
| `src/process-runtime/runner.ts` | 组合 Registry、Attempt Runner 与 Run Records，校验请求并派发执行，对外提供 execute/evaluate 入口 |
| `src/process-runtime/attempt.ts` | 以超时和外部取消竞速执行单次 Process Attempt，产出 Run Record 并驱动 Attempt 日志 |
| `src/process-runtime/logging.ts` | 定义 Process Run 日志事件结构，创建单次 Attempt 的活动日志并支持多 Sink 合并，日志失败不影响执行结果 |
| `src/process-runtime/records.ts` | 定义 Process Run Record 及其存取接口，提供禁用与内存两种 Adapter，记录失败不影响执行结果 |
| `src/process-runtime/result.ts` | 定义 Process Run 的成功/失败结果类型（`ProcessRunResult`）与公开错误码，提供失败结果构造函数 |
| `src/process-runtime/index.ts` | process-runtime 模块的公开导出入口，收拢 Attempt/Registry/Registration/Runner/Records/日志/结果类型 |
| `src/agent-runtime/catalog.ts`、`pi.ts`、`skills.ts` | 多个流程共用的启动期 Skill 完整性与版本 Catalog、Pi provider 配置和 Runtime Skill 精确加载 |
| `src/agent-runtime/session.ts`、`structured.ts`、`tooled.ts` | 请求级 Pi Session 的共享支撑（选项校验、Skill 注入、模型选择、内存 Session），以及建立在它之上的无 Tool Structured Agent Session 与带 Tool 白名单和调用预算的 Tool-bearing Session；两者共用文本与受控图片附件的传入逻辑 |
| `src/agent-runtime/process-tools.ts` | 受限 Agent 共用的精确 Process Tool allow-list、Schema 推导、稳定子 Run identity、Attempt 执行和净化结果；预算与账本留在调用方 Module |
| `src/agent-conversations/` | Agent Registration/Registry、多轮 Conversation/Turn、owner-scoped 图片 Resource Resolver、准确 Process Tool allow-list、内存/PostgreSQL Tool Ledger、跨 Worker 预算与 after-commit、Pi Interactive Agent、caller 操作级幂等、原子顺序、分页、删除/过期与分批清理、Context Assembly、内存/PostgreSQL Store、Turn Outbox、BullMQ Queue/Worker、Dispatcher、Reconciler 和读取时资源投影 |
| `src/agents/` | 显式 production Agent catalog（当前为空，原 `design-assistant/v1` 已下线）、Conversation 保留期常量与 PostgreSQL 活动 revision 完整性检查 |
| `src/app/agent-conversations.ts`、`agent-turn-dispatcher.ts`、`agent-turn-worker.ts`、`agent-retention-cleaner.ts` | 按默认关闭的部署开关组装 Agent API、Dispatcher/Reconciler、Worker 与 Cleaner，并在 readiness 校验所有依赖 |
| `src/processes/catalog.ts` | 显式 production catalog（`productionCatalog` 数组）和通用 Process Runtime 组装 |
| `src/processes/production.ts` | Process 模块自带的生产装配契约：声明安装的 Runtime Skill、启用条件与依赖的 Member Process，并由 `buildProductionRegistrations` 两阶段构建 |
| `src/processes/<module>/production.ts` | 各 Process 的生产装配：绑定自己的 Skill、Pi Agent 与 HTTP Capability Adapter，并在 `environment` 中声明自己读取的启动变量；新闻图片模块按三个固定风格各导出一项，`composed/` 另声明 `enabled` 与 `members` |
| `src/processes/composed/registration.ts` | `composed-task/v1` 的 Schema、预算、Planner 调用、Step 记账收敛、`result` 来源校验和稳定失败 |
| `src/processes/composed/members.ts`、`tools.ts` | Member Process allow-list；把共享 Process Tool Runtime 投影成 Step Tool，并执行 composed-task 专属预算、串行化与记账 |
| `src/processes/composed/agent.ts`、`agent.pi.ts`、`skills.ts` | 带 Step Tool 的 Planner Agent Port、它复用 Tool-bearing Session 的 Pi 实现，以及 `composed-task-planner` Runtime Skill 绑定 |
| `src/processes/poster/registration.ts` | `minimal-zine-poster/v1` 的 Schema、Prompt 校验、执行顺序和稳定失败 |
| `src/processes/poster/agent.ts`、`agent.pi.ts` | 无 Tool 的 Poster Agent Port 与它的 Pi Prompt 编译实现 |
| `src/processes/poster/capability.ts`、`capability.http.ts` | Poster Rendering Capability Port、图片引用契约与它的生产 HTTP 实现 |
| `src/processes/poster/skills.ts` | `minimal-zine-poster/v1` 绑定的准确 Runtime Skill |
| `src/processes/crt/registration.ts` | `crt-interface-image/v1` 的上传资产引用、Prompt/recipe 校验、顺序和稳定失败 |
| `src/processes/crt/agent.ts`、`agent.pi.ts` | 看不到参考图和资产标识的无 Tool CRT Agent Port 与它的 Pi 实现 |
| `src/processes/crt/capability.ts`、`capability.http.ts` | CRT Rendering Capability Port、PNG 引用契约与它的 `POST /crt-images` 实现 |
| `src/processes/crt/style.ts`、`skills.ts` | 固定调色板、画幅和准确 Runtime Skill 绑定 |
| `src/processes/news-image/registration.ts` | 三个新闻图片 Process 共用的 Registration 工厂：按固定风格选择 Prompt 契约校验规则，编排 Prompt 编译与渲染活动并处理失败 |
| `src/processes/news-image/capability.ts`、`capability.http.ts` | News Image Rendering Capability Port 的图片/生成参数契约，以及它的 `POST /news-images` 生产 HTTP 实现 |
| `src/processes/news-image/agent.ts`、`agent.pi.ts` | 窄 News Image Agent Port，以及它无 Tool 的 Pi Prompt 编译实现 |
| `src/processes/news-image/skills.ts` | 三个新闻图片风格各自绑定的准确 Runtime Skill |
| `test/news-image-process.test.ts` | 三个新闻图片 Process 的输入归一化、固定风格、单次渲染、输出隐藏和稳定失败回归 |
| `test/news-image-business-acceptance.test.ts` | 三个固定 Process 的单次验收、OSS 位置、重定向拒绝和证据净化 |
| `src/process-runs/index.ts` | 异步提交、owner 隔离、caller-scoped idempotency 和公共状态投影 |
| `src/process-runs/dispatcher.ts` | 编排 Outbox 派发与 Run 对账两个周期性循环，统一控制启动、就绪与关闭 |
| `src/process-runs/store/index.ts`、`src/process-runs/store/postgres.ts` | 权威状态转换，以及内存和 PostgreSQL Adapter |
| `src/process-runs/queue/index.ts`、`src/process-runs/queue/bullmq.ts` | 最小 Job Interface，以及内存和 BullMQ Adapter |
| `src/process-runs/queue/observability.ts` | 读取 BullMQ 队列各状态计数与最旧可运行 Job 的堆积时长，生成可观测快照 |
| `src/process-runs/outbox/index.ts`、`postgres.ts` | Process Outbox 的认领/标记已发布/释放接口，及基于 Postgres 行锁的实现 |
| `src/process-runs/outbox/dispatcher.ts` | 从 Outbox 认领消息并投递到队列，成功标记已发布、失败释放认领（Process 与 Webhook Outbox 共用） |
| `src/process-runs/recovery/index.ts`、`src/process-runs/recovery/postgres.ts` | 周期 reconciliation、人工 Queue Recovery，以及恢复候选的 PostgreSQL Adapter |
| `src/process-runs/recovery/command.ts` | 解析 Queue Recovery 命令行参数并驱动 reconciler 分批执行对账/恢复 |
| `src/process-runs/retention/index.ts`、`postgres.ts` | 按批次驱动 Postgres 保留期清理并封装为周期性 Runtime（含游标续跑），及分批清理过期 Run 数据的 Postgres 实现 |
| `src/agent-conversations/retention.ts`、`retention.postgres.ts` | 驱动 Agent Conversation 过期/删除的有界批次、取消与游标续跑，并以 Postgres 短事务冻结或级联清理权威状态 |
| `src/process-runs/worker/index.ts` | 认领并执行单个 Process Run 的 Job，处理成功/失败/重试并落地终态观测记录 |
| `src/process-runs/ops/postgres.ts` | 异步运维快照和 staged release readiness 的 PostgreSQL Adapter |
| `src/process-runs/ops/logging.ts` | 定义异步操作日志的记录类型与安全发送/输出工具函数 |
| `src/webhooks/delivery/http.ts` | 用 Standard Webhooks 签名和目标策略发起签名 HTTP 投递，产出成功/失败结果 |
| `src/webhooks/delivery/signing.ts` | 生成和校验 Standard Webhooks HMAC 签名及 `whsec_` 密钥格式 |
| `src/webhooks/delivery/target-policy.ts` | 基于公网 HTTP 目标策略解析并 Pin 住 Webhook 投递目标地址，拒绝内网/不安全目标 |
| `src/webhooks/delivery/job.ts` | 定义并解析 Webhook Delivery Job 载荷 |
| `src/webhooks/delivery/worker.ts` | Delivery Worker：认领投递、调用 Sender 发送、按重试策略计算退避并重新调度或终结投递 |
| `src/webhooks/delivery/index.ts` | 汇总导出 delivery 目录下的公共类型和工厂函数 |
| `src/webhooks/store/postgres.ts` | Endpoint、Delivery、Attempt 和 replay 的 PostgreSQL Adapter |
| `src/webhooks/store/secret-cipher.ts` | 用 AES-256-GCM 信封加密对 Webhook Endpoint 签名密钥做加解密 |
| `src/webhooks/queue/index.ts` | 定义 Webhook Work Queue/Source 接口，并提供内存实现用于测试 |
| `src/webhooks/queue/bullmq.ts` | 基于 BullMQ 实现 Webhook Work Queue 入队去重和 Delivery Worker 的并发消费与优雅关闭 |
| `src/webhooks/outbox/index.ts`、`postgres.ts` | Webhook 事务 Outbox 的认领/发布/释放接口，及基于 Postgres 行锁的实现 |
| `src/webhooks/runtime.ts` | 编排 Outbox 派发定时器与 Delivery Worker 的启动、就绪检查和优雅关闭 |
| `src/network/public-http.ts` | 公网目标校验、全部 DNS 地址检查、固定 IP 连接和有界响应读取 |
| `src/availability/monitor.ts` | Availability Monitor 的 Interface 定义、Probe 编排与聚合状态判定 |
| `src/availability/http.ts` | 内部与公网 HTTP 服务的 Availability Probe |
| `src/availability/redis.ts` | Redis 的 Availability Probe，检测连接、配置与安全基线 |
| `src/availability/webhook.ts` | 飞书机器人 Webhook 的 Availability Notifier |
| `src/business-api/object-storage.ts`、`aliyun-oss-storage.ts`、`object-storage-config.ts` | 对象存储 Interface（`ObjectStorageCapability`）、阿里云 OSS Adapter 与环境变量装配 |
| `src/business-api/openai-image-generation.ts`、`src/model-gateway.ts` | OpenAI 图片生成/编辑 Adapter 与其 API Key/Base URL 装配 |
| `src/business-api/fal-image-generation.ts`、`image-generation-config.ts` | FAL（GPT Image 2）图片生成/编辑 Adapter，及按 `IMAGE_PROVIDER` 选择 Adapter 的装配 Interface |
| `src/business-api/crt-finalizer.ts`、`crt-evidence.ts` | CRT 图像后处理（像素化/扫描线/调色板渲染）与渲染证据留存 |
| `src/business-api/crt-server.ts` | CRT Business API 本地 HTTP 服务：编排图片编辑/生成、幂等与结果落盘、CRT 终稿与新闻图渲染、对象存储上传与错误归因 |

依赖方向固定为：`bin` 只进入 `app` 与 `release`；`app` 组装 `api`、`processes`、`process-runs`、`webhooks` 和 `run-observation`；`release` 只依赖 `processes` 的公开契约与注入的 HTTP/数据库句柄；`run-observation` 只依赖 `process-runtime` 的稳定 Interface；具体 `processes` 依赖 `process-runtime` 与 `agent-runtime`，`process-runs` 只依赖 `process-runtime` 的稳定 Interface，`api` 只依赖 `process-runtime` 的稳定 Interface 和 `run-observation` 拥有的汇总类型。Runtime Module 不反向引用具体 Business Process，领域与业务 Module 不反向引用 `app` 或 `bin`；Composition Root 负责把它们连接起来。

顶层目录使用明确的领域名，子目录对应实际 Module。父目录已经提供的上下文不在文件名中重复，例如使用 `src/process-runs/store/postgres.ts`，不用 `src/process-runs/store/postgres-process-run-store.ts`；Adapter 文件只保留 `postgres.ts`、`bullmq.ts`、`http.ts` 等技术名称；当同一 Module 内有多个 Port 各带 Adapter 时，用 `<port>.<技术>.ts` 让配对显形，例如 `agent.ts`/`agent.pi.ts` 与 `capability.ts`/`capability.http.ts`。不要新增 `common/`、`shared/`、`utils/` 或横向的 `controllers/services/repositories` 目录。无法明确归属的代码应先重新检查 Module 和 Seam。

完整 Module 关系见 [`process-runtime-design.md`](process-runtime-design.md)。海报与 CRT Business Process 及其受控 HTTP Adapter 已进入 production catalog；供应商专用的 OpenAI Images 与阿里云 OSS Adapter 仍只由 `examples/` 中的显式集成和业务验收使用。各 Process 的独立入口见 [`processes/`](processes/)；CRT 的上传、后处理和完整发布门禁见 [`processes/common/crt-interface-image/`](processes/common/crt-interface-image/)。

## 命名规则

名称应在使用点直接表达角色，并尽可能短。不要把目录、类型和调用链重复拼进同一个标识符。新代码和本次触达的旧代码遵守以下规则；其他旧名在相关 Module 发生修改时逐步整理。

### 利用作用域

- 目录和文件已经表达的领域不在私有名称中重复。`poster/registration.ts` 使用 `RegistrationOptions`，不用 `PosterProcessRegistrationOptions`。
- 跨 Module 导出保留“必要领域词 + 角色”。例如 `PiPosterAgent` 同时说明 Adapter 和角色；`Agent` 太宽，`PiPosterPromptCompilationAgentRuntime` 重复过多。
- 同一文件内优先使用 `mode`、`config`、`inputMaxBytes` 等短名。出现导入冲突时在导入处使用别名，不给所有声明添加前缀。
- 集合使用复数名，布尔值使用 `is`、`has`、`can` 或 `should` 前缀。名称必须描述值，不描述它的历史来源。

### 使用准确动词

| 动词 | 用途 |
| --- | --- |
| `create` | 在内存中创建并返回 Module、Adapter 或值 |
| `load` | 从文件、环境或远端读取数据 |
| `parse` | 校验并转换外部表示，失败时抛出明确错误 |
| `find` | 查询可能不存在的值 |
| `require` | 查询必需值，缺失时失败 |
| `run`、`execute` | 执行业务或运行时行为 |

避免用 `construct`、`handle`、`manage`、`do` 或 `process` 掩盖更具体的动作；领域本身把 `process` 定义为动作时可以保留。Factory 统一使用 `create`，不要只靠 `build`、`make`、`construct` 的细微差别区分相邻函数。

### 控制长度

- 私有或局部名称超过 24 个字符、导出名称超过 32 个字符时必须复核。这个长度是评审触发线，不是硬限制。
- 删除不能帮助当前调用点区分含义的词。若删除后产生歧义，优先调整 Module 或导入别名，再考虑增加限定词。
- 可以使用行业通用缩写：`id`、`url`、`http`、`api`、`json`、`sql`、`db`、`ms`。禁止使用 `mgr`、`cfg`、`proc` 等需要猜测的自造缩写。
- `Options`、`Config`、`Result`、`Adapter` 等后缀只有在表达真实角色时保留。文件内只使用一次的参数类型可以保持私有并命名为 `Options` 或 `RegistrationOptions`。

本次整理提供以下基准：

| 原名称 | 新名称 | 理由 |
| --- | --- | --- |
| `constructBusinessProcessRuntime` | `createProductionRuntime` | 直接说明它创建生产 Runtime |
| `createBusinessProcessRuntime` | `createProcessRuntime` | `Process` 已是仓库共同语言 |
| `acceptedProcessInputPayloadMaxBytes` | `inputMaxBytes` | 私有常量无需重复 Registration 上下文 |

## 设计改动的工作方式

修改代码前先回答四个问题：

1. 哪些调用方需要这项行为？
2. 调用方必须知道哪些 Interface 事实？
3. 现有 Seam 能否隐藏新复杂度？
4. 哪些测试可以只通过该 Interface 证明行为？

优先加深现有 Module：减少调用方必须学习的方法、参数和顺序约束，把变化集中的规则留在 Implementation 内。设想删除该 Module；如果复杂度会重新散落到多个调用方，它提供了 Leverage 和 Locality。若复杂度直接消失，它可能只是浅层转发。

依赖由调用方注入，结果通过返回值表达。只有存在真实替换需求时才增加 Seam；生产 Adapter、受控测试 Adapter 或第二个供应商 Adapter 应共享同一个窄 Interface。不要为假想扩展点提前建立通用 Capability bag。

Interface 是测试面。测试应覆盖公开结果、invariant、错误和副作用，不读取私有 Map，不断言内部 helper 顺序，也不因等价 Implementation 重构而重写。

Process Registration 的 `accept` 解析外部输入一次，返回绑定准确 Process/version 的不可变
JSON-safe snapshot。业务 input payload 默认上限为 262144 UTF-8 bytes，序列化 Process identity
上限为 4096 bytes，完整 snapshot 上限为 266267 bytes。`run` 只执行 accepted input，不重新运行
输入 Schema；成功 output 同样必须是最大 262144 UTF-8 bytes 的 JSON-safe snapshot。同步 Process Runner 连续调用两步；需要延迟执行的内部调用方把 accepted input
持久化后，通过 Process Attempt Runner 传入预先分配的 `runId`。产品调用方不能直接提交或
修改 accepted input。

## 新增 Business Process

流程拓扑和业务语义保留在 TypeScript 中，不使用 JSON 工作流语言。维护者可以把自然语言需求直接交给 Codex；需求输入、判断规则和完整完成标准见 [`authoring-business-processes.md`](authoring-business-processes.md)。

1. 从 [Business Process 场景目录](processes/README.md) 确认 `memene`、`memebuy` 或 `common`，并读取目标场景 README。
2. 新建 `create…Registration` factory，通过 `defineProcessRegistration` 声明固定 `id`、`version`、输入 Schema、输出 Schema、运行活动和 Process Definition。
3. 把该流程获准使用的窄 Business Capability 和稳定策略传给 factory，并由闭包捕获。流程使用 Agent 时，在流程 Module 内定义准确、有序的 Skill 与 Tool 集合；Composition Root 只提供 Adapter 和部署配置。Execution Context 只携带 `runId`、`AbortSignal` 和受控 `runActivity` 等请求级信息。
4. 用 `failProcess` 返回预期的 `AGENT_FAILURE` 或 `DEPENDENCY_FAILURE`。让意外异常继续抛出，由 Process Runner 转换为安全的 `INTERNAL_ERROR`。
5. 在流程 Module 内新建 `production.ts`，用 `defineProductionProcess` 声明 Process id、安装的 Runtime Skill、自己读取的启动变量，以及如何从启动环境和共享 Pi 配置构造 Registration；再把它加入 [`src/processes/catalog.ts`](../src/processes/catalog.ts) 的 `productionCatalog` 数组。每项只代表一个准确 `(id, version)`；Composition Root 不再为单个 Process 增加字段。需要按环境开关发布时声明 `enabled(environment)`；需要运行其他 Process 时用 `members` 声明准确 identity，并从 `context.members` 取得已构造的 Registry 与 Attempt Runner（Member 自身不能再声明 `members`）。单次执行可能超过全局 `PROCESS_TIMEOUT_MS` 的 Process 在 `defineProcessRegistration` 里声明自己的 `timeoutMs`。新 Process 默认复用共享变量（图片 Process 用 `CRT_BUSINESS_API_BASE_URL`，以及 `PROCESS_TIMEOUT_MS` 和 Pi 选择），只有真实部署需要单独调节时才新增专属变量；[`test/production-environment.test.ts`](../test/production-environment.test.ts) 会要求 `environment` 声明与实际读取一致，并且每个声明的变量都出现在 `.env.example` 和 `ops/` 的异步生产环境清单中。
6. 通过 Registration Seam 测试接受、JSON 往返、单次解析、策略和输出。Agent 流程还要验证 Tool 调用次数、下游幂等键和最终结果来源；通过 Process Attempt Runner 测试预分配 `runId`、超时、活动时间线、日志故障隔离与错误净化；通过真实本地 `/execute` 测试产品行为和 HTTP 映射。
7. 创建或更新 `docs/processes/<scenario>/<process-id>/README.md` 和所属场景 README，再更新 README 的当前能力、`CONTEXT.md` 的产品契约，以及受影响的设计或发布文档。

[`src/processes/poster/registration.ts`](../src/processes/poster/registration.ts) 是较小的示例，展示 Agent 编译后再调用 Business Capability 的两阶段流程；[`src/processes/crt/registration.ts`](../src/processes/crt/registration.ts) 展示如何把预上传资产保持为不透明业务字段。新版本必须新建 Registration 并显式加入 catalog；不要加入 `latest`、默认版本、自动发现或回退。

流程需要外部 Skill 时，先按 [`integrating-runtime-skills.md`](integrating-runtime-skills.md) 在开发期解析、审查和固定来源。Process Registration 可以绑定一个或多个随应用发布的本地 Runtime Skill；完整集合必须一起评审。产品请求不接收 Skill 名称、路径或 URL。

## 修改外部依赖

远程协议、供应商 SDK、认证、重试和响应解析属于 Adapter 的 Implementation。Process Definition 只依赖窄 Business Capability Interface，并只看领域结果或净化后的依赖错误。

新增或更换 Adapter 时：

1. 先保持现有 Interface，确认新需求确实属于同一业务能力。
2. 在 Adapter 内完成超时、取消、响应 Schema 和供应商错误转换。
3. 用受控本地 server 或 fake Adapter 验证，不在默认测试中访问真实远端。
4. 只在 Startup Construction 或明确的 composition root 选择生产 Adapter。
5. 若新供应商迫使调用方理解其专有概念，重新检查 Seam 是否放错位置。

## 追踪 Process Run 活动

Production Composition Root 默认通过 Pino Adapter 把 Process Attempt 与活动日志写成 newline-delimited JSON。Process author 在 Registration 中声明固定活动，并用 Execution Context 包住有业务意义、可能耗时或失败的操作：

```ts
return defineProcessRegistration({
  id: "example-processing",
  version: "v1",
  inputSchema,
  outputSchema,
  activities: ["policy_loading", "content_processing"],
  execute: async (input, context) => {
    const policy = await context.runActivity("policy_loading", () => loadPolicy());
    return context.runActivity("content_processing", () => process(input, policy));
  },
});
```

活动名必须是最多 64 个字符的小写 snake case，列表最多 32 项且不能重复。名称必须由代码固定，不能拼接 input、资产标识、URL、供应商响应或其他运行时内容。`runActivity` 自动记录 start/finish、`succeeded|failed|cancelled` 和耗时；Attempt finish 记录 `succeeded|failed|timed_out|cancelled` 与可选公开错误码。异步 Worker 传入持久化 Attempt number，同步执行固定为 1。

按 `runId` 筛选日志，再按 `attemptNumber` 和 `sequence` 排序即可还原执行时间线。`sequence` 只在单个 Attempt 内递增；跨 Attempt、实例或 Process Run 不承诺全局顺序。Pino 添加数值 `level`、`pid`、`hostname`、`service`、`module` 和 `msg`；事件自己的 ISO `timestamp` 是唯一时间字段。started 与成功 finish 使用 `info`，失败或取消使用 `warn`，以 `INTERNAL_ERROR` 结束的失败 Attempt 使用 `error`。

`PROCESS_RUN_LOG_LEVEL` 控制 Pino 阈值，默认 `info`，可设为 `fatal|error|warn|info|debug|trace|silent`。设为 `warn` 时只输出失败、取消和超时；设为 `silent` 时关闭 Process Run 活动日志。日志 sink、Pino destination 或时钟失败不会改变 Process Result。日志不保存 accepted input、output、Prompt、Tool 参数、模型消息、隐藏推理、Secret、远端正文或内部异常消息。Pino redaction 是敏感字段名的兜底保护，不能替代 `ProcessRunLogRecord` 的源头白名单。

运行活动日志是 best-effort 观测，不是权威 Process Event、状态库、Run Record 或产品查询 Interface。需要可靠状态与结果时，异步调用方仍查询 owner-scoped `GET /process-runs/{runId}`；需要业务审计时，应设计独立的授权、持久化和保留策略。

## 接入 Run Record

默认生产构造使用 disabled 实现，只输出结构化 Attempt 与活动日志。开发或单实例测试可以注入有容量上限的内存实现：

```ts
import { createProcessingApplication } from "./src/api/application.js";
import { createProcessExecutor } from "./src/processes/catalog.js";
import { createInMemoryProcessRunRecords } from "./src/process-runtime/records.js";

const runRecords = createInMemoryProcessRunRecords({ maxRecords: 100 });
const executor = createProcessExecutor({
  registrations: [posterRegistration],
  runRecords,
});
const application = createProcessingApplication({ executor });

const record = await runRecords.find(runId);
```

内存记录按写入顺序淘汰，进程重启后丢失，也不在实例间共享。生产持久化应实现 `ProcessRunRecordAdapter`，再通过 `createProcessRunRecords({ adapter })` 接入数据库或可观测平台；Adapter 写入失败不能改变 Process Run 结果。

默认内容策略为 `omit`。只有完成数据授权、租户隔离、脱敏和保留期限评审后，才设置 `content: "accepted-input-and-output"`。该策略只接收已被 Registration 接受的输入和成功输出，不保存无效请求、Prompt、Tool 过程、模型消息或隐藏推理。

Run Record 是运行排障数据，不是聊天历史。产品聊天记录应由业务数据库按用户与会话保存，并把 `runId` 作为关联键。若要公开 Run Record 查询，先设计调用方认证、租户隔离和内容访问策略。

## 配置规则

[`.env.example`](../.env.example) 是配置键的可复制清单；解析函数和测试约束精确默认值与组合规则。

部署预检必须在 `npm run build` 后、每个角色自己的环境变量和 Secret 已注入时运行：

```bash
npm run check:deployment-env -- api
```

可选角色为 `api`、`crt-business-api`、`process-dispatcher`、`process-worker`、`webhook-worker`、`retention-cleaner`、`async-operations` 和 `process-recovery`。命令检查该角色无默认值的必填项，空字符串和纯空白都视为缺失；Agent 角色和 CRT Business API 还检查各自供应商凭证名称。命令不会连接 PostgreSQL、Redis、模型、OSS 或 Business Capability，也不会输出配置值。每个 Construction Root 会在创建 Adapter 前重复基础检查，再由原有解析器校验 URL、数值、枚举和跨字段约束。

- 新增配置时同时更新 `.env.example`、启动构造测试和相关文档。
- 只把稳定运行策略放入环境配置。Process 拓扑、Schema 和业务语义留在代码中。
- 成组配置在启动时一起校验。例如 `PI_PROVIDER` 与 `PI_MODEL` 必须同时设置。
- 异步功能关闭时忽略数据库和网关专用配置；启用后缺少任一必需值都在监听前失败。
- 海报、CRT 等 Agent-backed Process 始终使用 Agent，因此共享的 Pi provider、model 和 API mode 须有效。
- `POSTER_API_TIMEOUT_MS` 只控制受控 `POST /posters` Adapter，默认 `90000`；Process 总超时仍由 `PROCESS_TIMEOUT_MS` 治理。
- `CRT_API_TIMEOUT_MS` 只控制受控 `POST /crt-images` Adapter，默认 `180000`。受控发布必须让 `PROCESS_TIMEOUT_MS` 长于它，平台请求超时再长于 Process 总超时。
- `IMAGE_PROVIDER=openai|fal` 选择真实图片集成 Adapter，默认 `openai`。OpenAI Adapter 优先选择完整 `OPENAI_IMAGE_API_KEY` 与 `OPENAI_IMAGE_BASE_URL` 图片覆盖；无覆盖时使用共享 `MODEL_GATEWAY_*`，再兼容 `OPENAI_*`。旧图片覆盖仅 key 时使用官方默认地址，不拼接其他组的地址；仅 base 缺 key 时失败。FAL Adapter 只读取服务端 `FAL_KEY`，并固定调用 GPT Image 2 生成与编辑 endpoint。
- 全部文本 Agent、表情包构思与搜梗统一使用 `MODEL_GATEWAY_API_KEY`、`MODEL_GATEWAY_BASE_URL`；新配置全缺省时才依次成对回退旧 `TEXT_MODEL_*`、`CHARACTER_EMOJI_*`、`OPENAI_*`。表情包由专用 DeepSeek 4.1 Flash Pi Agent 按模式加载固定 Skill，通过 DeepSeek Responses 搜梗 Tool 编译方案；构思与修正不再读取 `CHARACTER_EMOJI_PLANNER_API_KEY`、`CHARACTER_EMOJI_PLANNER_BASE_URL`，已部署角色文件可以保留但不生效；参数及来源核验见 [Character Emoji](processes/common/character-emoji/README.md)。生图由 `character-emoji-image.ts` 装配 Flare 参考 Memebuy 通过 multipart image[] 提交内存中的角色参考图，保留输入顺序；Magikaru 保持 URL 直传。配置备用时主用最多180秒，总预算300秒，主备观测均保留；Magikaru 保存受理回执后只轮询原 Job。v4 主用派发后结果未知时，Worker 按原运行查询内部成品或已保存回执。模型选择固定在服务端，产品请求仍只包含角色和业务创意。
- `INTERNAL_EVAL_ENABLED=true` 挂载 `POST /internal/eval/execute`。该入口仅接受三个新闻图片 Process，复用正式 Executor、Registration、Agent 和图片 Capability，在同一次成功执行中返回实际 Prompt、文本模型与非敏感图片参数。响应使用 `no-store`，诊断内容不进入正式输出、日志或 Run Record；生产 Compose 当前开启，不受 `/execute` 三档认证影响，访问控制仍由部署网关负责。
- `CRT_IMAGE_EVIDENCE_MODE=off|metadata|full` 控制 `crt-interface-image/v1` 的服务端证据副本。产品请求不能覆盖它；本地完整验收默认 `full`，生产 `POST /crt-images` 必须默认 `off`。
- `CRT_IMAGE_EVIDENCE_DIRECTORY` 只在 `metadata` 或 `full` 时使用。完整字段、敏感数据边界和清理责任见 [`crt-interface-image` 的证据保留说明](processes/common/crt-interface-image/evidence-retention.md)。
- `PI_POSTER_SKILL_DIRECTORY` 与 `PI_CRT_SKILL_DIRECTORY` 分别覆盖一个固定绑定，不改变 Skill 名称、集合或顺序。
- `.env.example` 把 `PROCESS_TIMEOUT_MS` 设为 `240000`，用于同时容纳 CRT edit 和 finalizer 的受控发布形状；未设置变量时，代码默认值仍为 `30000`。
- Secret 只由本地 `.env` 或部署平台注入。日志和错误响应不得包含凭证、Base URL、远端正文或模型错误。

`defineProcessRegistration` 的 `outputMaxBytes` 是服务端构造选项，默认 262,144 字节，上限 28,000,000；`maker-app-studio-turn/v1` 为已编译补丁和答复预留 1,048,576 字节输出。不得让产品请求覆盖该预算。新增大输出同时检查 HTTP、持久化、调用方加密交接与列表加载；完整目录 Worker 租约须超过最长 Process。

## 测试策略

按风险从窄到宽验证：

1. 在改动附近运行单个测试文件，例如 `npm test -- test/process-runtime.test.ts`。
2. 运行 `npm run check`、`npm run typecheck` 和 `npm test`。
3. 修改构建、入口或发布资源时运行 `npm run build`；修改镜像时再构建 Docker image。
4. 只有确定性验证通过后，才运行需要凭证、网络或费用的 smoke。

测试职责保持清晰：

- Startup Construction 测试配置解析、跨字段拒绝和完整生产组装。
- Process Runtime 测试 Registration、Registry、Process Attempt Runner 和同步 Runner 的 Interface invariant。
- HTTP Adapter 测试传输错误、容量、状态码和请求级结构化日志；Process Attempt Runner 测试运行活动日志。
- Application 测试 server 生命周期，不了解具体 Business Process。
- Process Registration 测试流程 Schema、获准依赖、策略和错误契约。
- Adapter 测试协议与错误转换；默认使用本地受控依赖。

修复缺陷时先增加能跨正确 Seam 复现问题的测试。若只能穿透 Interface 才能验证，先重新检查 Module 形状。

## 完成标准

一项开发改动完成时应满足：

- Interface 比改动前更清楚，或至少没有把 Implementation 知识推给调用方；
- 预期失败有稳定错误码，意外失败不会泄露内部消息；
- 确定性测试覆盖成功、拒绝和关键 invariant；
- `npm run check`、`npm run typecheck`、`npm test` 和受影响的构建检查通过；
- 配置样例、项目说明、设计文档和 Runbook 与代码保持一致；
- 不含 `.env`、真实业务内容、签名 URL、模型过程或其他敏感产物。

## 跨年举牌慢拍

[本地安装与验收](processes/memebuy/new-year-gif/README.md)复用加载动图的 Python 环境，无需加载分割权重或安装系统字体。生产入口从图片网关读取凭证，图片编辑和本地渲染共用当前任务的取消信号。

## 加载中动图

[本地安装与验收](processes/memebuy/loading-gif/README.md)使用固定的 YOLO11s-seg 和独立 Python 环境。`node --import tsx examples/loading-gif.ts <照片路径>` 通过本地两个 HTTP 服务执行，文件代替下载与 OSS，产物保存在 `artifacts/loading-gif/`。常规测试使用内存里的动态 GIF，不下载权重。

## 照片海报实现

统一错误分类位于 `src/agent-runtime/diagnostics.ts`，照片目录的旧诊断转发入口已删除，实验脚本也直接使用共用 Interface。公共错误、净化词表和工具选择见 [统一诊断](process-runtime-design.md#统一诊断与工具选择)。新增模型活动直接复用共用模块，不再各写一组错误正则或统一吞成空异常。

Pi Adapter 保留会话、请求和响应阶段，`runActivity` 的可选诊断函数只返回固定分类，不改变调用预算；诊断或归档失败不覆盖原业务结果。诊断回归见 `test/agent-diagnostics.test.ts` 与 `test/photo-poster-diagnostics.test.ts`，覆盖跨 Process 分类、HTTP、文件回读、控制台投影、取消和 Sink 异步拒绝。

`src/processes/photo-poster/` 统一拥有照片海报风格的精确 Registration、单文件 Skill、编译 Agent 和 HTTP Capability；`style.ts` 是固定顺序与身份的唯一来源。`production.ts` 声明各项生产装配及启动变量，`agent.pi.ts` 和 `capability.http.ts` 实现对应接口。图片阶段复用现有 FAL 和 OSS Adapter，内部路由为 `POST /photo-posters`。参考图 URL 直传图片供应商；旅行抽象的档案字样由 `src/business-api/photo-poster.ts` 绘制，`source-photo.ts` 仅供验收下载参考图。

照片 URL 和用户文字均不交给文本 Agent；URL 只用于图片编辑，文字由 Registration 追加为待印刷内容。不能把新增风格做成请求可选 Skill 路径。验证入口见 [实验](experiments.md#照片海报业务验收)。

`photo-fashion-manga/v1` 复用同一链路；`fashion-manga.ts` 拥有逐项文案默认值、空字符串删除与字段角色、分行配色；字形、取景与字图关系由 Runtime Skill 拥有，服务端不重复追加视觉限制，Skill 不重复具体示例文案。准确契约见 [API 文档](api.md#日式时装漫画文案)。

照片海报的原图只作参考输入。正式成品为完整风格化画布，禁止把验收用原图对照拼进产品输出；对应约束已写入 AGENTS.md。

图片转模板保留完整来源业务规则，内部执行“生成分析与草稿 → 独立看图复核并返回必要补丁 → 程序投影与完整校验”。正常两次模型调用；仅首轮 JSON 或候选结构无法读取时允许一次重新编译，最多三次，不追加模型复核。公开 Gallery v2 草稿合同保持不变。实现与边界见 [图片转模板](processes/memebuy/template-from-image/README.md)。

模板可用服务端启动变量 `TEMPLATE_MODEL` 独立指定模型（印花拆解 v3 在 OpenAI 下默认 `gpt-6.1-terra`，其余模板与历史母版 v1 未设置时沿用 `PI_MODEL`）；商品做同款（`product-remix/v1`）使用独立的 `PRODUCT_REMIX_MODEL`，未设置时沿用 `PI_MODEL`。两者均复用共享供应商与凭证，互不干扰。
异步部署的 API、Process Worker 环境预检允许这两个变量，角色环境生成脚本将它们从共享配置传入这两个角色。模板解析时限为 480 秒，`template-master/v2` 为 360 秒；完整目录当前最长的是 `template-master/v1` 的 2400 秒。未显式配置租约时，Worker 按已启用目录的最长时限加 30 秒计算，显式租约必须严格大于最长时限。

`manga-panels/v1` 复用照片海报链路；`manga-panels.ts` 拥有严格输入与两个固定预设，解析后的约束同时用于 Agent 编译及最终图片指令。分镜允许三个重绘画格，不沿用其他风格的禁止分屏指令；不改变其他风格默认文字行为。

`memory-checklist-photo-poster/v1` 与 `risograph-album/v1` 复用同一 Registration。画幅在 `style.ts`：记忆清单为 1200×1600 且上半保留原片，唱片封面为 1200×1200。两者不接收用户文字，固定文案写在服务端画幅指令里。其他风格仍禁止原图区域，并保持 1200×1600。

## 角色表情包实现

表情包构思 Skill 在团队 Skills 仓库生成并发布，Pipipi 按[版本管理规则](runtime-skill-versioning.md)同步。专用 Pi Adapter 移除专用网关不支持的 OpenAI prompt-cache 参数，模型与 HTTP 重试均受本次 Registration 预算限制。

角色表情包的本地梗库在 `src/processes/character-emoji/memes.ts` 维护，`materials.ts` 按角色和题材挑选最多8张短卡并投影给首轮 Agent，不增加选材模型调用。库更新同步版本与研究依据；角色背景、可选素材和公开 scene 各自拥有一份事实。内部 `adaptation.entryIds` 最多绑定两条本次提供的本地或联网材料，来源投影与失败原创规则见[专题](processes/common/character-emoji/README.md#本地梗素材)。

角色表情包通过 search-policy.ts 保守识别明确检索或近期事实要求，默认不注册搜索工具；获准后在同一个 Pi 会话中完成搜梗、构思及提交前自检，不启动独立复核。搜索一次最多返回两个候选；首轮判断与构思共用 low 推理预算，修正为 none，均由 Registration 拥有。失败分类经 EmojiFailure 保留到 Registration 的净化诊断，失败诊断只记录 runId、阶段、固定错误码、HTTP 状态和耗时；请求级观测补充搜索结果、兜底原因及主模型调用与修正次数；诊断 Sink 失败不影响业务结果。结构、来源和业务规则由程序校验；JSON格式、可定位结构及配字错误共用一次修正机会；不再以通用禁词拦截台词。场景辅助文字与默认风格的取舍见角色表情包专题。修正保留原会话历史并关闭搜索，返回相同 Schema 的完整候选；可读取候选只允许改变报错字段，其他字段逐值冻结；JSON不可读时仅要求修复格式并重交，程序重新检查完整合同，无法证明逐字段冻结。搜索独立上限与有界材料投影见专题。相关回归见 `test/character-emoji-comic-repair.test.ts` 与 `test/character-emoji-submission.test.ts`。

表情包 Pi 内部候选直接使用公开方案的创作字段，删除额外景别、焦点和道具状态层；构图、视觉笑点及连续性由 Agent 编写，v2 布局、阅读顺序及各格 frame 由 Agent 创作，`scene.ts` 仅生成编号。来源 ID 在初稿和修正后均绑定同次检索，缺原生引用的资料只作未核验灵感，背景条目不作为社区行为来源。修改源规则须重建公共及单图/漫画模式 Skill 快照与摘要，并运行生成器 `--check`；失败样本留在验收资料，不追加剧情禁例。

### 角色表情包 v2 场景合同

单图和漫画每格只有一份 `scene`，以动作、作用对象和可见结果组织构图，核心因果不能仅靠台词或旁白解释；角色列表只登记身份和标识；page 与 frame 只描述画格几何。关键行为或可辨认痕迹留在 scene，adaptation 根据已写画面归纳，同次自检检查手脚占用、支撑和道具接触。不要重新增加同一事实的动作表、构图总结或跨格状态副本。运行时保留结构、来源和准确文字校验；语义质量使用固定材料对照验收，不用结构通过代替画面正确。源规则在 `src/processes/character-emoji/scene-prompt.ts`，公开合同在 `scene.ts`；修改后运行 Skill 生成器并核对摘要。

模板 v3 的新接口与旧接口复用执行治理，版本由 Registration 固定，不接受请求覆盖。跨仓库 Schema 构建、合同验证及付费验收命令见 [视觉归属升级](processes/memebuy/template-from-image/visual-ownership-v3.md)。

模板 Process v3 使用独立拆解编译器与固定规则，交付运行语义 V4，旧 v1/v2 保持原 Skill 和 Schema。生产安装按 Process ID 汇总各版规则，构造 Registration 时按其声明精确选择名称、版本与摘要，缺失即启动失败；不得把不同版本规则混入同一 Agent。来源重建、两端验收与发布次序见 [印花拆解候选](processes/memebuy/template-from-image/print-design-v4.md)。
