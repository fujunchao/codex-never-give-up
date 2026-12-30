/* Codex 桌面版 — 對話內重試按鈕的單一入口。
 *
 * 凡是會在對話裡長出重試按鈕的狀態，一律換成「按鈕已被按下」的行為。
 * 上限與間隔全部由下面的 CFG 決定，不再吃 app 內建的 4 次 / 5 次 / 10 次。
 *
 * 分類靠 React fiber 上的 i18n key，不靠按鈕文字 —
 * serverOverloaded / writerConflict / sharedTaskUnavailable 三者的按鈕
 * 文字都是「重試」，靠文字無法分辨。
 */
(() => {
  if (typeof window !== "undefined" && window.__codexRetryHook) return; // 已安裝過

  // max: Infinity = 不設上限。gapMs = 同一條路徑兩次自動按之間至少隔多久。
  const CFG = {
    // 429 / 伺服器過載 —— 就是你要的那條，無限重送
    "localConversation.serverOverloaded.retry": { max: Infinity, gapMs: 1000 },
    "localConversation.serverOverloaded.retryCountdown": {
      max: Infinity,
      gapMs: 1000,
    },
    // 其他確實是暫時性的，給有限次數
    "localConversation.writerConflict.retry": { max: 30, gapMs: 2000 },
    "localConversation.sharedTaskUnavailable.retry": { max: 10, gapMs: 3000 },
    "localConversation.threadHandoff.error.retry": { max: 10, gapMs: 3000 },
    "localConversation.retryHistoryLoad": { max: 10, gapMs: 2000 },
    "localTaskRow.resumeError.retry": { max: 30, gapMs: 2000 },
    "localTaskRow.resumeLiveWriterError": { max: 30, gapMs: 2000 },
    // 背景重送（直接送 RPC，不經 DOM）的上限，key 是 'ipc:' + codexErrorInfo
    "ipc:serverOverloaded": { max: Infinity, gapMs: 1000 },
    "ipc:internalServerError": { max: Infinity, gapMs: 2000 },
    "ipc:httpConnectionFailed": { max: Infinity, gapMs: 1000 },
    "ipc:responseStreamDisconnected": { max: Infinity, gapMs: 1000 },
    // Azure/OpenAI 的 token rate limit（TPM，分鐘級窗口）→ codexErrorInfo: rateLimitExceeded。
    // 實錄自 rollout-…-01a0ffba….jsonl 的 task_complete error。和 usageLimitExceeded（帳號配額，
    // 等重置）不同，這種分鐘級限流等一下就通，值得無限重試。反正無限重試，間隔與過載同為 1s。
    "ipc:rateLimitExceeded": { max: Infinity, gapMs: 1000 },
    // Flex 资源暂时不足：保留服务层级，每次重试至少间隔 30 秒。
    "ipc:flexUnavailable": { max: Infinity, gapMs: 30000 },
    // 26.1103 起 429 不會直接變成 rateLimitExceeded，而是先被 Codex 自己退避重試到
    // 「exceeded retry limit, last status: 429 Too Many Requests」才以
    // responseTooManyFailedAttempts 終止（實錄 rollout-…-01a1bf8e….jsonl）。
    "ipc:responseTooManyFailedAttempts": { max: Infinity, gapMs: 1000 },
    "ipc:responseStreamConnectionFailed": { max: Infinity, gapMs: 1000 },
    // 未分類的新變體：靠訊息判斷是暫時性錯誤時走這條，有上限（5 次、間隔 30s），
    // 免得對真正的永久錯誤無限空轉 —— 但至少不會靜默停手。
    "ipc:__unknown": { max: 5, gapMs: 30000 },

    // 故意不自動按，理由寫在這裡免得以後有人手癢加回去：
    //   localConversation.usageLimit.retry            配額用完，重按只是空敲，等重置才有用
    //   localConversation.turnRenderError.retry       UI 渲染失敗，重按會無限空轉
    //   localConversation.summaryPanelRenderError.retry  同上
    //   localTaskRow.resumeConfigError                config.toml 有錯，重按會無限空轉
  };

  // IPC 層的錯誤分類：app-server 的 error 通知直接給 codexErrorInfo，
  // 比按鈕的 i18n key 精確（按鈕文字三種錯誤都是「重試」）。
  // 只有 willRetry:false 才是我們該接手的時機 —— app-server 自己說它放棄了。
  //
  // 這張表必須覆蓋 CodexErrorInfo 的全部變體。26.1103 新增了
  // responseTooManyFailedAttempts（Codex 自己退避重試到超過上限的終態，例如
  // 「exceeded retry limit, last status: 429 Too Many Requests」），舊版表沒有它，
  // 於是 429 只記一行「未分類，不動作」——工具就在最該出手的地方靜默失效。
  // 当前覆盖 26.1218 内置 0.180.0-alpha.5 导出协议的 28 个显式变体，
  // 并保留旧版 invalidPrompt / interrupted，合计 30 个。
  // test-protocol.cjs 用真实协议样本核对，避免只比较两张自己维护的表。
  // wire 上是 camelCase（rollout 裡才是 snake_case）。新增變體時三處要一起改：
  // 這張表、ALL_ERROR_VARIANTS、test-hook.cjs 的終態清單。
  const IPC_CFG = {
    // —— 可重試：暫時性，等一下就通 ——
    serverOverloaded: { retry: true, gapMs: 1000, note: "伺服器/模型滿載" },
    rateLimitExceeded: { retry: true, gapMs: 1000, note: "TPM/速率限流（分鐘級窗口，等一下就通）" },
    flexUnavailable: { retry: true, gapMs: 30000, note: "Flex 资源暂时不足，保留原服务层级" },
    // 本工具存在的理由：Codex 自己重試 >10 分鐘（實測 1068 秒、TTFT 367 秒）後
    // 丟出這個終態並把 willRetry 設 false —— 它放棄了，輪到我們接手。
    responseTooManyFailedAttempts: {
      retry: true,
      gapMs: 1000,
      note: "Codex 內部重試用完（最後一次多半還是 429/5xx）",
    },
    internalServerError: { retry: true, gapMs: 2000, note: "上游 5xx" },
    httpConnectionFailed: { retry: true, gapMs: 1000, note: "連線失敗" },
    responseStreamConnectionFailed: {
      retry: true,
      gapMs: 1000,
      note: "串流建立失敗（26.1103 才出現的名字）",
    },
    responseStreamDisconnected: { retry: true, gapMs: 1000, note: "串流中斷" },
    // other 是 catch-all：看訊息決定（429 / 5xx / 限流字眼才試），見 shouldRetryByMessage
    other: { retry: "auto", note: "未說明的錯誤，依訊息判斷" },

    // —— 刻意不重試：重按只是空轉或燒配額，理由寫在這裡免得以後有人手癢加回去 ——
    contextWindowExceeded: { retry: false, note: "context 爆了，重試無用" },
    sessionBudgetExceeded: { retry: false, note: "本次會話的預算用完，等新會話" },
    usageLimitExceeded: { retry: false, note: "配額用完，等重置才有用" },
    apiKeySpendLimitExceeded: { retry: false, note: "API key 支出上限已達，不自動重試" },
    projectSpendLimitExceeded: { retry: false, note: "Project 支出上限已達，不自動重試" },
    organizationSpendLimitExceeded: { retry: false, note: "Organization 支出上限已達，不自動重試" },
    gatewaySpendLimitExceeded: { retry: false, note: "Gateway 支出上限已達，不自動重試" },
    modelNotFound: { retry: false, note: "模型不存在或沒權限，要改設定" },
    policyCapacityUnavailable: { retry: false, note: "帳號層級的政策容量不足" },
    inferenceHookDenied: { retry: false, note: "工作区推理 hook 明确拒绝请求" },
    tooManyDenials: { retry: false, note: "拒绝次数过多，需要处理拒绝原因" },
    cyberPolicy: { retry: false, note: "安全政策拒絕" },
    bioPolicy: { retry: false, note: "安全政策拒絕" },
    misalignmentPolicyViolation: { retry: false, note: "政策拒絕，重試無用" },
    unauthorized: { retry: false, note: "認證失效，要用戶重新登入" },
    badRequest: { retry: false, note: "請求本身有問題，重送只會再錯一次" },
    invalidPrompt: { retry: false, note: "輸入被拒，重送無用" },
    sandboxError: { retry: false, note: "沙箱環境問題，重試無用" },
    activeTurnNotSteerable: { retry: false, note: "該 turn 不允許 steer，與重試無關" },
    threadRollbackFailed: { retry: false, note: "thread 回滾失敗" },
    interrupted: { retry: false, note: "用戶主動中斷，不要背著人重跑" },
  };

  // 当前协议与旧版变体的兼容清单；真实协议另由独立样本验证。
  const ALL_ERROR_VARIANTS = [
    "contextWindowExceeded",
    "sessionBudgetExceeded",
    "usageLimitExceeded",
    "apiKeySpendLimitExceeded",
    "projectSpendLimitExceeded",
    "organizationSpendLimitExceeded",
    "gatewaySpendLimitExceeded",
    "rateLimitExceeded",
    "flexUnavailable",
    "serverOverloaded",
    "modelNotFound",
    "policyCapacityUnavailable",
    "inferenceHookDenied",
    "tooManyDenials",
    "cyberPolicy",
    "bioPolicy",
    "misalignmentPolicyViolation",
    "httpConnectionFailed",
    "responseStreamConnectionFailed",
    "internalServerError",
    "unauthorized",
    "badRequest",
    "invalidPrompt",
    "sandboxError",
    "responseStreamDisconnected",
    "responseTooManyFailedAttempts",
    "activeTurnNotSteerable",
    "threadRollbackFailed",
    "interrupted",
    "other",
  ];

  /* ---------- 未分類變體的退路 ----------
   * Codex 每次更新都可能加新變體（26.1103 就加了兩個），而「未分類 → 不動作」
   * 是最糟的失敗方式：使用者只看到卡住，工具什麼都沒說。所以未知變體先看訊息：
   * 明確的 429 / 5xx / 限流 / 斷線字眼才試，而且走有上限的 'ipc:__unknown'
   * （5 次，間隔 30 秒），絕不無限空轉。永久性字眼優先，避免把配額錯誤當限流。
   */
  const TRANSIENT_RE =
    /\b(429|500|502|503|504|rate[ _-]?limit|too many requests|overloaded|at capacity|temporarily unavailable|time[ _-]?out|timed out|connection (reset|refused|closed)|econnreset|etimedout|network error)\b/i;
  const PERMANENT_RE =
    /\b(usage limit|quota|context window|context length|token budget|max(imum)? tokens|policy|unauthori[sz]ed|forbidden|invalid|not found|sandbox|compaction)\b/i;

  // 純函式：未分類錯誤的訊息到底該不該重試（永久性字眼優先）
  function shouldRetryByMessage(msg) {
    const s = String(msg || "");
    if (PERMANENT_RE.test(s)) return { retry: false, why: "訊息像永久性錯誤" };
    if (TRANSIENT_RE.test(s)) return { retry: true, why: "訊息是明確的暫時性訊號" };
    return { retry: false, why: "訊息沒有暫時性訊號" };
  }

  // 純函式：把「錯誤變體 + 訊息」變成「要不要重試、走哪條 CFG 路徑、理由」。
  // 這三件事以前散在 onIpc 的 if/else 裡，未分類變體直接落進「不動作」，
  // 使用者只看到卡住 —— 現在未分類會看訊息，最多試 'ipc:__unknown' 的上限次數。
  // why 不含變體名（呼叫端統一用 'ipc <kind>: <why>' 組字，免得同一個名字印兩次）。
  function decideRetry(cfg, kind, state) {
    const msg = (state && state.msg) || "";
    if (!cfg) {
      const guess = shouldRetryByMessage(msg);
      if (guess.retry)
        return {
          retry: true,
          cfgKey: "ipc:__unknown",
          why: `未分類變體，但${guess.why}`,
        };
      return { retry: false, why: `未分類變體，${guess.why}，不動作` };
    }
    if (cfg.retry === "auto") {
      const guess = shouldRetryByMessage(msg);
      if (guess.retry)
        return { retry: true, cfgKey: "ipc:__unknown", why: guess.why };
      return { retry: false, why: `${guess.why}，不動作` };
    }
    if (!cfg.retry) return { retry: false, why: `${cfg.note}，刻意不重試` };
    return { retry: true, cfgKey: "ipc:" + kind, why: cfg.note };
  }

  // 背景重送用的常數 —— 全部來自實錄的真實 turn/start，不是推測。
  // 錄到的重試把所有 policy 欄位送 null（app-server 會從 thread 既有狀態解），
  // 所以照抄這個行為，不去複製 permissions/sandboxPolicy 這類東西。
  const RETRY_TRIGGER = "capacity_retry_manual";
  const NULL_FIELDS = [
    "approvalPolicy",
    "approvalsReviewer",
    "sandboxPolicy",
    "permissions",
    "model",
    "effort",
    "outputSchema",
  ];
  // per-thread，必須從該 thread 自己送過的 turn/start 抄
  const TEMPLATE_FIELDS = [
    "cwd",
    "runtimeWorkspaceRoots",
    "collaborationMode",
    "responsesapiClientMetadata",
    "multiAgentMode",
    "summary",
    "personality",
    "serviceTier",
  ];
  let backgroundSend = true;

  const IDLE_RESET_MS = 60_000; // 一條路徑安靜這麼久就把它的次數歸零（等於「這回合成功了」）
  // 全域間隔：gapMs 是 per-key 的，擋不住「同一次失敗連續長出兩顆不同的鈕」。
  // 實測過 retryCountdown 和 retry 相隔 23ms 都被按下 —— 那會送出重複的 turn。
  const GLOBAL_GAP_MS = 1500;
  const KEY_RE = /^[a-z][A-Za-z0-9]*(\.[A-Za-z0-9]+)+$/;

  /* ---------- 組出背景重送請求（純函式，可單獨測試） ---------- */
  function buildRetryRequest(threadId, tpl, uuid, now) {
    if (!threadId) throw new Error("no threadId");
    if (!tpl) throw new Error("no template for thread");
    const params = {
      threadId,
      turnTrigger: RETRY_TRIGGER,
      clientUserMessageId: uuid(),
      input: [],
    };
    for (const k of NULL_FIELDS) params[k] = null;
    for (const k of TEMPLATE_FIELDS) if (k in tpl) params[k] = tpl[k];
    return {
      type: "mcp-request",
      hostId: tpl.hostId || "local",
      retainResponse: true,
      priority: "critical",
      source: "turn",
      timeoutMs: 30000,
      expiresAtMs: now() + 30000,
      request: { id: uuid(), method: "turn/start", params },
    };
  }

  // 沒有模板時的退路：只放「thread/read 真的讀到的欄位」，缺的一律省略。
  // 特別是 collaborationMode —— 讀不到就不送，寧可被 app-server 拒絕（會記在 log），
  // 也不要編一個 {mode:'default'} 把人家的 Plan mode 偷偷切掉。
  function buildMinimalRetryRequest(threadId, threadInfo, uuid, now) {
    if (!threadId) throw new Error("no threadId");
    if (!threadInfo) throw new Error("no threadInfo");
    const params = {
      threadId,
      turnTrigger: RETRY_TRIGGER,
      clientUserMessageId: uuid(),
      input: [],
    };
    for (const k of NULL_FIELDS) params[k] = null;
    if (threadInfo.cwd) params.cwd = threadInfo.cwd;
    return {
      type: "mcp-request",
      hostId: "local",
      retainResponse: true,
      priority: "critical",
      source: "turn",
      timeoutMs: 30000,
      expiresAtMs: now() + 30000,
      request: { id: uuid(), method: "turn/start", params },
      _minimal: true,
    };
  }

  // 模板要能活過熱換 / app 重開 / 頁面重載 —— 不然最需要它的時候剛好沒有。
  const TPL_KEY = "codexRetryHook.templates.v1";
  const TPL_MAX = 50;
  const TPL_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 天
  const TPL_MAX_BYTES = 200_000; // localStorage 別塞爆

  // 首次使用默认每 95 轮自动压缩。已保存的关闭状态和自定义轮次优先。
  // rounds 是最近一次压缩后的模型轮数估计值，允许 1 到 99。
  const AUTO_COMPACT_KEY = "codexRetryHook.autoCompact.v1";
  const AUTO_COMPACT_DEFAULT_ROUNDS = 95;
  function normalizeAutoCompactSettings(value) {
    const source = value && typeof value === "object" ? value : {};
    const enabled = source.enabled !== false;
    const rounds = Number.isInteger(source.rounds) && source.rounds >= 1 && source.rounds <= 99
      ? source.rounds : AUTO_COMPACT_DEFAULT_ROUNDS;
    return { enabled, rounds };
  }

  function isSessionTurnLimitError(error) {
    if (!error || typeof error !== "object") return false;
    if ([error.code, error.type, normKind(error.codexErrorInfo)]
        .some(value => typeof value === "string" && /^session_?turn_?limit_?exceeded$/i.test(value))) return true;
    const message = typeof error.message === "string" ? error.message : "";
    return /session[_ ]turn[_ ]limit[_ ]exceeded|reached\s+100\s+model\s+turns|当前会话模型已回复\s*100\s*轮，达到上限/i.test(message);
  }

  // 一次用户提交可能包含多次模型请求。额度刷新会重发同一个累计值。
  function compactTotal(usage) {
    const n = usage?.totalTokens ?? usage?.total_tokens ??
      ((usage?.inputTokens ?? usage?.input_tokens) + (usage?.outputTokens ?? usage?.output_tokens));
    return Number.isSafeInteger(n) && n > 0 ? n : 0;
  }

  // 只保留最近一次成功压缩后的累计值和搜索编号，不把消息写入本地存储。
  function compactHistory(text, threadId) {
    const totals = new Set(), searches = new Set();
    let matched = false, last = 0, baseline = 0;
    for (const line of text.split("\n")) {
      if (!/"type"\s*:\s*"(?:session_meta|event_msg|compacted)"/.test(line.slice(0, 160))) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      const p = event.payload;
      if (event.type === "session_meta") {
        if (p?.id !== threadId) return null;
        matched = true;
      } else if (event.type === "compacted") {
        baseline = last;
        totals.clear();
        searches.clear();
      } else if (p?.type === "token_count") {
        const n = compactTotal(p.info?.total_token_usage);
        if (n > last) totals.add(n);
        last = Math.max(last, n);
      } else if (p?.type === "item_completed" && p.item?.type === "WebSearch" && p.item.id) {
        searches.add(p.item.id);
      }
    }
    return matched ? { totals, searches, last, baseline } : null;
  }

  // 純函式：留最近的、丟過期的、超量就砍舊的
  function pruneTemplates(entries, nowMs, max, ttlMs) {
    return entries
      .filter(([, v]) => v && typeof v.at === "number" && nowMs - v.at < ttlMs)
      .sort((a, b) => b[1].at - a[1].at)
      .slice(0, max);
  }

  /* ---------- 模板救援：從 rollout 的 thread_settings_applied 重建 ----------
   * 26.1027 之後 mcp-request 不再經過 codex-message-from-view 這條 CustomEvent，
   * 改成直接呼叫 electronBridge.sendMessageFromView（asar 裡 dispatchMessage 仍在，
   * 但實測整段 turn 只看到 view-focused / persisted-atom-update / log-message /
   * dynamic-tools-for-thread-start-response，一則 mcp-request 都沒有）→ 送出方向的
   * 抓取永久靜默失效、模板快取停更，背景重送就永遠「無模板可抄」。
   * 改用 app-server 自己寫在 rollout 裡的 thread_settings_applied —— 那是
   * 「這一回合實際套用了什麼設定」的權威記錄。
   *
   *   thread/read  -> thread.path（rollout jsonl 路徑）+ cwd / runtimeWorkspaceRoots
   *   fs/readFile  -> { dataBase64 } -> 解碼 -> 取最後一筆 thread_settings_applied
   *
   * 只取 TEMPLATE_FIELDS 裡的欄位；rollout 沒有的（responsesapiClientMetadata /
   * multiAgentMode / summary）寧缺勿編 —— buildRetryRequest 對缺的欄位就是不放。
   */
  const RECOVER = {
    enabled: true,
    maxBytes: 24_000_000, // base64 上限，別把 renderer 記憶體撐爆
    attempts: 3, // 同一筆錯誤最多試幾次救援
  };

  const HOOK_VERSION = "2026-12-30.codex-26.1218-v7";
  /* USAGE_BAR_MODULE */
  const HOST_CHUNK_MARKER = "codex-host-chunked-message-v1";

  // 26.1106 的宿主会把大消息拆成 token 分片，window message 不再总是完整信封。
  // 这里只组装消息；传输确认仍由 Codex 自己发送，避免重复确认干扰应用。
  function makeHostMessageDecoder({
    now = () => Date.now(),
    maxSize = RECOVER.maxBytes,
    ttlMs = 30_000,
    onError = () => {},
  } = {}) {
    const transfers = new Map();
    const UNSET = Symbol("unset");

    function saveValue(state, value) {
      const frame = state.stack.at(-1);
      if (!frame) {
        if (state.root !== UNSET) throw new Error("存在多个根值");
        state.root = value;
      } else if (frame.type === "array") {
        frame.value.push(value);
      } else {
        if (frame.key === null) throw new Error("对象值缺少键名");
        // __proto__ 也是普通键，不允许分片数据修改对象原型。
        Object.defineProperty(frame.value, frame.key, {
          value, enumerable: true, configurable: true, writable: true,
        });
        frame.key = null;
      }
    }

    function setKey(state, key) {
      const frame = state.stack.at(-1);
      if (!frame || frame.type !== "object" || frame.key !== null)
        throw new Error("键名不在对象内或上一键名没有值");
      frame.key = key;
    }

    function consume(state, tokens) {
      if (!Array.isArray(tokens)) throw new Error("缺少 token 数组");
      for (const token of tokens) {
        if (!token || typeof token !== "object") throw new Error("无效 token");
        // 同时限制字符串总量和 token 数量，避免残留或异常消息无限占用内存。
        state.size += 16 + (typeof token.value === "string" ? token.value.length : 0);
        if (state.size > maxSize) throw new Error("分片消息超过大小上限");
        if (state.stringChunks !== null &&
            token.type !== "string-chunk" && token.type !== "string-end")
          throw new Error("字符串分片尚未结束");
        switch (token.type) {
          case "array-start":
          case "object-start": {
            if (state.stack.length >= 100) throw new Error("分片消息嵌套过深");
            const array = token.type === "array-start";
            const value = array ? [] : {};
            saveValue(state, value);
            state.stack.push({ type: array ? "array" : "object", value, key: null });
            break;
          }
          case "container-end": {
            const frame = state.stack.pop();
            if (!frame || (frame.type === "object" && frame.key !== null))
              throw new Error("容器未匹配或键名缺少值");
            break;
          }
          case "key":
            if (typeof token.value !== "string") throw new Error("无效键名");
            setKey(state, token.value);
            break;
          case "value":
            if (token.value !== undefined && token.value !== null &&
                !["string", "number", "boolean"].includes(typeof token.value))
              throw new Error("值 token 必须是基本类型");
            saveValue(state, token.value);
            break;
          case "string-start":
            if (token.target !== "key" && token.target !== "value")
              throw new Error("无效字符串目标");
            state.stringChunks = [];
            state.stringTarget = token.target;
            break;
          case "string-chunk":
            if (state.stringChunks === null || typeof token.value !== "string")
              throw new Error("字符串分片缺少起点或内容无效");
            state.stringChunks.push(token.value);
            break;
          case "string-end": {
            if (state.stringChunks === null) throw new Error("字符串缺少起点");
            const value = state.stringChunks.join("");
            const target = state.stringTarget;
            state.stringChunks = null;
            state.stringTarget = null;
            // 当前 Codex 26.1215 宿主可给长字符串分配 ID，后续用 string-ref 引用。
            // 只允许字符串值注册 ID，避免 key/value 状态混淆。
            if (token.id !== undefined) {
              if (target !== "value" || !Number.isSafeInteger(token.id) || token.id < 0)
                throw new Error("无效的字符串引用 ID");
              state.stringsById = state.stringsById || new Map();
              if (state.stringsById.has(token.id)) throw new Error("字符串引用 ID 重复");
              if (state.stringsById.size >= 100_000) throw new Error("字符串引用数量超过上限");
              state.stringsById.set(token.id, value);
            }
            if (target === "key") setKey(state, value);
            else saveValue(state, value);
            break;
          }
          case "string-ref": {
            if (!Number.isSafeInteger(token.id) || token.id < 0 ||
                !state.stringsById || !state.stringsById.has(token.id))
              throw new Error("字符串引用无效或尚未定义");
            saveValue(state, state.stringsById.get(token.id));
            break;
          }
          default:
            throw new Error("未知 token 类型");
        }
      }
    }

    return {
      read(data) {
        for (const [id, state] of transfers) {
          if (now() - state.at >= ttlMs) transfers.delete(id);
        }
        if (!data || data.marker !== HOST_CHUNK_MARKER) return data;
        const { transferId, sequence, kind } = data;
        if (typeof transferId !== "string" || !Number.isSafeInteger(sequence)) return null;
        if (kind === "start") {
          // 官方发送端串行传输；新起点会取代上次未完成的消息。
          transfers.clear();
          transfers.set(transferId, {
            nextSequence: sequence + 1, at: now(), root: UNSET,
            stack: [], stringChunks: null, stringTarget: null, stringsById: null, size: 0,
          });
          return null;
        }
        const state = transfers.get(transferId);
        if (!state) return null;
        try {
          if (sequence !== state.nextSequence) throw new Error("分片顺序不连续");
          state.nextSequence += 1;
          state.at = now();
          if (kind === "chunk") {
            consume(state, data.tokens);
            return null;
          }
          if (kind !== "end") throw new Error("未知分片类型");
          transfers.delete(transferId);
          if (state.root === UNSET || state.stack.length || state.stringChunks !== null)
            throw new Error("消息尚未完整结束");
          return state.root;
        } catch (error) {
          transfers.delete(transferId);
          onError(error.message);
          return null;
        }
      },
      clear() { transfers.clear(); },
      pending: () => transfers.size,
    };
  }

  // 純函式：從 rollout 文字裡取最後一筆 thread_settings（沒有就 null）
  function settingsFromRollout(text) {
    if (!text) return null;
    let last = null;
    for (const line of text.split("\n")) {
      if (line.indexOf("thread_settings_applied") === -1) continue;
      try {
        const o = JSON.parse(line);
        const p = o && o.payload;
        if (p && p.type === "thread_settings_applied" && p.thread_settings)
          last = p.thread_settings;
      } catch (e) {
        /* 壞行跳過，不讓一行毀掉整份 */
      }
    }
    return last;
  }

  // 純函式：thread_settings -> 模板（只放 TEMPLATE_FIELDS 認得的欄位）
  function templateFromSettings(settings, info) {
    if (!settings && !info) return null;
    const tpl = { hostId: (info && info.hostId) || "local", at: 0 };
    const cwd = (settings && settings.cwd) || (info && info.cwd);
    if (cwd) tpl.cwd = cwd;
    const roots =
      (settings && settings.runtime_workspace_roots) ||
      (info && info.runtimeWorkspaceRoots);
    // 實測：第一筆 thread_settings_applied 的 roots 是 [cwd, visualizations]，
    // 之後 app 自己續跑時只剩 [visualizations]。cwd 不在 roots 裡是 app 端的怪癖，
    // 對 workspace-write 沙箱可能造成寫入被拒 —— 這裡把 cwd 補回去（不新增別的）。
    if (roots) {
      tpl.runtimeWorkspaceRoots =
        cwd && roots.indexOf(cwd) === -1 ? [cwd, ...roots] : roots;
    }
    if (settings && settings.collaboration_mode)
      tpl.collaborationMode = settings.collaboration_mode;
    // 0 / false / null 都是有效值，只有 undefined 才算沒資料
    if (settings && settings.personality !== undefined)
      tpl.personality = settings.personality;
    if (settings && settings.service_tier !== undefined)
      tpl.serviceTier = settings.service_tier;
    return Object.keys(tpl).length > 2 ? tpl : null; // 只有 hostId/at 等於沒救到
  }

  // base64（app-server fs/readFile 的回傳）-> utf-8 文字
  function decodeBase64Text(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder("utf-8").decode(bytes);
  }

  /* ---------- 決策核心（可單獨測試，不碰 DOM） ---------- */
  function makeBrain(cfg, now) {
    now = now || (() => Date.now());
    const seen = new Map(); // key -> {n, last}
    let lastAny = 0;
    const pending = new Set(); // 同类请求等待确认期间不能占用同一计数位置
    return {
      decide(key) {
        const c = cfg[key];
        if (!c) return { click: false, why: "not whitelisted" };
        const t = now();
        let s = seen.get(key);
        if (s && t - s.last > IDLE_RESET_MS) s = null; // 安靜夠久 -> 重新計數
        s = s || { n: 0, last: 0 };
        if (s.n >= c.max) return { click: false, why: `cap ${c.max} reached` };
        if (lastAny && t - lastAny < GLOBAL_GAP_MS)
          return { click: false, why: "global cooldown" };
        if (pending.has(key) || (s.last && t - s.last < c.gapMs))
          return { click: false, why: "cooldown" };
        return {
          click: true,
          n: s.n + 1,
          reserve() {
            pending.add(key);
            lastAny = t;
          },
          release: () => pending.delete(key),
          commit: () => {
            pending.delete(key);
            seen.set(key, { n: s.n + 1, last: t });
            lastAny = Math.max(lastAny, t);
          },
        };
      },
      stats: () => Object.fromEntries(seen),
      reset: () => {
        seen.clear();
        lastAny = 0;
      },
    };
  }

  /* ---------- node 下只匯出核心，給 test 用 ---------- */
  if (typeof window === "undefined") {
    if (typeof module !== "undefined") {
      module.exports = {
        makeBrain,
        CFG,
        IDLE_RESET_MS,
        GLOBAL_GAP_MS,
        IPC_CFG,
        ALL_ERROR_VARIANTS,
        decideRetry,
        shouldRetryByMessage,
        buildRetryRequest,
        buildMinimalRetryRequest,
        pruneTemplates,
        settingsFromRollout,
        templateFromSettings,
        RETRY_TRIGGER,
        NULL_FIELDS,
        TEMPLATE_FIELDS,
        TPL_MAX,
        TPL_TTL_MS,
        AUTO_COMPACT_KEY,
        AUTO_COMPACT_DEFAULT_ROUNDS,
        normalizeAutoCompactSettings,
        isSessionTurnLimitError,
        compactHistory,
        HOOK_VERSION,
        HOST_CHUNK_MARKER,
        makeHostMessageDecoder,
      };
    }
    return;
  }

  /* ---------- 從 DOM 節點走 React fiber 找出 i18n key ---------- */
  function fiberOf(el) {
    for (const k in el) {
      if (
        k.charCodeAt(0) === 95 &&
        (k.startsWith("__reactFiber$") ||
          k.startsWith("__reactInternalInstance$"))
      )
        return el[k];
    }
    return null;
  }

  function i18nId(btn) {
    const f = fiberOf(btn);
    if (!f) return null;
    // 先往下找（<intl id> 通常是按鈕的子節點，就是那顆按鈕的文字）
    const q = [[f, 0]];
    while (q.length) {
      const [node, d] = q.shift();
      if (!node || d > 8) continue;
      const id = node.memoizedProps && node.memoizedProps.id;
      if (typeof id === "string" && KEY_RE.test(id) && Object.hasOwn(CFG, id))
        return id;
      if (node.child) q.push([node.child, d + 1]);
      if (node.sibling && d > 0) q.push([node.sibling, d]);
    }
    // 再往上找（有些是整塊錯誤區塊帶著 key）
    let up = f,
      d = 0;
    while (up && d++ < 12) {
      const id = up.memoizedProps && up.memoizedProps.id;
      if (typeof id === "string" && Object.hasOwn(CFG, id)) return id;
      up = up.return;
    }
    return null;
  }

  let stopped = false;
  function loadAutoCompactState() {
    try {
      const raw = localStorage.getItem(AUTO_COMPACT_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      const settings = normalizeAutoCompactSettings(parsed);
      const counts = new Map();
      if (parsed && parsed.counts && typeof parsed.counts === "object") {
        for (const [threadId, count] of Object.entries(parsed.counts)) {
          if (/^[0-9a-f-]{8,80}$/i.test(threadId) && Number.isInteger(count) && count >= 0)
            counts.set(threadId, Math.min(count, 999));
        }
      }
      return { settings, counts };
    } catch {
      return { settings: normalizeAutoCompactSettings(null), counts: new Map() };
    }
  }
  const autoCompactState = loadAutoCompactState();
  let autoCompactSettings = autoCompactState.settings;
  const autoCompactCounts = autoCompactState.counts;
  function saveAutoCompactState() {
    try {
      const counts = {};
      for (const [threadId, count] of autoCompactCounts) counts[threadId] = count;
      localStorage.setItem(AUTO_COMPACT_KEY, JSON.stringify({ ...autoCompactSettings, counts }));
    } catch {
      // localStorage 不可用时仍保留当前窗口内存中的配置和计数。
    }
  }
  function autoCompactStatus() {
    return {
      enabled: autoCompactSettings.enabled,
      rounds: autoCompactSettings.rounds,
      counts: Object.fromEntries(autoCompactCounts),
    };
  }
  function setAutoCompact(enabledOrSettings, rounds) {
    const incoming = enabledOrSettings && typeof enabledOrSettings === "object"
      ? enabledOrSettings : { enabled: enabledOrSettings, rounds };
    const settings = normalizeAutoCompactSettings({
      enabled: typeof incoming.enabled === 'boolean' ? incoming.enabled : autoCompactSettings.enabled,
      rounds: incoming.rounds ?? autoCompactSettings.rounds,
    });
    if (incoming.rounds !== undefined &&
        !(Number.isInteger(incoming.rounds) && incoming.rounds >= 1 && incoming.rounds <= 99)) {
      throw new RangeError("压缩轮次必须是 1 到 99 之间的整数");
    }
    autoCompactSettings = settings;
    if (!settings.enabled) clearCompactWork();
    saveAutoCompactState();
    note(`按轮次自动压缩 ${settings.enabled ? "已启用" : "已关闭"}（${settings.rounds} 轮）`);
    return autoCompactStatus();
  }
  function autoCompactCount(threadId) {
    return autoCompactCounts.get(threadId) || 0;
  }
  function isContextCompaction(params) {
    if (!params) return false;
    if (params.item?.type === "contextCompaction") return true;
    return Array.isArray(params.turn?.items) &&
      params.turn.items.some(item => item?.type === "contextCompaction");
  }
  function hasUserInput(params) {
    return params.item?.type === "userMessage" || (Array.isArray(params.turn?.items) &&
      params.turn.items.some(item => item?.type === "userMessage"));
  }
  function isCompletedCompact(turn) {
    return turn?.status === "completed" && !turn.error && isContextCompaction({turn}) &&
      !hasUserInput({turn});
  }
  async function readLatestTurn(tid) {
    const page = await rpc("thread/turns/list", {
      threadId:tid, sortDirection:"desc", limit:1, itemsView:"full", deferImages:true,
      deferOutput:{commandExecution:true, mcpToolCall:true},
    });
    return page?.data?.[0];
  }
  // 每个会话单独跟踪工作回合和压缩回合。压缩请求只返回 {}，需另行确认结果。
  const progress = new Map();
  const jobs = new Map();
  const waitingForProgress = new Set();
  function cancelJob(tid) {
    const job = jobs.get(tid);
    if (!job) return;
    clearTimeout(job.timer);
    job.unlock?.();
    jobs.delete(tid);
  }
  function clearCompactWork() {
    for (const tid of jobs.keys()) cancelJob(tid);
    for (const state of progress.values()) clearTimeout(state.native?.timer);
    progress.clear();
    waitingForProgress.clear();
  }
  function saveCount(tid, count) {
    if (count) autoCompactCounts.set(tid, count);
    else autoCompactCounts.delete(tid);
    saveAutoCompactState();
  }
  // 旧脚本可能在触顶压缩后仍保存 100 轮以上。仅校正仍未活动的会话，不补发请求。
  async function reconcileCompactCounts() {
    for (const [tid, count] of autoCompactCounts) {
      if (stopped || !autoCompactSettings.enabled) return;
      if (count < 100 || progress.has(tid)) continue;
      const turn = await readLatestTurn(tid);
      if (stopped || !autoCompactSettings.enabled) return;
      if (!progress.has(tid) && autoCompactCount(tid) === count && turn?.id && isCompletedCompact(turn)) {
        saveCount(tid, 0);
        note("已核实上次压缩，清除遗留轮数 " + tid.slice(0, 8));
      }
    }
  }
  function newProgress(tid, id, previous) {
    clearTimeout(previous?.native?.timer);
    const state = {
      id, last: previous?.last || 0, restored: previous?.restored && !previous.restoring,
      searches: previous?.searches || new Set(), busy: new Map(), totals: new Set(),
      nativeIds: new Set(),
    };
    progress.set(tid, state);
    return state;
  }
  async function restoreProgress(tid, state) {
    state.restored = state.restoring = true;
    const current = () => progress.get(tid) === state && state.restoring && !state.compacting && !state.done;
    try {
      const info = await readThread(tid);
      const path = info?.path;
      if (!current() || typeof path !== "string" || info.canAcceptDirectInput === false) return;
      const name = path.split(/[\\/]/).pop();
      if (!name.startsWith("rollout-") || !name.endsWith("-" + tid + ".jsonl")) return;
      const meta = await rpc("fs/getMetadata", {path});
      const size = meta?.sizeBytes ?? meta?.size;
      if (!current() || !meta?.isFile || meta.isSymlink || !Number.isSafeInteger(size) ||
          size < 0 || size > 16000000) return;
      const file = await rpc("fs/readFile", {path}, 15000);
      if (!current() || !file?.dataBase64 || file.dataBase64.length > RECOVER.maxBytes) return;
      const history = compactHistory(decodeBase64Text(file.dataBase64), tid);
      if (!history) return;
      // 重新载入窗口后，第一次通知可能只是上次压缩的累计用量。
      for (const n of state.totals) if (n > history.baseline) history.totals.add(n);
      for (const id of history.searches) state.searches.add(id);
      state.last = Math.max(state.last, history.last);
      saveCount(tid, history.totals.size + state.searches.size);
    } catch {
      if (current()) note("历史轮数读取失败，保留实时计数 " + tid.slice(0, 8));
    } finally {
      if (current()) {
        state.restoring = false;
        scheduleCompact(tid, state);
      }
    }
  }

  function scheduleCompact(tid, state, limit = false) {
    if (jobs.has(tid) || state.compacting || state.native || state.failed || state.blocked) return;
    if (!limit && (autoCompactCount(tid) < autoCompactSettings.rounds ||
        (!state.done && (state.restoring || state.final || !backgroundSend)))) return;
    if (limit && waitingForProgress.has(tid)) {
      note("续跑后未见新进展又达到上限，停止重复压缩 " + tid.slice(0, 8));
      return;
    }
    const job = { source: state, limit, resume: limit || !state.done, rechecks: 0 };
    jobs.set(tid, job);
    job.timer = setTimeout(() => {
      if (jobs.get(tid) !== job) return;
      // 同一应用的多个窗口可能收到相同通知，只允许一个窗口负责这一轮。
      const locks = window.navigator?.locks;
      if (!locks) return startCompact(tid, job);
      locks.request("codexRetryHook.compact." + tid, { ifAvailable:true }, lock => {
        if (jobs.get(tid) !== job) return;
        if (!lock) return cancelJob(tid);
        return new Promise(resolve => {
          job.unlock = resolve;
          startCompact(tid, job);
        });
      }).catch(() => { if (jobs.get(tid) === job) cancelJob(tid); });
    }, 250);
  }

  // 桌面窗口不一定转发 item/completed。只在达到阈值时按编号核实，
  // 未落盘、仍在运行、属于其他回合的项都不能解除忙碌状态。
  async function readItems(tid, turnId, itemIds) {
    const result = await rpc("thread/items/read", {
      threadId:tid, turnId, itemIds, deferImages:true,
      deferOutput:{commandExecution:true, mcpToolCall:true},
    });
    return Array.isArray(result?.data) ? result.data : [];
  }
  async function checkBusyItems(tid, job) {
    const state = job.source;
    const ids = [...state.busy.keys()];
    for (let i = 0; i < ids.length; i += 100) {
      const itemIds = ids.slice(i, i + 100);
      const records = await readItems(tid, state.id, itemIds);
      if (jobs.get(tid) !== job) return;
      for (const record of records) {
        const {turnId, item, completedAtMs} = record || {};
        if (turnId !== state.id || !item?.id || !itemIds.includes(item.id) ||
            state.busy.get(item.id) !== item.type || !Number.isSafeInteger(completedAtMs) ||
            item.status === "inProgress") continue;
        state.busy.delete(item.id);
      }
    }
  }

  async function startCompact(tid, job) {
    const state = job.source;
    const current = () => jobs.get(tid) === job;
    const safe = () => current() && !state.compacting && !state.busy.size && !state.blocked &&
      (!job.resume || backgroundSend || job.limit) &&
      (job.limit || (autoCompactCount(tid) >= autoCompactSettings.rounds && (state.done || !state.final)));
    function fail() {
      if (!current()) return;
      state.failed = true;
      cancelJob(tid);
      note("自动压缩未确认，请手动执行 /compact " + tid.slice(0, 8));
    }
    try {
      if (state.busy.size) {
        await checkBusyItems(tid, job);
        if (!current()) return;
        if (state.busy.size) {
          // 工具可能刚刚开始，且结束时没有通知。逐次延长间隔，仍未结束则等下次进展。
          if (job.rechecks < 4) {
            const delay = 750 * 2 ** job.rechecks++;
            job.timer = setTimeout(() => startCompact(tid, job), delay);
          } else {
            note("达到压缩阈值，仍有工具未确认结束 " + tid.slice(0, 8));
            cancelJob(tid);
          }
          return;
        }
      }
      const info = await readThread(tid);
      if (!current()) return;
      if (!info) return fail();
      const status = info.status;
      if (!safe() || info.canAcceptDirectInput === false || status?.activeFlags?.length ||
          (status?.type === "active" && (job.limit || state.done)) ||
          (status && status.type !== "active" && status.type !== "idle" &&
            !(job.limit && status.type === "systemError"))) return cancelJob(tid);
      // 用户停止或正常完成的通知可能还在路上，不能把空闲会话当作被压缩打断的工作。
      if (status?.type === "idle" && !job.limit && !state.done) return cancelJob(tid);
      const result = await rpc("thread/compact/start", {threadId:tid}, 15000, () => {
        if (!safe()) return false;
        job.sent = true;
        return true;
      });
      if (!current()) return;
      if (result == null) return fail();
      job.accepted = true;
      note("自动压缩已启动 " + tid.slice(0, 8) + (job.limit ? "（服务端轮次上限）" :
        "（约 " + autoCompactCount(tid) + " 轮）"));
      job.timer = setTimeout(fail, 15 * 60_000);
      if (job.completed) finishCompact(tid, job);
    } catch { fail(); }
  }

  function finishCompact(tid, job) {
    job.completed = true;
    if (!job.accepted) return;
    clearTimeout(job.timer);
    if (!job.resume || !backgroundSend) return cancelJob(tid);
    // 等原生压缩回合退出，再检查当前会话。发送空输入，沿用原会话的模式、模型和权限。
    job.timer = setTimeout(async () => {
      const current = () => jobs.get(tid) === job && backgroundSend && !stopped;
      if (!current()) return cancelJob(tid);
      waitingForProgress.add(tid);
      const outcome = await sendBackgroundRetry(tid, current, null, true);
      if (jobs.get(tid) === job) cancelJob(tid);
      if (outcome === "confirmed") note("压缩后已继续工作 " + tid.slice(0, 8));
      else if (outcome !== "cancelled") note("未确认压缩后的续跑，请检查会话 " + tid.slice(0, 8));
    }, 350);
  }

  // turn/completed 在桌面版可能只含空的 items，默认摘要也会省略压缩项。
  // 仅核对最新一回合，避免误用之前的手动压缩，或覆盖用户已经开始的新工作。
  async function confirmCompact(tid, state, job, attempt = 0) {
    const current = () => progress.get(tid) === state && jobs.get(tid) === job && !stopped;
    if (!current()) return;
    if (!state.compacted) {
      const turn = await readLatestTurn(tid);
      if (!current()) return;
      if (state.id && turn?.id === state.id && isCompletedCompact(turn)) {
        state.compacted = true;
      } else if (attempt < 2 && (!turn || (turn.id === state.id &&
          !turn.error && (turn.status === "inProgress" ||
            (turn.status === "completed" && !turn.items?.length))))) {
        setTimeout(() => confirmCompact(tid, state, job, attempt + 1), 350 * (attempt + 1));
        return;
      } else {
        if (job) cancelJob(tid);
        note("未确认压缩成功，不续跑 " + tid.slice(0, 8));
        return;
      }
    }
    state.searches.clear();
    state.totals.clear();
    state.restored = true;
    state.restoring = false;
    saveCount(tid, 0);
    if (job?.sent && job.candidate === state.id) finishCompact(tid, job);
  }

  // 原生自动压缩发生在工作回合内部。完成后 Codex 自行继续，不发 turn/start。
  // 等待补查时，把摘要之后的新请求记在本次压缩名下，避免迟到的确认清掉它们。
  function finishNative(tid, state) {
    const pending = state.native;
    clearTimeout(pending.timer);
    // 首项就压缩时，也可能是用户的独立 /compact。等到恢复工作或回合成功再清零。
    if (!state.working && !state.counted && !state.busy.size && !state.done &&
        !pending.totals.size && !pending.searches.size) {
      pending.confirmed = true;
      return;
    }
    state.native = null;
    state.searches = pending.searches;
    state.totals = pending.totals;
    state.restored = state.counted = true;
    state.restoring = false;
    saveCount(tid, state.totals.size + state.searches.size);
    note("已确认回合内原生压缩，继续计数 " + tid.slice(0, 8));
    scheduleCompact(tid, state);
  }

  function checkNative(tid, state, attempt = 0) {
    const pending = state.native;
    if (pending.confirmed || pending.timer != null || pending.reading) return;
    const current = () => progress.get(tid) === state && state.native === pending && !stopped;
    pending.timer = setTimeout(async () => {
      if (!current()) return;
      pending.timer = null;
      pending.reading = true;
      const rows = await readItems(tid, state.id, [pending.id]);
      if (!current()) return;
      pending.reading = false;
      if (rows.some(row => row?.turnId === state.id && row.item?.id === pending.id &&
          row.item.type === "contextCompaction" && Number.isSafeInteger(row.completedAtMs) &&
          row.item.status !== "inProgress")) {
        finishNative(tid, state);
      } else if (attempt < 2) {
        checkNative(tid, state, attempt + 1);
      }
    }, 250 * 2 ** attempt);
  }

  function onNativeItem(tid, state, item, completed) {
    if (state.native?.id !== item.id) {
      if (state.nativeIds.has(item.id)) return;
      state.nativeIds.add(item.id);
      if (!jobs.get(tid)?.sent) cancelJob(tid);
      clearTimeout(state.native?.timer);
      state.restoring = false;
      state.native = {id:item.id, searches:new Set(), totals:new Set()};
    }
    if (completed) finishNative(tid, state);
    else checkNative(tid, state);
  }

  function onCompactEvent(method, p) {
    const tid = p.threadId;
    if (!tid || !autoCompactSettings.enabled || stopped) return;
    const id = p.turnId || p.turn?.id;
    const job = jobs.get(tid);
    let state = progress.get(tid);
    if (method === "thread/status/changed") {
      if (state && !state.done && !state.compacting) {
        state.blocked = !!p.status?.activeFlags?.length;
        if (state.blocked && !job?.sent) cancelJob(tid);
        if (!state.blocked && state.counted && p.status?.type === "active") scheduleCompact(tid, state);
      }
      return;
    }
    if (method === "turn/started") {
      if (state?.id === id) return;
      // 脚本请求的独立压缩会创建新回合，需进一步确认压缩项。
      const userInput = hasUserInput(p);
      if (userInput) waitingForProgress.delete(tid);
      if (job?.sent && !job.candidate && !job.completed && !userInput) job.candidate = id;
      else cancelJob(tid);
      newProgress(tid, id, state).working = userInput;
      return;
    }
    if (job?.sent && job.source.id === id && method === "turn/completed") {
      // 运行中触发时，原回合先被原生服务中断。若它已经自行完成，不需要续跑。
      if (p.turn.status !== "interrupted" && !job.limit && !isSessionTurnLimitError(p.turn.error))
        job.resume = false;
      job.source.done = true;
      return;
    }
    const error = method === "error" ? p.error : p.turn?.error;
    const limit = error && !p.willRetry && isSessionTurnLimitError(error);
    const candidate = job?.sent && job.candidate === id;
    if (!state && id && p.item?.type === "contextCompaction" && !job) state = newProgress(tid, id);
    if (state && state.id === id && !state.done && !state.compacting &&
        !candidate && !(job?.sent && job.source.id !== id)) {
      if (p.item?.type === "contextCompaction" && p.item.id) {
        onNativeItem(tid, state, p.item, method === "item/completed");
        return;
      }
      if (method === "thread/compacted") {
        // 旧通知没有压缩项编号，不能把上一次的迟到通知当成新压缩的成功凭据。
        if (!state.nativeIds.size) onNativeItem(tid, state, {id:"legacy"}, true);
        else if (state.native) checkNative(tid, state);
        return;
      }
      if (state.native?.confirmed && ((method === "thread/tokenUsage/updated" &&
          compactTotal(p.tokenUsage?.total) > state.last) || (method === "item/started" && p.item))) {
        state.working = true;
        finishNative(tid, state);
      }
    }
    // 回合详情会重复列出先前已处理的压缩项，此时仍按正常工作回合结束。
    const workSummary = method === "turn/completed" && !candidate && (limit ||
      (state?.id === id && state?.nativeIds.size));
    if (method === "thread/compacted" || (!workSummary && isContextCompaction(p))) {
      if (state && id && state.id !== id && (!job?.sent || (job.candidate && job.candidate !== id))) return;
      if (!state || (id && state.id !== id)) state = newProgress(tid, id, state);
      if (state.done) return;
      state.compacting = true;
      if (job && !job.sent) cancelJob(tid);
      else if (job && id && id !== job.source.id && (!job.candidate || job.candidate === id)) job.candidate = id;
      if (method !== "item/started") state.compacted = true;
      if (method !== "turn/completed") return;
    }
    if (state && id && state.id !== id) return;
    if (!state) state = newProgress(tid, id);
    if (state.compacting || (job?.sent && job.candidate === id)) {
      // 压缩本身也会产生用量更新，只用来推进去重基线。
      if (method === "thread/tokenUsage/updated") {
        state.last = Math.max(state.last, compactTotal(p.tokenUsage?.total));
      }
      if (hasUserInput(p)) {
        cancelJob(tid);
        waitingForProgress.delete(tid);
        if (method === "turn/completed") state.done = true;
      } else if (method === "turn/completed" && !state.done) {
        state.done = true;
        if (p.turn.status === "completed" && !p.turn.error) {
          confirmCompact(tid, state, job);
        } else if (job) {
          cancelJob(tid);
          note("未确认压缩成功，不续跑 " + tid.slice(0, 8));
        }
      }
      return;
    }
    if (state.native && ((error && !p.willRetry) ||
        (method === "turn/completed" && p.turn.status !== "completed"))) {
      clearTimeout(state.native.timer);
      state.native = null;
    }
    if (limit) {
      if (state.done && !state.limit) return;
      state.limit = state.done = true;
      state.busy.clear();
      state.blocked = false;
      if (job && !job.sent && !job.limit) cancelJob(tid);
      scheduleCompact(tid, state, true);
      return;
    }
    if (method === "turn/completed" && p.turn?.status === "interrupted" && !job?.sent) {
      cancelJob(tid);
      state.done = true;
      return;
    }
    if (state.done || job?.sent) return;
    if (method === "error") {
      cancelJob(tid);
      state.failed = !p.willRetry;
      return;
    }
    if (method === "turn/completed") {
      state.done = true;
      cancelJob(tid);
      if (p.turn.status !== "completed" || p.turn.error) return;
      state.busy.clear();
      state.blocked = false;
      if (state.native) {
        const listed = p.turn.items?.some(item => item?.type === "contextCompaction" &&
          item.id === state.native.id);
        if (state.native.confirmed || listed) finishNative(tid, state);
        else checkNative(tid, state);
        return;
      }
      if (!state.counted) saveCount(tid, autoCompactCount(tid) + 1);
      scheduleCompact(tid, state);
      return;
    }
    if (!id) return;
    if (method === "thread/tokenUsage/updated") {
      const total = compactTotal(p.tokenUsage?.total);
      if (total <= state.last) return;
      state.last = total;
      if (state.native) {
        // 实测摘要占一次累计用量增长，后续增长才属于新的工作请求。
        if (state.native.summarySeen) state.native.totals.add(total);
        state.native.summarySeen = true;
        checkNative(tid, state);
        return;
      }
      state.totals.add(total);
      // 明显存在旧用量时才回填，读取期间实时事件按累计值合并。
      if (!state.restored) {
        if (total > compactTotal(p.tokenUsage.last)) restoreProgress(tid, state);
        else state.restored = true;
      }
    } else if (method === "item/started" || method === "item/completed") {
      const item = p.item;
      if (!item) return;
      if (item.type === "userMessage") {
        state.working = true;
        waitingForProgress.delete(tid);
        cancelJob(tid);
        return;
      }
      if (item.type === "agentMessage" && item.phase === "final_answer") {
        state.final = true;
        cancelJob(tid);
        return;
      }
      if (!item.id || !["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall",
          "collabAgentToolCall", "imageGeneration", "webSearch", "sleep"].includes(item.type)) return;
      if (method === "item/started") {
        state.busy.set(item.id, item.type);
        cancelJob(tid);
      } else {
        state.busy.delete(item.id);
        if (job?.rechecks) cancelJob(tid);
      }
      // 用量可能先于工具开始通知。重排检查时仍须确认全部工具结束。
      if (item.type !== "webSearch" || state.searches.has(item.id)) {
        if (state.counted) scheduleCompact(tid, state);
        return;
      }
      // 搜索在开始时计数，只有完成通知时也只计一次。
      if (state.native) {
        state.native.searches.add(item.id);
        checkNative(tid, state);
        return;
      }
      state.searches.add(item.id);
    } else return;
    waitingForProgress.delete(tid);
    state.counted = true;
    saveCount(tid, autoCompactCount(tid) + 1);
    scheduleCompact(tid, state);
  }

  const brain = makeBrain(CFG);
  const log = [];
  const lastWhy = new Map(); // key -> 上次記過的理由，一樣就不重複記
  function note(msg) {
    log.push(`${new Date().toLocaleTimeString()} ${msg}`);
    if (log.length > 200) log.shift();
    console.log("[codex-retry]", msg);
  }

  const hostDecoder = makeHostMessageDecoder({
    onError: (message) => note("ipc 分片解码失败：" + message),
  });
  const decodedEvents = new WeakMap();
  function ipcData(event) {
    // 错误监听器和所有 RPC 监听器共享同一次组装结果，不能重复消费同一分片。
    if (!decodedEvents.has(event)) decodedEvents.set(event, hostDecoder.read(event.data));
    return decodedEvents.get(event);
  }

  // 只关联能从按钮确认归属的会话，其他会话由各自的回合通知更新。
  function buttonOwner(button) {
    for (let node = fiberOf(button), i = 0; node && i < 20; node = node.return, i++) {
      const props = node.memoizedProps;
      const tid = props?.target?.threadKey?.threadId;
      if (!tid) continue;
      const state = threads.get(tid);
      if (!props.turnId || props.turnId === state?.turnId) return state;
      break;
    }
  }

  let sweeps = 0,
    lastSweepAt = 0;
  function sweep() {
    if (stopped) return;
    sweeps += 1;
    lastSweepAt = Date.now();
    const btns = document.querySelectorAll(
      "button:not([disabled]),[role=button]",
    );
    for (const b of btns) {
      if (b.offsetParent === null) continue; // 看不見的不算
      const key = i18nId(b);
      if (!key) continue;
      const owner = buttonOwner(b);
      if (owner?.buttonClicked || owner?.handled || owner?.willRetry) continue;
      const d = brain.decide(key);
      if (!d.click) {
        if (
          d.why !== "cooldown" &&
          d.why !== "global cooldown" &&
          lastWhy.get(key) !== d.why
        ) {
          lastWhy.set(key, d.why);
          note(`skip ${key}: ${d.why}`);
        }
        continue;
      }
      lastWhy.delete(key);
      d.commit();
      note(
        `click #${d.n} ${key} ("${(b.innerText || "").trim().slice(0, 24)}")`,
      );
      try {
        b.click();
        // 点击不保证启动成功，等待 turn/started 或后台检查实际会话状态。
        if (owner) owner.buttonClicked = true;
      } catch (e) {
        note(`click failed: ${e}`);
      }
      return; // 一輪只按一顆，等下一輪再看
    }
  }

  // ---------- IPC 偵測：app-server 的事件全部走 window message，每則帶 threadId ----------
  // 這條路不管 UI 有沒有掛載都收得到，背景 thread 也一樣。
  const threads = new Map(); // threadId -> {errorInfo, turnId, at, willRetry, active}
  function normKind(info) {
    if (typeof info === "string") return info;
    if (info && typeof info === "object") {
      const k = Object.keys(info)[0];
      return typeof k === "string" ? k : null;
    }
    return null;
  }
  function onIpc(e) {
    const d = ipcData(e);
    if (!d || typeof d !== "object" || d.type !== "mcp-notification") return;
    if (d.hostId && d.hostId !== "local") return;
    const p = d.params || {};
    // 统计只消费解码后的通知，异常不能打断重试和自动压缩。
    try { usage.onEvent(d.method, p); } catch { note("用量事件格式异常，已跳过"); }

    if (["turn/started", "turn/completed", "error", "thread/status/changed", "thread/tokenUsage/updated",
        "thread/compacted", "item/started", "item/completed"].includes(d.method)) {
      onCompactEvent(d.method, p);
    }
    if (d.method === "error" && p.threadId) {
      if (isSessionTurnLimitError(p.error) || progress.get(p.threadId)?.compacting ||
          (p.turnId && jobs.get(p.threadId)?.candidate === p.turnId)) {
        threads.delete(p.threadId);
        return;
      }
      const kind = normKind(p.error && p.error.codexErrorInfo);
      const cfg = kind && IPC_CFG[kind];
      threads.set(p.threadId, {
        errorInfo: kind,
        turnId: p.turnId,
        at: Date.now(),
        willRetry: !!p.willRetry,
        msg: (p.error && p.error.message) || "",
        handled: false,
      });
      // 決策：cfg.retry 可能是 true / false / "auto"（未說明的錯誤，看訊息）
      const decision = decideRetry(cfg, kind, threads.get(p.threadId));
      const short = p.threadId.slice(0, 8);
      if (p.willRetry) {
        note(`ipc ${kind}: app-server 會自己重試，不插手 (${short})`);
      } else if (!decision.retry) {
        note(`ipc ${kind || "?"}: ${decision.why} (${short})`);
      } else {
        const cfgKey = decision.cfgKey; // 'ipc:' + kind，或 'ipc:__unknown'
        note(`ipc ${kind || "?"}: ${decision.why} → 重試路徑 ${cfgKey} (${short})`);
        const tid = p.threadId;
        const state = threads.get(tid);
        const current = () => !stopped && backgroundSend && threads.get(tid) === state && !state.handled;
        sweep();
        let tries = 0;
        const schedule = () => setTimeout(async () => {
          if (!current()) return;
          // 次数用完是终止条件，不能持续排队等空闲计数重置。
          const check = brain.decide(cfgKey);
          if (!check.click) {
            if (check.why.endsWith("cooldown")) schedule();
            else note("停止后台重试 " + short + "：" + check.why);
            return;
          }
          const outcome = await sendBackgroundRetry(tid, current, cfgKey);
          if (!current()) return;
          if (outcome === "confirmed") state.handled = true;
          else if (outcome === "cooldown") schedule();
          else if (outcome === "read-failed") {
            if (++tries < RECOVER.attempts) schedule();
            else note("模板恢复失败，已停止重试 " + short);
          }
        }, 2500);
        schedule();
      }
    } else if (d.method === "turn/started" || d.method === "turn/completed"
               || d.method === "thread/compacted" || d.method === "item/started"
               || d.method === "item/completed") {
      const tid = p.threadId;
      if (!tid) return;
      const state = threads.get(tid);
      if (d.method === "turn/started") {
        threads.delete(tid);
        // 新版的出站设置事件不再可靠，上一回合的缓存不能用于新回合。
        if (templates.delete(tid)) saveTemplates();
      } else if (d.method === "turn/completed") {
        if (state && p.turn?.status !== "failed" && (!p.turn?.id || p.turn.id === state.turnId))
          threads.delete(tid);
      } else if (d.method === "thread/compacted" || isContextCompaction(p)) {
        threads.delete(tid);
      } else if (state && p.turn?.status !== "failed" && (!p.turn?.id || p.turn.id === state.turnId)) {
        threads.delete(tid);
      }
    }
  }
  window.addEventListener("message", onIpc, true);

  // ---------- 快取每個 thread 自己送過的 turn/start，當背景重送的模板 ----------
  function loadTemplates() {
    try {
      const raw = localStorage.getItem(TPL_KEY);
      if (!raw) return new Map();
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return new Map();
      return new Map(pruneTemplates(arr, Date.now(), TPL_MAX, TPL_TTL_MS));
    } catch (e) {
      return new Map();
    }
  }
  function saveTemplates() {
    try {
      let kept = pruneTemplates(
        [...templates],
        Date.now(),
        TPL_MAX,
        TPL_TTL_MS,
      );
      let json = JSON.stringify(kept);
      while (json.length > TPL_MAX_BYTES && kept.length > 1) {
        // 太大就砍最舊的
        kept = kept.slice(0, Math.max(1, Math.floor(kept.length / 2)));
        json = JSON.stringify(kept);
      }
      localStorage.setItem(TPL_KEY, json);
    } catch (e) {
      note("模板存檔失敗: " + e);
    }
  }

  const templates = loadTemplates();
  const freshTemplates = new WeakSet();
  function onOutbound(e) {
    const d = e.detail;
    if (!d || d.type !== "mcp-request" || (d.hostId && d.hostId !== "local")) return;
    const rq = d.request;
    if (!rq || rq.method !== "turn/start") return;
    const p = rq.params || {};
    if (!p.threadId) return;
    const tpl = { hostId: d.hostId, at: Date.now() };
    for (const k of TEMPLATE_FIELDS) if (k in p) tpl[k] = p[k];
    freshTemplates.add(tpl);
    templates.set(p.threadId, tpl);
    saveTemplates(); // 立刻落地，熱換/重開都不會丟
  }
  window.addEventListener("codex-message-from-view", onOutbound, true);
  document.addEventListener("codex-message-from-view", onOutbound, true);

  let minimalFallback = false; // 預設關閉：這條路會省略 collaborationMode

  // 26.1218 的通用 Electron 消息入口拒绝 mcp-request。复用页面已经加载的
  // 本地模块和应用服务，不依赖构建时的模块编号，不创建额外的端口或监听宿主分片确认。
  let desktopSend;
  async function getSender() {
    if (desktopSend) return desktopSend;
    if (window.location?.protocol === "app:" && window.location.host === "-") {
      const scripts = document.querySelectorAll('script[type="module"][src]');
      const entry = Array.from(scripts).reverse().find(s =>
        /^app:\/\/-\/assets\/[0-9]+\.[a-f0-9]+\.js$/.test(s.src));
      if (entry) {
        try {
          const bundle = await import(entry.src);
          const cache = bundle.__webpack_require__?.c || {};
          for (const mod of Object.values(cache)) {
            const api = mod?.exports;
            if (!api || !Object.hasOwn(api, "setAppServices") || !Object.hasOwn(api, "appServices")) continue;
            const service = api.appServices?.appServer;
            if (typeof service?.request !== "function") continue;
            desktopSend = ({ type, ...payload }) => service.request(payload);
            note("后台通道：桌面应用服务");
            return desktopSend;
          }
        } catch {
          note("本地入口模块不可用，检查旧版通道");
        }
      }
    }
    const bridge = window.electronBridge;
    if (typeof bridge?.sendMessageFromView !== "function") throw Error("无可用的应用通道");
    return msg => bridge.sendMessageFromView(msg);
  }

  // 应用服务可能直接返回一条消息，也可能稍后通过窗口事件回复。
  // 发送函数完成只表示调用结束，不能据此把回合算作成功。
  const pendingCalls = new Set();
  function exchange(envelope, timeoutMs, beforeSend = () => true) {
    const { id, method } = envelope.request;
    return new Promise(resolve => {
      let done = false;
      function finish(result) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        window.removeEventListener("message", listen, true);
        pendingCalls.delete(cancel);
        resolve(result);
      }
      function fail(reason) {
        if (done) return;
        note(method + "：" + reason);
        finish(null);
      }
      function receive(data) {
        if (done || !data || (data.hostId && data.hostId !== envelope.hostId)) return;
        if (data.type === "mcp-request-delivery" && data.update?.delivery?.requestId === id) {
          fail(data.update.type === "failed" ? "投递失败" : "投递结果未知，停止本次提交");
        } else if (data.type === "mcp-response" && data.message?.id === id) {
          const { result, error } = data.message;
          if (error) fail("服务端拒绝请求，错误码 " + (error.code ?? "未知"));
          else if (result === undefined) fail("响应缺少结果");
          else finish(result);
        }
      }
      const listen = event => receive(ipcData(event));
      const cancel = () => finish(null);
      const timer = setTimeout(() => fail("等待响应超时，结果未知"), timeoutMs);
      pendingCalls.add(cancel);
      window.addEventListener("message", listen, true);
      getSender().then(async send => {
        if (done || stopped || !beforeSend()) return cancel();
        const reply = await send(envelope);
        try {
          if (reply != null) receive(reply);
        } finally {
          reply?.[Symbol.dispose]?.();
        }
      }).catch(error => {
        // 只记录已知的通道错误，避免把 RPC 参数或会话内容写进日志。
        const unsupported = String(error?.message).includes("not implemented in Electron");
        fail(unsupported ? "旧版通道不支持请求 (not implemented in Electron)" : "请求发送失败");
      });
    });
  }

  function rpc(method, params, timeoutMs = 8000, beforeSend) {
    if (stopped) return Promise.resolve(null);
    return exchange({
      type: "mcp-request", hostId: "local", priority: "background",
      request: { id: crypto.randomUUID(), method, params },
    }, timeoutMs, beforeSend);
  }

  async function readThread(threadId) {
    const result = await rpc("thread/read", { threadId, includeTurns: false });
    const info = result?.thread;
    if (!info || info.id !== threadId) return null;
    return info;
  }

  function acceptsRetry(info) {
    if (info.canAcceptDirectInput === false || info.status?.type === "active") {
      note("跳过禁止直接输入或正在运行的会话 " + info.id.slice(0, 8));
      return false;
    }
    return true;
  }

  async function readTemplate(info) {
    if (!info.path || !RECOVER.enabled) return null;
    const file = await rpc("fs/readFile", { path: info.path }, 15000);
    const b64 = file?.dataBase64;
    if (stopped || !b64) return null;
    if (b64.length > RECOVER.maxBytes) {
      note("会话文件超过读取上限 " + info.id.slice(0, 8));
      return null;
    }
    const env = info.environments?.[0];
    const settings = settingsFromRollout(decodeBase64Text(b64));
    const template = templateFromSettings(settings, {
      hostId: "local", cwd: info.cwd || env?.cwd, runtimeWorkspaceRoots: env?.runtimeWorkspaceRoots,
    });
    return template?.collaborationMode ? template : null;
  }

  async function recoverTemplate(threadId) {
    if (stopped || !RECOVER.enabled) return null;
    const info = await readThread(threadId);
    if (stopped || !info || !acceptsRetry(info)) return null;
    try {
      return await readTemplate(info);
    } catch {
      note("会话设置解码失败 " + threadId.slice(0, 8));
      return null;
    }
  }

  const sending = new Set();
  async function sendBackgroundRetry(threadId, current, cfgKey, afterCompact = false) {
    if (!current()) return "cancelled";
    if (sending.has(threadId)) return "cooldown";
    sending.add(threadId);
    const short = threadId.slice(0, 8);
    let decision;
    try {
      const turnId = threads.get(threadId)?.turnId;
      // 同一已加载会话直接继承当前设置，避免重读大文件或用旧模板覆盖它。
      let tpl = afterCompact ? {hostId:"local"} : templates.get(threadId);
      // 仅信任本页刚捕获的设置，或明确归属于当前失败回合的持久化模板。
      if (tpl?.hostId && tpl.hostId !== "local") tpl = null;
      if (!afterCompact && tpl && !freshTemplates.has(tpl) && (!turnId || tpl.turnId !== turnId)) tpl = null;
      if (!tpl && !RECOVER.enabled && !minimalFallback) return "cancelled";
      // 缓存只能复用设置，不能用它判断当前回合是否仍可重试。
      const info = await readThread(threadId);
      if (!current()) return "cancelled";
      if (!info) return "read-failed";
      if (!acceptsRetry(info) || (afterCompact && info.status && info.status.type !== "idle")) return "cancelled";
      let minimal;
      if (!tpl) {
        tpl = await readTemplate(info);
        if (!current()) return "cancelled";
        if (tpl) {
          tpl.at = Date.now();
          tpl.turnId = turnId;
          templates.set(threadId, tpl);
          saveTemplates();
        } else if (minimalFallback && info.cwd) {
          minimal = info;
        } else {
          note("缺少可用的会话设置 " + short);
          return "read-failed";
        }
      }
      const build = tpl ? buildRetryRequest : buildMinimalRetryRequest;
      const msg = build(threadId, tpl || minimal, () => crypto.randomUUID(), () => Date.now());
      let outcome = "failed";
      const result = await exchange(msg, msg.timeoutMs, () => {
        // 最后一次异步等待结束后再检查，保证检查、占位与实际发送在同一轮执行。
        if (!current()) return false;
        if (cfgKey) {
          const check = brain.decide(cfgKey);
          if (!check.click) {
            if (check.why.endsWith("cooldown")) outcome = "cooldown";
            return false;
          }
          decision = check;
          decision.reserve();
        }
        return true;
      });
      if (!result?.turn?.id || stopped) return outcome;
      decision?.commit();
      note("bg turn/start 已确认 " + short + (minimal ? "（最小参数）" : ""));
      return "confirmed";
    } catch {
      note("后台重试准备失败 " + short);
      return "failed";
    } finally {
      decision?.release();
      sending.delete(threadId);
    }
  }

  const usage = makeUsageBar({ rpc, readThread, decodeBase64Text, fiberOf, note });
  const timer = setInterval(sweep, 700);
  const mo = new MutationObserver(() => sweep());
  mo.observe(document, { childList: true, subtree: true });

  window.__codexRetryHook = {
    version: HOOK_VERSION,
    cfg: CFG,
    // 診斷用：背景視窗會不會被 Chromium 節流，看這兩個值有沒有在動
    health: () => ({
      sweeps,
      lastSweepAt,
      visibility: document.visibilityState,
      hidden: document.hidden,
    }),
    stats: () => brain.stats(),
    log: () => log.slice(),
    sweep,
    ipcCfg: IPC_CFG,
    retryTrigger: RETRY_TRIGGER,
    templates: () => Object.fromEntries(templates),
    clearTemplates() {
      templates.clear();
      saveTemplates();
      note("模板已清空");
    },
    setBackgroundSend(v) {
      backgroundSend = !!v;
      note("背景重送 " + (v ? "啟用" : "停用"));
    },
    // 沒有模板的 thread 是否用 thread/read 的最小參數硬送（會省略 collaborationMode）
    setMinimalFallback(v) {
      minimalFallback = !!v;
      note("最小參數退路 " + (v ? "啟用" : "停用"));
    },
    // 沒有模板時要不要從 rollout 的 thread_settings_applied 重建（新版的唯一來源）
    setRecovery(v) {
      RECOVER.enabled = !!v;
      note("模板救援 " + (v ? "啟用" : "停用"));
    },
    // 轮次自动压缩设置。可传 (enabled, rounds) 或 {enabled, rounds}。
    setAutoCompact,
    autoCompactStatus,
    // GUI 和诊断脚本都可用这个别名读取当前设置。
    getAutoCompactStatus: autoCompactStatus,
    setUsageBar: usage.setEnabled,
    usageBarStatus: usage.status,
    recoverTemplate, // 手動救單一 thread（診斷用，例如 recoverTemplate('01a1...')）
    // 手動立刻重試某個 thread（救急/驗證用）：走跟自動路徑完全一樣的邏輯
    async retryNow(threadId) {
      const state = threads.get(threadId);
      const current = () => !stopped && backgroundSend && threads.get(threadId) === state;
      const outcome = await sendBackgroundRetry(threadId, current);
      if (outcome === "confirmed" && state && current()) state.handled = true;
      return outcome === "confirmed";
    },
    rpc, // 唯讀查詢用，例如 rpc('thread/read',{threadId})
    // 目前偵測到有錯誤在身上的 thread（含背景的）
    threads: () => Object.fromEntries(threads),
    stop() {
      if (stopped) return;
      stopped = true;
      usage.stop();
      backgroundSend = false;
      RECOVER.enabled = false;
      clearCompactWork();
      hostDecoder.clear();
      for (const cancel of pendingCalls) cancel();
      clearInterval(timer);
      mo.disconnect();
      window.removeEventListener("message", onIpc, true);
      window.removeEventListener("codex-message-from-view", onOutbound, true);
      document.removeEventListener("codex-message-from-view", onOutbound, true);
      note("stopped");
    },
  };
  note(
    "installed; 上限由 CFG 決定，不吃 app 內建次數" +
      "；載入 " +
      templates.size +
      " 筆模板",
  );
  setTimeout(reconcileCompactCounts, 0);
})();
