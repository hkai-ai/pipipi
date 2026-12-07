# Maker Studio 工作区问答

`maker-app-studio-turn/v1` 为 Memebuy Studio 创作者执行一轮只读问答。调用方提交回合元数据，Pipipi 回读冻结基线，运行结束后释放文件。公开请求与响应见 [Studio API](../../../api.md#maker-studio-工作区问答)。

## 执行与步骤

1. 使用服务端配置的源站和 Bearer 密钥请求 `GET /maker-studio/turns/{turnId}/workspace`。路径接受 25 位小写 CUID。基线包含 `revision`、文本映射 `files` 与 `assets` 清单。
2. 按 UTF-8 计量实际文件内容。上限为 32 个文件、单文件 128 KiB、合计 512 KiB。每轮 Pi 会话仅能通过 `list_files` 和 `read_file` 访问该内存映射。
3. 工具用固定中文模板生成步骤。向同一路径前缀的 `POST progress` 发送 `{ seq, steps }`，首份快照立即发送，后续按一秒窗口合并。每份都包含此前全部步骤，序号递增，成功回执为 HTTP 204。
4. 模型交付 `{ reply, notes }`，服务端加入工具调用次数、实际模型及版本证据。本阶段未编译，`qaReport.compilePassed` 为 false、`rounds` 为 0。写入、补丁与素材生成由后续票接入。

单次回调超时 10 秒。网络中断、超时和 HTTP 503 最多尝试三次，重发进度复用原快照和序号。401 或 409 结束整轮，即使模型已经生成文字也不会将它作为成功结果交付。回调拒绝重定向。

## 验证与发布

[流程实现](../../../../src/processes/maker-app-studio/registration.ts) 与[确定性用例](../../../../test/maker-app-studio.test.ts)覆盖本地 HTTP 入口、只读工具、进度和回调故障。镜像在非 root、禁网阶段校验固定的 `maker-app-studio-reader@v1` 摘要。当前快照为本票新写；正式发布前按[团队版本管理](../../../runtime-skill-versioning.md)补齐来源标签、提交与目录树记录。

真实验收会调用模型并向 Memebuy 写入进度。需先部署两端回调及共享密钥，再在已授权的 Studio 回合询问“这个应用有哪些文件”，核对实际基线、可见步骤与回复。[启动配置](../../../mvp-release-runbook.md#studio-回合回调)
