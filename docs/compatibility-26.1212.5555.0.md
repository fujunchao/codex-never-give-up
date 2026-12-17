# Codex 26.1212.5555.0 兼容性检查

检查日期：2026-12-17（北京时间）。仓库基线：`v1.5.0`。

## 结论

已补齐当前协议中新增的支出上限错误，并修复启动器复用旧 Codex 进程的问题。
现有 `turn/start` 请求可通过当前 app-server schema 校验。当前安装包没有开放项目使用的
9333 调试端口，因此本次未执行运行中 renderer 的端到端注入，也未触发真实模型请求。

## 检查对象

| 项目 | 实际值 |
|---|---|
| Windows MSIX 包 | `OpenAI.Codex_26.1212.5555.0_x64__2p2nqsd0c76g0` |
| 包版本 | `26.1212.5555.0` |
| 内置 Codex CLI | `codex-cli 0.178.0-alpha.5` |
| 修复后的脚本版本 | `2026-12-17.codex-26.1212-v1` |
| 当前错误协议变体 | 28 |
| hook 显式分类数 | 30，包含两个旧版变体 |
| 发布版本 | `v1.6.0` |

安装包版本取自当前用户的 AppX 注册信息，内置 CLI 版本由同一安装目录中的
`app\resources\codex.exe --version` 得到。

## 协议检查

使用当前安装包导出协议：

```powershell
& $codexExe app-server generate-json-schema --experimental --out $schemaDir
node test-protocol.cjs "$schemaDir\v2\ErrorNotification.json"
```

26.1212 协议新增以下四种错误：

- `apiKeySpendLimitExceeded`
- `projectSpendLimitExceeded`
- `organizationSpendLimitExceeded`
- `gatewaySpendLimitExceeded`

四类均明确不自动重试。即使错误消息包含 429 或 503，也不会走未知错误的文本猜测逻辑。
这些分类与其他终态错误一样没有背景重试配置。

协议 fixture 保存在 `tests/fixtures/codex-26.1212-error-notification.json`。
`test-protocol.cjs` 核对真实 schema 中的 28 个变体全部有分类，同时继续保留
`invalidPrompt` 和 `interrupted` 两个旧版变体。

项目生成的 `turn/start` 参数通过当前 `TurnStartParams.json` 校验。
当前与先前协议的 `ThreadReadParams`、`FsReadFileParams` 必填字段及参数字段一致。

## 启动器旧实例保护

GUI、CLI、CLI `--watch` 与 `tools/hotswap.py` 会查询 9333 监听端口所属进程的可执行文件路径，
并与当前注册的 `OpenAI.Codex` 安装路径比较。

- 路径一致时，复用当前 Codex 页面。
- 路径属于旧安装时，GUI 停止注入并提示退出旧版窗口。CLI 默认拒绝继续，使用 `--force`
  时会先关闭 Codex 进程，再通过当前 AppX 注册信息重新启动。
- 无法确认端口所属进程时，GUI 和 CLI 都会停止注入，避免把脚本发给来源不明的窗口。
- GUI 定期刷新已注册安装路径，手动注入前也会强制刷新，避免跨越应用更新后保留旧路径。
- GUI 只采用已注册 AppX 包的安装路径作为版本基准，查询失败时不再猜测 WindowsApps 目录。
- GUI 自动补注入、CLI 持续监听新窗口与热换入口也会检查进程归属，防止监控期间 Codex
  进程切换后继续注入。

Python 回归测试覆盖旧路径、当前路径、路径未知、旧窗口拒绝注入、GUI 自动补注入拦截、
热换拦截以及 CLI `--force` 重启至当前包的选择逻辑。测试使用隔离进程与模拟接口，
没有关闭本机 Codex。

## 当前安装包静态检查

当前 `webview.asar` 中仍能找到以下集成标识：

- `sendMessageFromView` 与 `codex-message-from-view`
- `codex-host-chunked-message-v1`
- `serverOverloaded.retry` 与 `capacityErrorRetries`

这证明目标字符串仍存在于当前 renderer bundle，不构成 renderer 实际运行行为的端到端证明。

本机 9333 端口当前未监听，未重启 Codex，也未使用 CDP 注入。因此运行中页面的实际 hook
版本、React 按钮识别和后台重试行为仍待有调试端口的会话验证。本次也未触发真实故障后的
生产重试。

## 自动化验证

本次执行的验证命令：

```powershell
node test-hook.cjs
node test-build.cjs
node test-runtime.cjs
node test-protocol.cjs
python -m unittest discover -s tests -p 'test_*.py' -v
python codex_retry_gui.pyw --selftest
python alternatives/patch-codex-retry.py --selftest
```

22 项 Python 测试与所有 Node、GUI 和备用补丁自检通过。EXE 构建、内嵌源码校验和打包程序
自检也已在本机通过，发布流水线会再次执行。
