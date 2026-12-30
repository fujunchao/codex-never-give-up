# codex-never-give-up

> **EN:** Unofficial auto-retry for the **OpenAI Codex desktop app** on Windows.
> When a turn dies with `serverOverloaded` ("Selected model is at capacity"), the app
> waits 10s → 30s → 120s → 300s, gives up, and leaves a **Retry** button for you to click.
> This tool retries with configurable limits and intervals — for the conversation you are looking at
> *and* for background conversations, where the app itself cannot retry at all.
> Detection happens on the app-server IPC stream, not by scraping the UI.
> Not affiliated with OpenAI. See [Disclaimer](#免責).

## 当前版本兼容性

`v1.12.0` 改进了[自动压缩后继续工作](#自动压缩后继续工作)。Codex 在原回合内自动压缩并继续工作时，脚本会重新计数，不会重复发送“继续”。仍保留按轮次压缩和服务端 100 轮上限兜底。

脚本版本为 `2026-12-30.codex-26.1218-v7`。原生压缩流程使用 Windows Codex MSIX `26.1218.14179.0` 的内置服务和本地模拟模型进行隔离验证。详见 [v1.12.0 发布说明](docs/releases/v1.12.0.md)和[后台重试兼容性报告](docs/compatibility-26.1218.5643.0.md)。

[下载 v1.12.0 Windows 程序](https://github.com/fujunchao/codex-never-give-up/releases/download/v1.12.0/codex-never-give-up.exe)，从[发布页](https://github.com/fujunchao/codex-never-give-up/releases/tag/v1.12.0)获取校验文件。退出旧启动器，运行新版并点击“重新注入”。已保存的开关和轮次设置会保留。已有调试端口时，源码用户也可在项目目录运行 `python tools/hotswap.py` 热换，无需重启 Codex。

![screenshot](docs/screenshot.png)

---

## 它解決什麼

Codex 桌面版遇到上游過載時，行為是寫死的：

```
第 1 次過載 → 等 10 秒 → 重試
第 2 次     → 等 30 秒
第 3 次     → 等 120 秒
第 4 次     → 等 300 秒
第 5 次     → 放棄，丟一顆「重試」按鈕給你手點
```

renderer bundle 里仍保留 `[10, 30, 120, 300]` 倒计时表，压缩后的变量名随版本变化。
对应 getter 在连续次数超过表长后返回 `null`，停止显示倒计时；新版还受
`capacityErrorRetries` 能力开关影响。这条界面路径与 app-server 自身的重试是两层机制。

更麻煩的是**背景對話**：那個倒數計時器活在 React 元件裡，元件沒掛載就不會跑。
因此，app-server 已结束重试后，没在看的对话不能靠这个界面倒计时继续重试。

這個工具做三件事：

| 層 | 做什麼 |
|---|---|
| 偵測 | 监听 app-server IPC，用 `codexErrorInfo` + `willRetry:false` 判断（当前协议 28 个错误及 2 个旧版错误全部分类，未知类型看消息） |
| 當前對話 | 立刻觸發 app 自己的重試按鈕（走官方路徑，最保險） |
| 背景對話 | 直接送 `turn/start` RPC，不碰 DOM、不切畫面、不影響顯示 |

上限與間隔由設定檔決定，不再吃 app 內建的 4 / 5 / 10 次。

---

## 安裝與使用

### 圖形介面（推薦）

Windows 若沒把 `.pyw` 關聯到 Python，雙擊腳本不會啟動。請雙擊 `run.bat`，或：

```
pythonw codex_retry_gui.pyw
```

按“一键注入”。已有调试端口时直接注入；否则关闭 Codex，再以 Store 套件启动方式
带 `--remote-debugging-port` 重开，注入所有窗口。之后新开的窗口自动补上。全程没有主控台黑框。
检测到旧脚本时显示“需重新注入”及实际版本，成功注入后核对运行中的版本。

首次使用时，“按轮次自动压缩”和“API 用量统计条”均默认开启。切换任一开关后会自动保存并同步到已注入的 Codex 窗口。
成功注入后，程序会在 `%LOCALAPPDATA%\codex-never-give-up\settings.json` 中补齐缺少的设置。已明确关闭的功能会保持关闭，已保存的压缩轮次也会保留。

按轮次自动压缩默认设为 **95 轮**。修改轮次（**1–99 轮**）后仍需点击“保存”。关闭该开关会同时停用脚本的上限兜底和压缩后续跑，Codex 自身的自动压缩仍由 Codex 控制。

找不到 Codex 安裝路徑時按鈕是灰的，不會亂跑。

> 不能直接 `CreateProcess` `WindowsApps\...\ChatGPT.exe`（會 WinError 5 存取被拒，畫面卡在「啟動 Codex」）。
> 必須走 `IApplicationActivationManager`，參數才會進 Chromium。

### 自动压缩后继续工作

一次用户提交可以包含多次模型请求。脚本根据累计用量的增长和去重后的网页搜索次数估算上次压缩以来的模型轮数。开启“按轮次自动压缩”后，长任务按以下三种情况处理。

1. **Codex 先自动压缩**。Codex 根据上下文用量决定何时压缩，并在原回合继续工作。脚本确认压缩完成后重新计数，不另发请求启动工作回合，也不修改 Codex 的全局压缩设置。
2. **达到脚本设定的轮次**。若窗口只通知工具开始，脚本会向本机服务分批核对工具是否结束。工具仍在执行、无法确认结束、等待审批或等待输入时，脚本会暂缓压缩。
3. **收到服务端 100 轮上限错误**。本地估算与服务端计数可能有差异，仍可能先看到上限提示。脚本会尝试发起一次压缩。续跑后没有新进展又触顶时，脚本会停止重复尝试。

按轮次或上限错误发起的压缩会使用独立回合，界面可能短暂显示中断。若完成通知缺少详情，脚本会核对最近一回合的编号、状态和压缩项。确认成功后清零计数，等会话空闲时用一次空输入继续未完成的工作，沿用摘要和会话设置，不重复发送用户消息。任务正常完成、用户主动停止或手动压缩、压缩失败或未确认成功、已有新回合时，脚本不会续跑。请在压缩期间保持窗口和脚本运行。

启动时，脚本会核对达到 100 轮的旧计数。只有确认最近一回合成功压缩且没有新任务时才清除旧计数，不会启动历史任务。重启后检测到旧用量时，会尝试从该会话的本地记录恢复计数。文件超过 16 MB 或不可读时沿用本地计数。用量条可以独立关闭。

更新时先退出旧版启动器，避免旧版将脚本换回去。已开启调试端口时可运行 `pythonw codex_retry_gui.pyw --attach-existing`。该参数只连接已有窗口，未找到窗口时会保留当前应用状态。

### API 用量统计条

在主窗口“按轮次自动压缩”下方，可通过 **API 用量统计条 → 在回答下方显示用量和预估费用** 控制显示。首次使用时默认开启，成功注入后即可使用。关闭时会移除统计条，不影响重试或压缩。

本地回答完成后，统计条显示在复制等操作按钮右侧。悬停可查看请求次数、输入、缓存读写、输出和费用明细。窄窗口会自动换行。下图使用模拟数据展示浅色和深色效果。

<img src="docs/usage-bar.png" width="800" alt="浅色与深色模式下的 API 用量统计条">

- **统计范围**　每条回答单独汇总本轮请求，重复通知只计一次。总 Token 为输入加输出，缓存率为缓存读取量占输入的比例，均速为输出量除以整轮耗时，包含工具等待。
- **计价**　按[官方价格表](https://developers.openai.com/api/docs/pricing/)逐次计算美元估价。支持 GPT-6.3 Astra、GPT-6.2 Astra、GPT-6.2 Sol 的标准、快速和批处理档位，两款 6.2 还支持极速档位。单次输入超过 272,000 Token 时使用长上下文单价。未提供档位时按标准价，缓存写入按 30 分钟估算。工具费、区域加价等未计入，实际费用以账单为准。
- **历史与隐私**　仅在开关开启时监听本地用量通知，按需读取界面中相应会话的本地记录，不额外调用模型，不保存回答正文。最多缓存 500 轮快照。文件超过 16 MB、大小未知或无法读取时，仅使用实时数据。没有用量记录时不展示，数据不完整或费率未知时显示“金额缺失”。
- **独立插件**　主程序可独立工作。若已安装 `api-usage-bar` 0.3.0，成功注入后无需手动切换开关。插件从下一条消息开始读取 `settings.json` 中的 `api_usage_bar_enabled`。只要该字段为布尔值，显示就由主程序管理，插件会停止提示模型重复展示。关闭统计条后插件仍可采集和手动查询。升级插件后如提示钩子发生变化，请在 Codex 设置的“钩子”中审核。

### 命令列

```
python codex-inject.py --force --watch
```

`--force` 允許關閉正在跑的 Codex（Chromium 只在啟動時吃 debug port，沒有別的辦法）。
`--watch` 持續盯新開的視窗。

### 打包成單一 exe

```
pip install pyinstaller
pyinstaller --onefile --noconsole --name "codex-never-give-up" --icon icon.ico ^
            --add-data "codex-retry-hook.js;." --add-data "codex-usage-bar.js;." codex_retry_gui.pyw
python tools/verify-package.py dist/codex-never-give-up.exe --sha256-file dist/SHA256SUMS.txt
```

> Codex 每次重開都要重新注入一次 —— 這是「不修改 app 檔案」換來的代價，
> 好處是 Codex 更新不會把它蓋掉。

### 需求

- Windows，Codex 桌面版（MSIX，`OpenAI.Codex`）
- Python 3.10+，`pip install aiohttp`
- Node.js（只有跑測試需要）

---

## 運作細節

### 偵測訊號

app-server 的通知全部走 renderer 的 `window` `message` 事件，每則都帶 `threadId`：

```json
{"type":"mcp-notification","hostId":"local","method":"error","params":{
  "error":{"message":"Selected model is at capacity. Please try a different model.",
           "codexErrorInfo":"serverOverloaded"},
  "willRetry":false,
  "threadId":"…","turnId":"…"}}
```

`willRetry` 是關鍵：為 `true` 時工具完全不插手，讓 app-server 自己跑完，
不會兩邊搶著重試。只有 `false`（app-server 明說放棄）才接手。

這條通道與 UI 是否掛載無關，所以背景對話一樣偵測得到。

### 背景重送

26.1218 优先使用本地页面已加载的应用服务。下面是兼容旧版的请求格式，调用新版服务时会移除最外层的 `type` 字段。

```js
{ type: 'mcp-request', hostId: 'local', priority: 'critical', source: 'turn',
  retainResponse: true, timeoutMs: 30000, expiresAtMs: <now+30s>,
  request: { id: <uuid>, method: 'turn/start', params: {
    threadId, turnTrigger: 'capacity_retry_manual',
    clientUserMessageId: <uuid>, input: [],
    approvalPolicy: null, approvalsReviewer: null, sandboxPolicy: null,
    permissions: null, model: null, effort: null, outputSchema: null,
    cwd, runtimeWorkspaceRoots, collaborationMode,
    responsesapiClientMetadata, multiAgentMode, summary, personality, serviceTier
  }}}
```

兩件事讓這個做法安全：

1. **`input` 是空陣列。** 重試不重送你的訊息內容 —— app-server 自己有 thread 狀態。
   所以不需要重建任何 prompt。
2. **所有 policy 欄位送 `null`。** 這是 app 自己重試時的實際行為，由 server 從 thread
   既有狀態去解。工具照抄，不會把 `permissions: ":danger-full-access"` 這類東西帶出去。

重试前先读取会话状态，跳过正在运行或禁止直接输入的会话。旧版可从
`codex-message-from-view` 事件捕获本会话的工作目录、协作模式等设置。自 26.1027 起，
该事件已无法可靠提供发出的请求，因此通常要从会话记录文件（rollout）恢复设置。

```
thread/read  → thread.path（rollout jsonl）+ cwd / runtimeWorkspaceRoots
fs/readFile  → { dataBase64 } → 解碼 → 取最後一筆 thread_settings_applied
```

`thread_settings_applied` 是「這一回合實際套用了什麼設定」的權威記錄，裡面有
`cwd` / `runtime_workspace_roots` / `collaboration_mode`（含 developer_instructions）/
`personality` / `service_tier`。只抄這幾個，其餘照舊：policy 欄位全送 `null`、
`input` 一律空陣列。rollout 沒有的欄位（`responsesapiClientMetadata` /
`multiAgentMode` / `summary`）寧缺勿編。

恢复的模板保存在 `localStorage`（最多 50 条，保留 30 天）。重新加载页面后，只有回合 ID 匹配
才能复用。新回合启动时清除旧模板，避免沿用旧模型、计划模式或服务层级。
默认最多尝试恢复 3 次，仍拿不到设置时会记录原因并停止。

### 26.1106：大消息分片导致模板恢复超时

新版 Codex 会把较大的宿主消息拆成 `codex-host-chunked-message-v1` 协议的
`start` / `chunk` / `end` 分片，通过 token 逐步传回对象和长字符串。
因此，小型 `thread/read` 可以正常返回，较大的 `fs/readFile` 结果却不会直接出现在
`window` 消息的 `message.result.dataBase64` 中。

旧脚本只识别完整信封，实际表现为：已经识别 `rateLimitExceeded`，随后连续三次
记录“救模板 fs/readFile 没回应”，最后放弃重试。一次实际故障中的会话文件约
6.26 MB；文件读取接口本身正常，问题在于脚本没有组装收到的分片。

现在错误监听和 RPC 共用分片解码结果，只在完整结束后处理消息。分片确认仍由
Codex 自己发送；乱序、不完整、超限及过期的数据会丢弃。重试模板仍取该会话的
实际设置，保留原模型和协作模式。

`node test-runtime.cjs` 会隔离回放这条真实令牌限流错误，覆盖完整自动重试路径，
并检查旧版完整消息、分片通知、子代理及配额错误。构建 EXE 前也运行此测试。
这项修复首次随 v1.4.0 发布；当前请用 `__codexRetryHook.version` 确认脚本为
`2026-12-30.codex-26.1218-v7`。
已经运行的旧 EXE 包含旧脚本，需要使用重新构建的 EXE；更新仓库源码不会改变旧 EXE。

### 分類靠 i18n key，不靠按鈕文字

`serverOverloaded` / `writerConflict` / `sharedTaskUnavailable` 三種錯誤的按鈕**文字完全一樣**
（都是「重試」），而且倒數狀態下按鈕文字可能是空的。工具從按鈕的 DOM 節點走 React fiber
讀出原始 i18n key 來分類。

---

## 設定

改 `codex-retry-hook.js` 頂端的 `CFG`（`max: Infinity` = 不設上限）：

| 路徑 | 預設上限 | 間隔 |
|---|---|---|
| `localConversation.serverOverloaded.retry` | ∞ | 1s |
| `localConversation.serverOverloaded.retryCountdown` | ∞ | 1s |
| `ipc:serverOverloaded`（背景重送） | ∞ | 1s |
| `ipc:rateLimitExceeded`（背景重送） | ∞ | 1s |
| `ipc:flexUnavailable`（Flex 资源不足） | ∞ | 30s |
| `ipc:responseTooManyFailedAttempts`（背景重送） | ∞ | 1s |
| `ipc:responseStreamConnectionFailed`（背景重送） | ∞ | 1s |
| `ipc:__unknown`（未分類變體的退路） | 5 | 30s |
| `localConversation.writerConflict.retry` | 30 | 2s |
| `localTaskRow.resumeError.retry` | 30 | 2s |
| `localConversation.sharedTaskUnavailable.retry` | 10 | 3s |
| `localConversation.threadHandoff.error.retry` | 10 | 3s |
| `localConversation.retryHistoryLoad` | 10 | 2s |

另有 1500ms **全域間隔**：`gapMs` 是 per-path 的，擋不住「同一次失敗連續長出兩顆不同的鈕」
（實測見過 `retryCountdown` 和 `retry` 相隔 23ms 都被按下，會送出重複的 turn）。

### 刻意不重試的

| 錯誤 | 為什麼 |
|---|---|
| `usageLimitExceeded` / `sessionBudgetExceeded` | 配額/預算用完，重敲沒用，要等重置 |
| `inferenceHookDenied` / `tooManyDenials` | 推理 hook 明确拒绝或拒绝次数过多，需要先处理拒绝原因 |
| `contextWindowExceeded` | context 爆了，重試只是再爆一次 |
| `misalignmentPolicyViolation` / `cyberPolicy` / `bioPolicy` | 政策拒絕，重試無用 |
| `modelNotFound` / `unauthorized` / `badRequest` / `invalidPrompt` / `sandboxError` | 設定或請求本身有錯，重送只會再錯一次 |
| `interrupted` / `activeTurnNotSteerable` / `threadRollbackFailed` | 與「等一下就通」無關，別背著人重跑 |
| `turnRenderError` / `summaryPanelRenderError` | UI 渲染失敗，自動重按會無限空轉 |
| `localTaskRow.resumeConfigError` | 設定檔有錯，同樣空轉 |

理由寫在原始碼裡，免得日後被「順手加回去」。

### 分類表必須完整（26.1103 的教訓）

app-server 的 `CodexErrorInfo` 在 26.1103 有 23 個變體。表裡漏一個，該錯誤就落進
「未分類 → 不動作」——**使用者只看到卡住，工具連一行有用的紀錄都沒有**。這正是 429 曾經失手的樣子：

```
exceeded retry limit, last status: 429 Too Many Requests
  → codex_error_info: { response_too_many_failed_attempts: { http_status_code: 429 } }
  → 舊版 IPC_CFG 沒有 responseTooManyFailedAttempts → 「未分類，不動作」
```

它把 `willRetry` 設成 `false`，也就是 app-server 親口說「我不再試了」—— 那正是本工具該接手的時刻。
現在它走 `ipc:responseTooManyFailedAttempts`（∞、1s）。另外新增 `ipc:__unknown` 退路：未知變體
先看訊息，明確的 429 / 5xx / 限流 / 斷線字眼才試，且最多 5 次、間隔 30 秒（永久性字眼優先，
例如「usage limit」即使含 429 也不試）。

新增變體時三處要一起改：`IPC_CFG`、`ALL_ERROR_VARIANTS`、`test-hook.cjs`（測試會逐一比對，
漏一個就紅燈）。

### 26.1111：新增错误与独立协议校验

`flexUnavailable` 明确按暂时性错误重试，默认无限次、至少间隔 30 秒，保留原来的
`serviceTier`（服务层级）。不会自动切换到可能费用不同的标准服务层级。
`inferenceHookDenied` 和 `tooManyDenials` 明确不重试，即使错误消息包含 429 或 503。
Flex 资源不足的语义参考官方 [Flex processing](https://developers.openai.com/api/docs/guides/flex-processing)。

`test-protocol.cjs` 会读取本机内置 Codex 导出的真实 `ErrorNotification.json` 样本，
确认当前协议中的错误全部分类，并保留旧版变体。
以后更新 Codex 时可传入新导出的协议文件重新检查，避免只比较自己维护的分类表。

GUI、CLI 和热换工具共用版本校验；页面重载时，最新版注册脚本会停止并替换旧实例。
停止后的排队重试与模板恢复不会再发送回合。

### 26.1212：支出上限分类与旧版进程保护

新版协议新增 `apiKeySpendLimitExceeded`、`projectSpendLimitExceeded`、
`organizationSpendLimitExceeded` 和 `gatewaySpendLimitExceeded`。它们明确不自动重试，
避免未知错误的文本判断将支出上限误判为暂时性限流。

GUI 与 CLI 会查询 9333 端口监听进程的可执行文件路径，并与当前注册的 Codex 安装路径比较。
端口仍连接旧版进程或无法确认所属进程时，GUI 会停止注入并提示退出旧窗口。CLI 可用
`--force` 关闭旧版进程并通过当前 AppX 注册信息重新启动。GUI 会定期刷新安装路径，
减少跨版本更新后显示旧路径的情况。
CLI `--watch`、GUI 自动补注入和 `tools/hotswap.py` 也会核对调试端口归属；检测到进程切换
或无法确认时，持续监听会停止，热换会拒绝注入。
GUI 只把已注册 AppX 包的安装路径作为版本基准，包信息查询失败时会停止注入。

### 26.1215：支持分片长字符串引用

本机 Codex `26.1215.9514.0` 的宿主分片解码器支持在 `string-end` 中注册字符串 ID，
并用 `string-ref` 重复引用此前的字符串。旧 hook 会把这类 token 当成未知类型丢弃整条 RPC
响应，随后 `thread/read` 在 RPC 层超时。若该会话没有已缓存模板，重试流程便无法恢复设置，也不会
发送重试请求。

现在解码器会校验并展开字符串引用。`node test-runtime.cjs` 会在模拟的 `thread/read`
响应中实际发送 `string-ref`，并验证 429 错误仍可自动发起一次保留原模型与协作模式的重试。
当时的原始分片没有留存，无法确认那次失败是否由字符串引用引起。详见[26.1215 修复报告](docs/compatibility-26.1215.9514.0.md)。

### 26.1218：后台请求通道与回合确认

在这个版本中，通用 Electron 消息接口会拒绝 `mcp-request`。脚本优先调用桌面应用服务
`appServices.appServer.request`，找不到服务时保留旧版通道。请求一旦发出，就不会换通道再次发送。
收到与请求 ID 匹配且包含新回合 ID 的响应后，后台重试才计入统计。拒绝、超时和投递结果未知会写入日志。
启动确认只代表应用已接受重试，后续模型请求仍可能遇到限流。

### Codex 自己對「裸 429」是零重試（26.1103 實測）

用臨時 `CODEX_HOME` + 本地假上游跑 `codex exec` 得到的實測矩陣（原始取證報告在
`.workbuddy/analysis/2026-11-09-429-server.md`，該目錄不入庫）：

| 上游 | `Retry-After` | `request_max_retries` / `stream_max_retries` | 實際請求數 |
|---|---|---|---|
| 429 | 無 | 預設 | **1**（立刻 `exceeded retry limit`） |
| 429 | 無 | 50 / 50 | **1**（旋鈕完全無效） |
| 429 | `1` | 預設 | 6（1+5，間隔恆 1.00s） |
| 429 | `1` | 預設 / 50 | 持續重試（次數 = `stream_max_retries`，預設 5） |
| 429 | `60` | 預設 | 間隔 59.9998s，**無上限截斷** |
| 429 | `abc`（非法） | 預設 | **1**（視同沒有） |
| 503 / 500 | 無 | 預設 | 30+ / 20+（雙層重試） |

結論：**能不能讓 Codex 自己多試幾次，唯一的外部開關是上游回 `Retry-After`。** 有它，用
`stream_max_retries` 想抬多高都行；沒有它，`request_max_retries` / `stream_max_retries` 對 429
一點作用都沒有。所以「救活後 30–90 秒又被 429 打回」不是 hook 的問題，是上游限流窗口比我們的
重試間隔長 —— 工具側只能靠間隔與上限（`CFG`）硬扛，或去代理層給 429 補一個 `Retry-After`。

另外，`rateLimitExceeded` 與 `responseTooManyFailedAttempts` 都是**終態**變體（都不在
`Retryable{retry_after}` 分支上），差別只是：前者是上游明確的限流語義，後者是 Codex 自己的
重試預算耗盡、並把最後一次的 HTTP 狀態碼放在 `httpStatusCode` 裡。

---

## 執行期查詢

注入後在 DevTools console：

```js
__codexRetryHook.stats()               // 各路徑按了幾次
__codexRetryHook.log()                 // 動作紀錄
__codexRetryHook.autoCompactStatus()   // 自动压缩开关、阈值和各会话估算轮数
__codexRetryHook.threads()             // 目前帶著錯誤狀態的 thread（含背景）
__codexRetryHook.templates()           // 已快取的 per-thread 模板
__codexRetryHook.health()              // 掃描次數 / 頁面可見性（診斷節流）
__codexRetryHook.rpc('thread/read', {threadId})   // 唯讀查 app-server
__codexRetryHook.recoverTemplate(threadId)        // 從 rollout 重建模板（只讀，回傳模板或 null）
__codexRetryHook.retryNow(threadId)               // 立刻對某個 thread 重送一次（走跟自動路徑一樣的邏輯）
__codexRetryHook.setRecovery(false)               // 關掉 rollout 模板救援
__codexRetryHook.setBackgroundSend(false)         // 關掉背景重送
__codexRetryHook.stop()
```

或不用開 DevTools：

```
python tools/check-hook.py     # 安裝狀態、fiber 解析、按鈕普查
python tools/diag-tpl.py       # 模板快取與 log
python tools/health.py 20      # 20 秒內的掃描速率（測背景節流）
python tools/watch-hook.py     # 持續盯，只在動作時輸出一行
python tools/hotswap.py        # 改完 hook 熱換進正在跑的 Codex，不用重開
```

---

## 已量測的事實

**codex CLI 的重試退避沒有上限**（假上游一律回 503，實測間隔，秒）：

```
0.20 → 0.38 → 0.89 → 1.73 → 3.23 → 6.79 → 13.76 → 23.27 → 53.12 → 109.69 → 213.53
```

純翻倍到底。所以把 `stream_max_retries` 設大是**沒有意義的** —— 第 20 次要等十幾個小時。
`config.toml` 只有 `request_max_retries` / `stream_max_retries` / `stream_idle_timeout_ms`
三個旋鈕，間隔不可調、沒有環境變數。這是本工具存在的原因。

**而裸 429（沒有 `Retry-After`）更糟：26.1103 實測是零重試**，一個請求就終態，
上面那張退避表根本用不到（見上一節的實測矩陣）。

重現：`python research/measure429.py 95`

**背景視窗不影響運作。** 視窗最小化後 `document.visibilityState` 變 `hidden`，
掃描速率從 1.7 次/秒降到 1.1 次/秒但持續運作，`MutationObserver` 不受影響。
（在外面用 UI Automation 點按鈕的做法就會受影響 —— 那需要視窗有渲染。）

---

## 目錄

```
codex-retry-hook.js      注入 renderer 的核心（偵測 + 判斷 + 執行）
codex-usage-bar.js       按轮统计、费用估算、历史回填和回答操作栏渲染
codex_retry_gui.pyw      GUI 注入器
codex_hook.py            GUI、CLI、热换工具共用的版本检查与注入
codex-inject.py          命令列注入器
run.bat                  Windows 雙擊啟動（不依賴 .pyw 檔案關聯）
test-hook.cjs            決策核心的測試
test-build.cjs           RPC 組裝與模板落地的測試
test-runtime.cjs         分片消息与自动重试完整流程的回归测试
test-usage.cjs           用量计算、历史回填和开关联动测试
test-transport.cjs       桌面应用服务、请求确认与投递异常的回归测试
test-protocol.cjs        对照真实新版协议检查错误分类覆盖
tests/                  注入版本升级、GUI 与 CLI 持续注入测试、真实协议样本
tools/                   執行期診斷
research/                當初挖出這些協定細節的探針，每支對應一個發現
alternatives/            patch-codex-retry.py：识别倒计时表与 getter，等长修改 app.asar
                         （不需注入，但要管理員權限，且每次 Codex 更新都會被蓋掉）
```

`research/README.md` 說明每支探針發現了什麼。

## 測試

```
node test-hook.cjs
node test-build.cjs
node test-runtime.cjs
node test-usage.cjs
node --experimental-vm-modules test-transport.cjs
node test-protocol.cjs
python -m unittest discover -s tests -p 'test_*.py' -v
python auto_compact_settings.py --selftest
python codex_retry_gui.pyw --selftest
python alternatives/patch-codex-retry.py --selftest
```

其中兩條是安全不變式，改動時務必保持綠燈：`input` 必須是空陣列（絕不重送使用者內容）、
七個 policy 欄位必須是 `null`（不外帶 `permissions`）。

未来版本的协议覆盖检查：`node test-protocol.cjs 路径/ErrorNotification.json`。
安装 Python Playwright 和 Edge 后，可运行 `python tools/test-usage-ui.py --screenshots dist/usage-ui` 检查亮色、暗色、窄屏布局及会话切换。
打包校验会同时检查主脚本版本及两份脚本的完整源码，只忽略 CRLF/LF 行尾差异。发布附带 EXE 的 SHA-256 校验值。

---

## 已知限制

- **Codex 每次重開都要重新注入。**（換來的是 Codex 更新不會蓋掉它）
- 普通错误的背景重送需要該 thread 有模板。压缩后续跑直接沿用已加载会话的设置。26.1027 之後模板只能靠 rollout 重建
  （送出方向的 CustomEvent 已不帶 `mcp-request`），所以需要該對話有 rollout 檔；
  救不到就只記錄不送出。
- `setMinimalFallback(true)` 是給沒模板的舊 thread 用的退路，**預設關閉且未經實測** ——
  它會省略 `collaborationMode`（`thread/read` 讀不到），寧可被 server 拒絕也不編造，
  以免把某個在 Plan mode 的對話偷偷切回 default。
- 只在 Windows / MSIX 版 Codex 上開發與測試。
- 依賴 Codex 的內部 i18n key、RPC method 與 IPC 訊息格式 —— **Codex 改版可能失效**。
  失效時 `tools/check-hook.py` 會顯示解析不到 key，`research/` 裡的探針可以重新對。

## 免責

非官方工具，與 OpenAI 無關，未經其背書。它不修改 Codex 的任何檔案，
只在 renderer 執行期注入腳本並透過 app 自己的 IPC 通道送出 app 自己會送的請求。
自行斟酌使用。MIT License。
