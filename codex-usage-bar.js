// 用量条只读取已完成回答的标识和用量。主脚本组装时在同一作用域内加载。
const usageKeys = ['input', 'cached', 'write', 'output'];
const validCount = n => Number.isSafeInteger(n) && n >= 0;
function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const value = {
    input: raw.inputTokens ?? raw.input_tokens,
    cached: raw.cachedInputTokens ?? raw.cached_input_tokens,
    write: raw.cacheWriteInputTokens ?? raw.cache_write_input_tokens ?? 0,
    output: raw.outputTokens ?? raw.output_tokens,
  };
  if (!usageKeys.every(k => validCount(value[k])) || value.cached + value.write > value.input) return null;
  const other = raw.otherInputTokens ?? raw.other_input_tokens ?? 0;
  if (other !== 0) value.unclassified = true;
  return value;
}

// 单位为美元/百万 Token。按每次请求选费率，不用整轮的累计输入判断长上下文。
// https://developers.openai.com/api/docs/pricing/ （2026-12-23）
function priceUsage(model, tier, counts, at, long = counts.input > 272000) {
  if (counts.unclassified || !['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol'].includes(model)) return null;
  let scale;
  switch (tier) {
    case 'standard': case 'default': case 'auto': case '': scale = 1; break;
    case 'fast': case 'priority': scale = 2; break;
    case 'batch': scale = 0.5; break;
    case 'ultrafast':
      if (model === 'gpt-6.3-astra' || !Number.isFinite(at)) return null;
      scale = at < Date.UTC(2027, 2, 1, 8) ? 3 : 6;
      break;
    default: return null;
  }
  if (model === 'gpt-6.2-sol') scale *= 0.25;
  const [input, cached, write, output] = long ? [16, 0.8, 20, 60] : [8, 0.4, 10, 40];
  return ((counts.input - counts.cached - counts.write) * input + counts.cached * cached +
    counts.write * write + counts.output * output) * scale / 1e6;
}

function usageMetadata(source) {
  const cfg = source?.collaborationMode?.settings ?? source?.collaboration_mode?.settings;
  const clean = v => typeof v === 'string' && /^[a-z0-9._-]{1,80}$/i.test(v) ? v.toLowerCase() : '';
  return {
    model: clean(source?.model ?? cfg?.model),
    effort: clean(source?.effort ?? source?.reasoningEffort ?? source?.reasoning_effort ?? cfg?.reasoningEffort ?? cfg?.reasoning_effort),
    tier: clean(source?.serviceTier ?? source?.service_tier ?? source?.tier),
  };
}

function boundedSet(map, key, value, limit) {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value);
}

function newUsageTurn(id, startedAt, meta) {
  return { id, startedAt, ...meta, input: 0, cached: 0, write: 0, output: 0,
    complete: true, requests: 0, buckets: {}, durationMs: null, done: false };
}

// 同一个 total 会随额度变化重复上报。last 才是本次请求，不能把历史会话累计再加一次。
function addUsage(turn, last, total, previous) {
  if (!total) { turn.complete = false; return; }
  // 迟到的旧通知和累计值没有变化的通知一样，不再重复入账。
  if (previous && usageKeys.every(k => total[k] <= previous[k])) return;
  if (!last) { turn.complete = false; return total; }
  if (previous && !usageKeys.every(k => total[k] - previous[k] === last[k])) turn.complete = false;
  if (usageKeys.some(k => last[k] > total[k])) { turn.complete = false; return; }
  turn.requests++;
  for (const k of usageKeys) turn[k] += last[k];
  // 按请求当时的模型、档位和上下文长度分组，避免轮中切换影响之前的费用。
  const long = last.input > 272000;
  const group = JSON.stringify([turn.model, turn.tier, long]);
  const bucket = turn.buckets[group] ??=
    { model: turn.model, tier: turn.tier, long, input: 0, cached: 0, write: 0, output: 0 };
  if (last.unclassified) bucket.unclassified = true;
  for (const k of usageKeys) bucket[k] += last[k];
  return total;
}

function usageFee(turn) {
  if (!turn.complete || !turn.requests) return null;
  let fee = 0;
  for (const bucket of Object.values(turn.buckets)) {
    const part = priceUsage(bucket.model, bucket.tier, bucket, turn.startedAt, bucket.long);
    if (part == null) return null;
    fee += part;
  }
  return fee;
}

function applyUsageMetadata(turn, source, fillOnly = false) {
  const meta = usageMetadata(source);
  for (const k of ['model', 'effort', 'tier']) {
    if (!meta[k] || (fillOnly && turn[k])) continue;
    turn[k] = meta[k];
    // 只有同轮历史或回答行补全的字段可追溯填入；实时切换只影响后续请求。
    if (fillOnly && k !== 'effort') {
      for (const bucket of Object.values(turn.buckets)) if (!bucket[k]) bucket[k] = meta[k];
    }
  }
}

// 历史只提取本地会话的轮次、时间、设置和计数，不保存消息、路径或工具内容。
function usageHistory(text, threadId) {
  const snapshots = new Map();
  let active, previous, settings = {};
  for (const line of text.split('\n')) {
    if (!/"type"\s*:\s*"(?:session_meta|event_msg|turn_context)"/.test(line.slice(0, 160))) continue;
    let event;
    try { event = JSON.parse(line); } catch { if (active) active.complete = false; continue; }
    const p = event.payload;
    if (!p) continue;
    if (event.type === 'session_meta' && p.id && p.id !== threadId) return new Map();
    if (event.type === 'turn_context') {
      if (active && p.turn_id === active.id) applyUsageMetadata(active, p);
      continue;
    }
    if (event.type !== 'event_msg') continue;
    switch (p.type) {
      case 'thread_settings_applied':
        if (p.thread_id && p.thread_id !== threadId) break;
        settings = usageMetadata(p.thread_settings);
        if (active) applyUsageMetadata(active, settings);
        break;
      case 'task_started':
        active = newUsageTurn(p.turn_id, p.started_at * 1000, usageMetadata(settings));
        break;
      case 'token_count': {
        const total = normalizeUsage(p.info?.total_token_usage);
        if (!active) previous = total ?? previous;
        else previous = addUsage(active, normalizeUsage(p.info?.last_token_usage), total, previous) || previous;
        break;
      }
      case 'turn_aborted': active = null; break;
      case 'task_complete':
        if (!active || active.id !== p.turn_id) break;
        if (!p.error && active.requests) {
          active.durationMs = p.duration_ms ?? (p.completed_at - p.started_at) * 1000;
          active.done = true;
          boundedSet(snapshots, active.id, active, 500);
        }
        active = null;
        break;
    }
  }
  return snapshots;
}

// 统计条放在操作行内、原有按钮组之外，避免随按钮的悬停透明度一起消失。
const USAGE_CSS = `
[data-cngu-usage] {
  flex: 1 1 235px; min-width: 0; max-width: 100%; container: cngu / inline-size;
  box-sizing: border-box; padding-inline: 5px 7px; user-select: none;
  --ink: #69516b; --accent: #a33162; --hit: #08755b; --money: #7142ab;
  --pink: #fce5ef; --peach: #ffeedf; --line: #fff8fc; --heart: #d783a9;
}
[data-final-response] > [data-cngu-usage] {flex: none; align-self: stretch; margin-top: 6px}
[data-cngu-usage] .cngu-pill {
  box-sizing: border-box; position: relative; margin-inline-start: auto;
  display: flex; align-items: center; justify-content: flex-end; flex-wrap: wrap;
  width: fit-content; max-width: 100%; padding: 3px 11px 3px 9px; border-radius: 15px;
  border: 1px solid var(--line); box-shadow: 0 2px 8px #bd608b18;
  background: linear-gradient(105deg,var(--pink) 5%,var(--pink) 72%,var(--peach));
  font: 12px/17px 'Segoe UI','Microsoft YaHei UI',sans-serif; font-variant-numeric: tabular-nums;
  color: var(--ink); cursor: help;
}
[data-cngu-usage] .cngu-pill::after {
  content: '🌸'; font-size: 14px; position: absolute; inset-inline-end: -6px; top: -5px; transform: rotate(15deg);
}
[data-cngu-usage] .cngu-pill span {white-space: nowrap; max-width: 100%; overflow: hidden; text-overflow: ellipsis}
[data-cngu-usage] .cngu-pill span:not(:first-child)::before {content:'♥'; color:var(--heart); font-size: 9px; margin-inline:4px}
[data-cngu-usage] .cngu-break {display:none}
[data-cngu-usage] .cngu-pill b {font-weight: 650; color:var(--accent)}
[data-cngu-usage] .cngu-pill [data-field=cache] b {color:var(--hit)}
[data-cngu-usage] .cngu-pill [data-field=fee] b {color:var(--money)}
@container cngu (max-width: 600px) {
  [data-cngu-usage] .cngu-pill {font-size:11px; padding-inline:7px 10px}
  [data-cngu-usage] .cngu-pill span:not(:first-child)::before {margin-inline:3px}
  [data-cngu-usage] :is([data-field=model],[data-field=effort],[data-field=speed],[data-field=duration]) small {display:none}
}
[data-cngu-usage] small {font-size:inherit}
@container cngu (max-width: 490px) {
  [data-cngu-usage] [data-field=fee] small {display:none}
  [data-cngu-usage] [data-field=fee] b::before {content:'≈'}
  [data-cngu-usage] .cngu-pill span:not(:first-child)::before {margin-inline:2px}
}
@container cngu (max-width: 420px) {
  [data-cngu-usage] .cngu-pill {justify-content:center;border-radius:12px}
  [data-cngu-usage] .cngu-break {display:block;flex-basis:100%;height:0}
  [data-cngu-usage] .cngu-pill span:not(:first-child)::before {margin-inline:3px}
  [data-cngu-usage] .cngu-pill span[data-field=tokens]::before {content:none}
}
@media (prefers-color-scheme:dark) {
  [data-cngu-usage] {--ink:#dbc4d3;--accent:#ffa6ca;--hit:#7fe5c4;--money:#cfb1ff;--pink:#34232f;--peach:#432c2a;--line:#613b50}
}
.dark [data-cngu-usage], [data-theme=dark] [data-cngu-usage] {
  --ink:#dbc4d3;--accent:#ffa6ca;--hit:#7fe5c4;--money:#cfb1ff;--pink:#34232f;--peach:#432c2a;--line:#613b50;
}`;

function usageLabel(turn) {
  const seconds = turn.durationMs / 1000;
  const fee = usageFee(turn);
  const tokens = turn.input + turn.output;
  const duration = seconds >= 60 ? Math.floor(seconds / 60) + '分' + Math.floor(seconds % 60) + '秒'
    : seconds > 0 ? Math.max(1, Math.round(seconds)) + '秒' : '—';
  const groups = Object.values(turn.buckets);
  const models = [...new Set(groups.map(b => b.model))];
  const tiers = [...new Set(groups.map(b => ['', 'default', 'auto'].includes(b.tier) ? 'Standard' : b.tier))];
  const model = models.length > 1 ? '多模型' : (models[0] || turn.model).replace(/^gpt-([0-9.]+)-(astra|sol)$/, (_, v, name) => v + ' ' + (name === 'sol' ? 'Sol' : 'Astra'));
  const fields = [
    ['model', '模型', model || '未知'],
    ['effort', '强度', turn.effort ? turn.effort[0].toUpperCase() + turn.effort.slice(1) : '—'],
    ['speed', '均速', seconds > 0 && turn.complete ? (turn.output / seconds).toFixed(1) + ' tok/s' : '—'],
    ['duration', '用时', duration],
    ['tokens', turn.complete ? '总Token' : '已知Token', tokens >= 1e6 ? (tokens / 1e6).toFixed(2) + 'm'
      : tokens >= 1000 ? (tokens / 1000).toFixed(1) + 'k' : String(tokens)],
    ['cache', '缓存', turn.input ? (turn.cached * 100 / turn.input).toFixed(1) + '%' : '—'],
    ['fee', '预估', fee == null ? '金额缺失' : '$' + fee.toFixed(fee < 0.01 ? 6 : 4)],
  ];
  const title = [fields.map(([, label, value]) => label + ' ' + value).join(' · '),
    '本轮 ' + turn.requests + ' 次请求，输入 ' + turn.input + '，缓存读取 ' + turn.cached +
    '，缓存写入 ' + turn.write + '，输出 ' + turn.output + '。均速按整轮耗时计算。',
    !turn.complete ? '用量不完整，暂不估价。' : fee == null ? '模型、服务档位或用量分类缺失，暂不估价。'
      : '按 ' + tiers.join(' / ') + ' 估算 $' + fee.toFixed(6) +
        '，缓存写入按 30 分钟单价，不含工具与区域加价。',
  ].join('\n');
  return { fields, title };
}

function paintUsage(parent, turn, node) {
  const { fields, title } = usageLabel(turn);
  if (node?.title === title && node.parentElement === parent && node.firstElementChild) return node;
  const bar = node || document.createElement('div');
  bar.dataset.cnguUsage = '';
  bar.setAttribute('data-markdown-copy', 'ignore');
  bar.setAttribute('role', 'note');
  bar.setAttribute('aria-label', title);
  bar.title = title;
  const pill = document.createElement('div');
  pill.className = 'cngu-pill';
  for (const [key, name, value] of fields) {
    if (key === 'tokens') {
      const divider = document.createElement('i');
      divider.className = 'cngu-break';
      pill.append(divider);
    }
    const field = document.createElement('span');
    field.dataset.field = key;
    const label = document.createElement('small');
    label.textContent = name + ' ';
    const bold = document.createElement('b');
    bold.textContent = value;
    field.append(label, bold);
    pill.append(field);
  }
  bar.replaceChildren(pill);
  if (bar.parentElement !== parent) parent.append(bar);
  return bar;
}

function makeUsageBar({rpc, readThread, decodeBase64Text, fiberOf, note}) {
  const toggleKey = 'codexRetryHook.usage.enabled.v1';
  const selector = '[data-final-response="true"][data-completed-response-item][data-response-update-thread][data-response-update-turn]';
  const turns = new Map(), settings = new Map(), totals = new Map(), active = new Map();
  const attempted = new Map(), loading = new Set();
  const key = (thread, turn) => JSON.stringify([thread, turn]);
  let enabled = false, stopped = false, generation = 0, observer, timer, style;

  function onEvent(method, p) {
    if (!enabled || !p.threadId) return;
    const tid = p.threadId;
    if (method === 'thread/settings/updated') {
      boundedSet(settings, tid, usageMetadata(p.threadSettings), 100);
      const pending = active.get(tid);
      if (pending) applyUsageMetadata(pending, p.threadSettings);
      return;
    }
    if (method !== 'turn/started' && method !== 'turn/completed' && method !== 'thread/tokenUsage/updated') return;
    const id = p.turnId || p.turn?.id;
    if (!id) return;
    const k = key(tid, id);
    let turn = turns.get(k);
    if (method === 'turn/started') {
      if (turn) return;
      turn = newUsageTurn(id, p.turn.startedAt * 1000 || Date.now(), usageMetadata(settings.get(tid)));
      applyUsageMetadata(turn, p.turn);
      boundedSet(turns, k, turn, 500);
      boundedSet(active, tid, turn, 100);
      return;
    }
    if (method === 'thread/tokenUsage/updated') {
      const total = normalizeUsage(p.tokenUsage?.total);
      // 中途开启时只建立累计基线，已缺失的请求由完整历史恢复。
      if (!turn) {
        const previous = totals.get(tid);
        if (!active.has(tid) && total && (!previous || usageKeys.every(k => total[k] >= previous[k]))) {
          boundedSet(totals, tid, total, 100);
        }
        return;
      }
      if (turn.done || active.get(tid) !== turn) return;
      const next = addUsage(turn, normalizeUsage(p.tokenUsage?.last), total, totals.get(tid));
      if (next) boundedSet(totals, tid, next, 100);
      return;
    }
    if (turn?.done) return;
    if (turn && active.get(tid) === turn) active.delete(tid);
    if (p.turn?.status !== 'completed' || p.turn.error) {
      turns.delete(k);
      return;
    }
    if (turn) {
      applyUsageMetadata(turn, p.turn, true);
      turn.durationMs = p.turn.durationMs ?? Math.max(0, Date.now() - turn.startedAt);
      turn.done = true;
    }
    attempted.delete(tid);
    schedule();
  }

  // 已加载的回复才需要回填。只接受该本地会话自身的记录文件，读取前先核对大小。
  async function hydrate(tid) {
    if (loading.has(tid) || attempted.has(tid) || !/^[a-f0-9-]{36}$/i.test(tid)) return;
    const epoch = generation;
    const current = () => enabled && generation === epoch;
    loading.add(tid);
    boundedSet(attempted, tid, true, 100);
    try {
      const info = await readThread(tid);
      const path = info?.path;
      if (!current() || info?.id !== tid || typeof path !== 'string') return;
      const name = path.split(/[\\/]/).pop();
      if (!name.startsWith('rollout-') || !name.endsWith('-' + tid + '.jsonl')) return;
      const meta = await rpc('fs/getMetadata', {path});
      const size = meta?.sizeBytes ?? meta?.size;
      if (!current() || !meta?.isFile || meta.isSymlink || !validCount(size) || size > 16000000) return;
      const file = await rpc('fs/readFile', {path}, 15000);
      if (!current() || !file?.dataBase64 || file.dataBase64.length > 22000000) return;
      const history = usageHistory(decodeBase64Text(file.dataBase64), tid);
      for (const [id, turn] of history) {
        const k = key(tid, id), existing = turns.get(k);
        if (!existing || (existing.done && (!existing.requests || (!existing.complete && turn.complete)))) {
          if (existing) applyUsageMetadata(turn, existing, true);
          boundedSet(turns, k, turn, 500);
        } else if (existing.done) {
          // 计数已经完整时只补缺失字段，避免历史设置覆盖本轮明确上报的档位。
          applyUsageMetadata(existing, turn, true);
        }
      }
      if (history.size) schedule();
    } catch { if (current()) note('无法恢复用量历史，保留实时统计'); }
    finally { if (current()) loading.delete(tid); }
  }

  // 旧版通知没有模型信息时，仅从同一条回答的已匹配轮次补全元数据。
  function fillFromRow(root, tid, turn) {
    for (let f = fiberOf(root), i = 0; f && i < 55; i++, f = f.return) {
      const data = f.memoizedProps?.turn;
      if (data?.turnId !== turn.id || data.params?.threadId !== tid) continue;
      applyUsageMetadata(turn, {model: data.requestedModel ?? data.params.model,
        effort: data.requestedReasoningEffort ?? data.params.effort, serviceTier: data.params.serviceTier}, true);
      break;
    }
  }

  function refresh() {
    const keep = new Set();
    for (const root of document.querySelectorAll(selector)) {
      const {responseUpdateHost: host, responseUpdateThread: tid, responseUpdateTurn: id} = root.dataset;
      if (host !== 'local' || !tid || !id) continue;
      const turn = turns.get(key(tid, id));
      if (turn && !turn.done) continue;
      if (!turn?.requests || !turn.complete || !turn.model || !turn.tier || !turn.effort) hydrate(tid);
      if (!turn?.requests) continue;
      if (!turn.model || !turn.effort || !turn.tier) fillFromRow(root, tid, turn);
      const parent = root.querySelector(':scope > .turn-action-controls') || root;
      let node = root.querySelector('[data-cngu-usage]');
      if (!style?.isConnected) {
        style = document.createElement('style');
        style.textContent = USAGE_CSS;
        (document.head || document.documentElement).append(style);
      }
      node = paintUsage(parent, turn, node);
      keep.add(node);
    }
    for (const node of document.querySelectorAll('[data-cngu-usage]')) if (!keep.has(node)) node.remove();
  }

  function schedule() {
    if (!enabled || timer != null) return;
    timer = setTimeout(() => {
      timer = null;
      if (!enabled) return;
      try { refresh(); } catch { note('用量条暂时无法定位回答，等待界面更新'); }
    }, 60);
  }
  function status() { return {enabled, snapshots: turns.size, pending: loading.size}; }
  function setEnabled(value, persist = true) {
    if (stopped || typeof value !== 'boolean') return status();
    if (persist) {
      try { localStorage.setItem(toggleKey, String(value)); } catch { /* 仍可用于本次窗口 */ }
    }
    if (value === enabled) return status();
    enabled = value;
    generation++;
    if (enabled) {
      observer = new MutationObserver(schedule);
      observer.observe(document, {subtree:true, childList:true, attributes:true, attributeFilter:[
        'data-final-response', 'data-completed-response-item', 'data-response-update-thread', 'data-response-update-turn',
        'data-response-update-host',
      ]});
      schedule();
    } else {
      observer?.disconnect();
      clearTimeout(timer);
      timer = null;
      for (const node of document.querySelectorAll('[data-cngu-usage]')) node.remove();
      style?.remove();
      attempted.clear(); loading.clear(); settings.clear(); totals.clear(); active.clear();
      for (const [k, turn] of turns) if (!turn.done) turns.delete(k);
    }
    return status();
  }
  let initialEnabled = true;
  try { initialEnabled = localStorage.getItem(toggleKey) !== 'false'; } catch { /* 无本地存储时使用默认值 */ }
  setEnabled(initialEnabled, false);
  return {onEvent, setEnabled, status, stop() { setEnabled(false, false); stopped = true; turns.clear(); }};
}

if (typeof window === 'undefined' && typeof module !== 'undefined') {
  module.exports = {normalizeUsage, priceUsage, usageHistory, usageLabel, usageFee};
}
