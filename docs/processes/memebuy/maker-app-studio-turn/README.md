# Maker Studio 工作区问答与编辑

`maker-app-studio-turn/v1` 从本回合的冻结文件回答问题或修改代码。文件仅在内存中编辑，Memebuy 负责最终应用补丁。[Studio API](../../../api.md#maker-studio-工作区问答与编辑)

## 执行与步骤

1. 使用服务端配置的源站和 Bearer 密钥请求 `GET /maker-studio/turns/{turnId}/workspace`。路径接受 25 位小写 CUID。基线包含 `revision`、文本映射 `files` 与 `assets` 清单。
2. Agent 可列举、读取、写入和删除虚拟文件。可编辑路径包括根清单、已有的根级脚本和样式，以及 `src/` 下的 JS、TS（含 JSX、TSX 与模块扩展名）、CSS、JSON。路径段由字母、数字、下划线、连字符和非首位的点组成，禁止 `node_modules` 目录。清单必须保留应用 slug 和 `vendorVersion: "v1.1.0"`，禁止删除。基线与每次写入均按实际内容检查 32 个文件、单文件 128 KiB、总计 512 KiB 的上限。
3. `compile` 将当时的完整文件映射发送到回合的 `POST compile`，固定 `publishPreview: false`。编译诊断供模型修正。每次 `OK` 才保存送编快照与返回的哈希。每轮最多编译 `min(limits.maxCompiles, 6)` 次，自动补编计入同一额度。
4. 模型交付 `{ reply, notes }`。正常结束时，若当前文件与最后成功快照有差异（从未成功时与基线比较），且还有额度，服务端自动补编一次。服务端仅将最后成功快照相对基线的差异组装为补丁，附带同次哈希。仍有未通过编译的改动时，在 `qaReport.notes` 注明丢弃。无成功快照或成功快照与基线相同时省略补丁和哈希。`rounds` 统计送编次数，`compilePassed` 表示本轮有过成功编译。
5. 工具通过固定中文模板向 `POST progress` 发布步骤全量快照。首份立即发送，后续按一秒窗口合并，序号递增，成功回执为 HTTP 204。

单次回调超时 10 秒。网络中断、超时和 HTTP 503 最多尝试三次，重发进度复用原快照和序号。401 或 409 结束整轮。回调拒绝重定向。

## 验证与发布

[流程实现](../../../../src/processes/maker-app-studio/registration.ts) 和[确定性用例](../../../../test/maker-app-studio.test.ts)覆盖问答、工具保护、编译、收口和回调故障。镜像在非 root、禁网阶段校验固定的 `maker-app-studio-reader@v2` 摘要。正式发布前需按[团队版本管理](../../../runtime-skill-versioning.md)补齐来源标签、提交与目录树记录。

真实验收需部署两端回调及共享密钥。在已授权的 Studio 回合发送“把标题改成红色”，核对可见步骤、补丁内容和编译哈希。此操作调用模型并写入回合进度和编译计数。[启动配置](../../../mvp-release-runbook.md#studio-回合回调)
