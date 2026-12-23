# Codex 26.1215.9514.0 重试兼容性修复

检查日期：2026-12-22（Asia/Shanghai）。

## 结论

这次 429 已被现有 hook 分类并进入背景重试流程，失败点在模板恢复。目标会话没有本地缓存模板，
hook 通过 `thread/read` 读取模板时没有拿到响应，因此没有发送 `turn/start`。

本机安装的 Codex MSIX 为 `26.1215.9514.0`，内置 CLI 为 `0.179.0`。该版本的
`webview.asar` 分片解码器支持为字符串分配 ID，并用 `string-ref` 重用字符串。项目原有解码器
不支持 `string-end.id` 和 `string-ref`，遇到这类 token 会丢弃整条分片消息。它与本次
`thread/read` 无响应的现象吻合，是目前最有力的根因解释。失败时的原始 RPC 分片没有保存，
无法证明那一条具体回复确实包含 `string-ref`。

## 会话证据

目标 rollout 的终止事件记录为 `response_too_many_failed_attempts`，`http_status_code` 为 429。
也就是说 Codex 自身的请求重试已结束。hook 的 `IPC_CFG` 已经将对应 camelCase 变体
`responseTooManyFailedAttempts` 设为可重试，本次没有漏掉 429 分类。

目标会话 rollout 文件为 `rollout-2026-12-22T15-47-29-01a29cb8-3de4-7fc2-b2ff-f97836b6e9c7.jsonl`。
终止事件时间为 `2026-12-22T14:34:56Z`，即本机时间 `2026-12-22 22:34:56`。本机
`26.1215.9514.0` 安装目录创建时间为当日 `20:40:52`。因此这次失败发生在安装该版本之后。

## 修复

- 解码器保存 `string-end` 中合法且唯一的字符串 ID。
- 解码 `string-ref` 时只允许引用本次传输里已经定义的 ID，并将其作为字符串值还原。
- 对错误 ID、重复 ID、未定义引用及过量引用进行校验。
- `test-runtime.cjs` 的 `thread/read` 模拟响应现在会发出字符串引用。修复前回放在模板读取处失败，
  自动重试数为 0。修复后可继续恢复 rollout 设置，并发送一次 `turn/start`，保留原模型与协作模式。

使用当前 CLI 重新生成 `ErrorNotification.json` 后运行 `node test-protocol.cjs <schema>`，确认
当前协议的 28 个错误变体全部有分类；这进一步排除了错误分类更新遗漏。

## 验证与限制

已运行 `node test-hook.cjs`、`node test-build.cjs`、`node test-runtime.cjs` 和
`node test-protocol.cjs`。并用内置 CLI 重新生成错误 schema，再次运行协议测试，确认 28 个变体
均有分类。另运行了 22 项 Python 测试、GUI 自检和备用补丁自检，全部通过。

源码 hook 版本已更新为 `2026-12-22.codex-26.1215-v1`。已运行中的旧注入实例不会自动替换，
需重新注入本仓库脚本。此报告没有声称对生产 Codex 会话执行真实重试。
