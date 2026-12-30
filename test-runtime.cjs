// 用隔离的浏览器环境回放真实限流通知，覆盖模板恢复和自动重送整条路径。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const THREAD_ID = '01a1ced4-5ce1-77e1-9d81-e664960af5e0';
const TURN_ID = '01a1cf30-7075-7562-b739-5d8e560574f9';
const RATE_ERROR = 'rate limit exceeded: Your requests to gpt-6.1-sol for gpt-6.1-sol in eastus2 have exceeded token rate limit.';
const SETTINGS = {
  cwd: 'C:\\work\\project',
  runtime_workspace_roots: ['C:\\work\\project'],
  collaboration_mode: { mode: 'plan', settings: { model: 'gpt-6.1-sol', reasoning_effort: 'high', developer_instructions: '保留原来的计划模式' } },
  personality: 'friendly',
  service_tier: 'default',
};
const SECOND_THREAD = 'bbbbbbbb-aaaa-bbbb-cccc-aaaaaaaaaaaa';
const LIMITED = { responseTooManyFailedAttempts: { httpStatusCode: 429 } };
const LIMIT_KEY = 'ipc:responseTooManyFailedAttempts';

function chunkMessage(message, transferId, { stringReferences = false, referenceMinLength = 0, chunkSize = 19 } = {}) {
  const tokens = [];
  const stringIds = new Map();
  let nextStringId = 0;
  function string(value, target) {
    const canReference = stringReferences && target === 'value' && value.length >= referenceMinLength;
    if (canReference && stringIds.has(value)) {
      tokens.push({ type: 'string-ref', id: stringIds.get(value) });
      return;
    }
    tokens.push({ type: 'string-start', target });
    for (let offset = 0; offset < value.length; offset += chunkSize) {
      tokens.push({ type: 'string-chunk', value: value.slice(offset, offset + chunkSize) });
    }
    const id = canReference ? nextStringId++ : undefined;
    if (id !== undefined) stringIds.set(value, id);
    tokens.push({ type: 'string-end', ...(id === undefined ? {} : { id }) });
  }
  function value(item) {
    if (Array.isArray(item)) {
      tokens.push({ type: 'array-start' });
      item.forEach(value);
      tokens.push({ type: 'container-end' });
    } else if (item !== null && typeof item === 'object') {
      tokens.push({ type: 'object-start' });
      for (const [key, child] of Object.entries(item)) { string(key, 'key'); value(child); }
      tokens.push({ type: 'container-end' });
    } else if (typeof item === 'string') string(item, 'value');
    else tokens.push({ type: 'value', value: item });
  }
  value(message);
  const marker = 'codex-host-chunked-message-v1';
  const packets = [{ marker, kind: 'start', transferId, sequence: 0 }];
  for (let offset = 0; offset < tokens.length; offset += 4) {
    packets.push({ marker, kind: 'chunk', transferId, sequence: packets.length, tokens: tokens.slice(offset, offset + 4) });
  }
  packets.push({ marker, kind: 'end', transferId, sequence: packets.length });
  return packets;
}

function createRuntime({ chunked = true, chunkedThread = false, directInput = true,
                         settings = SETTINGS, responseDelay = 0, startDelay = 0, stored = new Map(),
                         startOutcome = 'success', rejectRead = false, importModuleDynamically,
                         history, compactError = false, threadStatus, readItems, latestTurn } = {}) {
  let clock = 1_000_000;
  let nextId = 0;
  const listeners = new Map();
  const timers = new Map();
  const requests = [];
  const startTimes = [];
  function addEventListener(type, handler) {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type).add(handler);
  }
  function removeEventListener(type, handler) { listeners.get(type)?.delete(handler); }
  function emit(type, event) { for (const handler of [...(listeners.get(type) || [])]) handler(event); }
  function schedule(handler, delay = 0) {
    const id = ++nextId;
    timers.set(id, { at: clock + delay, handler });
    return id;
  }
  const window = { addEventListener, removeEventListener };
  window.electronBridge = {
    sendMessageFromView(message) {
      requests.push(message);
      if (message.type === 'mcp-request' && message.request.method === 'thread/read') {
        if (rejectRead) return Promise.reject(new Error('"mcp-request" is not implemented in Electron.'));
        const sharedLongString = chunkedThread ? 'x'.repeat(524_289) : undefined;
        const response = { type: 'mcp-response', message: {
          id: message.request.id,
          result: { thread: { id: message.request.params.threadId, cwd: settings.cwd, status: threadStatus,
            path: history ? 'C:\\sessions\\rollout-test-' + message.request.params.threadId + '.jsonl' : 'C:\\sessions\\rollout.jsonl',
            environments: [{ cwd: settings.cwd }], canAcceptDirectInput: directInput,
            ...(chunkedThread ? { retainedInstructions: sharedLongString, repeatedInstructions: sharedLongString } : {}) } },
        } };
        const packets = chunkedThread ? chunkMessage(response, message.request.id, {
          stringReferences: true, referenceMinLength: 524_289, chunkSize: 300_000,
        }) : [response];
        packets.forEach((data, index) => schedule(() => emit('message', { data }), responseDelay + index));
      } else if (message.request?.method === 'thread/items/read' || message.request?.method === 'thread/turns/list') {
        const {id, method, params} = message.request;
        const result = method === 'thread/items/read' ? readItems?.(params) : latestTurn?.(params);
        const reply = result ? {id, result} : {id, error:{code:-32601}};
        schedule(() => emit('message', {data:{type:'mcp-response', message:reply}}), responseDelay);
      } else if (message.type === 'mcp-request' && message.request.method === 'fs/getMetadata') {
        const result = { isFile: true, isSymlink: false, sizeBytes: Buffer.byteLength(history || '') };
        schedule(() => emit('message', {data:{type:'mcp-response', message:{id: message.request.id, result}}}), responseDelay);
      } else if (message.type === 'mcp-request' && message.request.method === 'fs/readFile') {
        const response = { type: 'mcp-response', message: { id: message.request.id, result: {
          dataBase64: Buffer.from(history || JSON.stringify({ type: 'event_msg', payload: {
            type: 'thread_settings_applied', thread_settings: settings,
          } })).toString('base64'),
        } } };
        const packets = chunked ? chunkMessage(response, message.request.id) : [response];
        packets.forEach((data, index) => schedule(() => emit('message', { data }), responseDelay + index));
      } else if (message.type === 'mcp-request' && message.request.method === 'turn/start') {
        startTimes.push(clock);
        const id = message.request.id;
        // 传输层异步拒绝、服务端明确拒绝、接收后未返回结果是三种不同情况。
        if (startOutcome === 'reject') return Promise.reject(new Error('transport unavailable'));
        if (startOutcome === 'silent') return Promise.resolve();
        const reply = startOutcome === 'error'
          ? { id, error: { code: -32602, message: 'invalid parameters' } }
          : { id, result: { turn: { id: 'started-' + id, status: 'inProgress' } } };
        schedule(() => emit('message', { data: { type: 'mcp-response', hostId: 'local', message: reply } }), startDelay);
      } else if (message.type === 'mcp-request' && message.request.method === 'thread/compact/start') {
        const id = message.request.id;
        schedule(() => emit('message', { data: { type: 'mcp-response', hostId: 'local',
          message: compactError ? {id, error: {code:-32600}} : {id, result:{}} } }), startDelay);
      }
      // 新版应用以 start / chunk / end 分片传回大文件，旧脚本因此误判没有响应。
      return Promise.resolve();
    },
  };
  const context = vm.createContext({
    window,
    Symbol, // 与宿主共用 Symbol.dispose，模拟桌面版对直接回包的释放约定。
    document: { addEventListener() {}, removeEventListener() {}, querySelectorAll: () => [], documentElement: {} },
    localStorage: stored && { getItem: key => stored.get(key) ?? null, setItem: (key, value) => stored.set(key, value) },
    MutationObserver: class { observe() {} disconnect() {} },
    crypto: { randomUUID: () => `test-${++nextId}` },
    console: { log() {} },
    setTimeout: schedule,
    clearTimeout: id => timers.delete(id),
    setInterval: () => ++nextId,
    clearInterval() {},
    Date: class extends Date {
      constructor(...args) { super(...(args.length ? args : [clock])); }
      static now() { return clock; }
    },
    atob: text => Buffer.from(text, 'base64').toString('binary'),
    TextDecoder,
    Uint8Array,
  });
  const source = fs.readFileSync(require.resolve('./codex-retry-hook.js'), 'utf8')
    .replace('/* USAGE_BAR_MODULE */', () => fs.readFileSync(require.resolve('./codex-usage-bar.js'), 'utf8'));
  vm.runInContext(source, context, { importModuleDynamically });
  return {
    hook: window.__codexRetryHook,
    window,
    requests,
    startTimes,
    starts: () => requests.filter(m => m.request?.method === 'turn/start'),
    document: context.document,
    emit,
    async advance(duration) {
      const end = clock + duration;
      for (let i = 0; i < 200; i++) {
        // 清空 Promise 链，再运行下一笔计时器；不需要真实等待。
        await new Promise(resolve => setImmediate(resolve));
        const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > end) { clock = end; return; }
        timers.delete(next[0]);
        clock = next[1].at;
        next[1].handler();
      }
      throw new Error('诊断计时器循环没有结束');
    },
  };
}

function fail(runtime, { threadId = THREAD_ID, turnId = TURN_ID, errorKind = LIMITED,
                         errorMessage = 'last status: 429 Too Many Requests', willRetry = false, chunkedError = false } = {}) {
  const notification = { type: 'mcp-notification', method: 'error', params: {
    threadId, turnId, willRetry,
    error: { message: errorMessage, codexErrorInfo: errorKind },
  } };
  const packets = chunkedError ? chunkMessage(notification, 'error-transfer') : [notification];
  packets.forEach(data => runtime.emit('message', { data }));
}

function newTurn(runtime) {
  runtime.emit('message', { data: { type: 'mcp-notification', method: 'turn/started', params: {
    threadId: THREAD_ID, turn: { id: 'next-turn', status: 'inProgress' },
  } } });
}

async function replay({ chunked = true, chunkedThread = false, chunkedError = false, willRetry = false,
                        directInput = true, errorKind = 'rateLimitExceeded', errorMessage = RATE_ERROR,
                        settings = SETTINGS } = {}) {
  const runtime = createRuntime({ chunked, chunkedThread, directInput, settings });
  fail(runtime, { errorKind, errorMessage, willRetry, chunkedError });
  await runtime.advance(60_000);
  return { runtime, starts: runtime.starts() };
}

async function testDelivery() {
  const rejected = createRuntime({ rejectRead: true });
  fail(rejected);
  await rejected.advance(3000);
  assert.ok(rejected.hook.log().some(line => line.includes('not implemented')),
    '应立即记录模板读取被拒的原因，不能等待八秒后误报超时');
  assert.equal(rejected.starts().length, 0);

  const delayed = createRuntime({ startDelay: 2000, chunked: false });
  fail(delayed);
  await delayed.advance(3000);
  assert.equal(delayed.starts().length, 1);
  delayed.emit('message', { data: { type: 'mcp-response', message: { id: 'unrelated', result: { turn: { id: 'other' } } } } });
  await delayed.advance(100);
  assert.equal(delayed.hook.stats()[LIMIT_KEY], undefined, '其他请求的响应不能作为发送成功的依据');
  assert.ok(!delayed.hook.threads()[THREAD_ID]?.handled, '尚未确认时不能标记已处理');
  await delayed.advance(2000);
  assert.equal(delayed.hook.stats()[LIMIT_KEY]?.n, 1, '收到匹配的成功响应后计数一次');

  for (const outcome of ['reject', 'error', 'silent']) {
    const runtime = createRuntime({ startOutcome: outcome, chunked: false });
    fail(runtime);
    await runtime.advance(90_000);
    assert.ok(runtime.starts().length >= 1, outcome + ' 必须实际尝试启动回合');
    assert.equal(runtime.hook.stats()[LIMIT_KEY], undefined, outcome + ' 不能算发送成功');
    if (outcome === 'silent') {
      assert.equal(runtime.starts().length, 1, '未能确认发送结果时禁止自动重复提交');
    } else {
      assert.ok(!runtime.hook.threads()[THREAD_ID]?.handled, outcome + ' 不能标记为已处理');
    }
  }
  console.log('ok  (读取被拒、回合发送延迟、异步拒绝、服务端错误与结果未知)');
}

async function testThreadIsolation() {
  const runtime = createRuntime({ chunked: false });
  fail(runtime);
  fail(runtime, { threadId: SECOND_THREAD });
  let clicks = 0;
  runtime.document.querySelectorAll = () => [{
    offsetParent: {}, innerText: '重试', click() { clicks++; },
    '__reactFiber$test': { memoizedProps: { id: 'localConversation.serverOverloaded.retry' } },
  }];
  runtime.hook.sweep();
  runtime.document.querySelectorAll = () => [];
  newTurn(runtime);
  await runtime.advance(60_000);
  assert.equal(clicks, 1, '当前会话只点击一次');
  assert.deepEqual(runtime.starts().map(m => m.request.params.threadId), [SECOND_THREAD],
    '当前会话点击重试不能取消另一个会话的后台任务');

  const noEffect = createRuntime({ chunked: false });
  let attempts = 0;
  const button = {
    offsetParent: {}, innerText: '重试', click() { attempts++; },
    '__reactFiber$test': { memoizedProps: {
      id: 'localConversation.serverOverloaded.retry', target: { threadKey: { threadId: THREAD_ID } }, turnId: TURN_ID,
    } },
  };
  noEffect.document.querySelectorAll = selector => selector.startsWith('button') ? [button] : [];
  fail(noEffect);
  await noEffect.advance(1800);
  noEffect.hook.sweep();
  await noEffect.advance(5000);
  assert.equal(attempts, 1, '同一错误的按钮已点击，等待回合启动时不能反复点击');
  assert.equal(noEffect.starts().length, 1, '点击后未启动回合且会话空闲时，仍应后台接手');

  for (const change of ['新回合开始', '配额耗尽']) {
    const pending = createRuntime({ responseDelay: 100, chunked: false });
    fail(pending);
    await pending.advance(2510);
    assert.equal(pending.requests[0]?.request.method, 'thread/read', '变更必须发生在读取模板期间');
    if (change === '新回合开始') newTurn(pending);
    else fail(pending, { errorKind: 'usageLimitExceeded' });
    await pending.advance(60_000);
    assert.equal(pending.starts().length, 0, change + '后必须取消过期重试');
  }
  console.log('ok  (前台按钮不影响后台会话，读取期间新回合与永久错误均取消过期任务)');
}

async function testLimits() {
  const concurrent = createRuntime({ chunked: false, responseDelay: 100 });
  fail(concurrent);
  await concurrent.advance(25);
  fail(concurrent, { threadId: SECOND_THREAD });
  await concurrent.advance(60_000);
  const times = concurrent.startTimes;
  assert.equal(times.length, 2, '两个会话都必须发起一次重试');
  assert.ok(times[1] - times[0] >= 1500, '并发恢复模板后实际发送间隔仍应至少 1500 毫秒');
  assert.equal(concurrent.hook.stats()[LIMIT_KEY]?.n, 2, '并发恢复的两次发送必须分别计数');

  const limited = createRuntime({ chunked: false });
  for (let i = 0; i < 6; i++) {
    fail(limited, { errorKind: 'other', turnId: 'unknown-' + i });
    await limited.advance(31_000);
  }
  assert.equal(limited.starts().length, 5, '未知错误最多重试五次');
  await limited.advance(60_000);
  assert.equal(limited.starts().length, 5, '达到上限后不能继续排队等计数重置');
  console.log('ok  (并发实际发送间隔、计数与未知错误上限)');
}

async function testTemplateRefresh() {
  const settings = { ...SETTINGS };
  const changed = createRuntime({ settings, chunked: false });
  fail(changed);
  await changed.advance(8000);
  assert.equal(changed.starts()[0]?.request.params.collaborationMode.mode, 'plan');
  newTurn(changed);
  settings.collaboration_mode = { mode: 'default', settings: { model: 'changed-model' } };
  settings.service_tier = 'flex';
  fail(changed, { turnId: 'next-turn', errorKind: 'flexUnavailable' });
  await changed.advance(35_000);
  const refreshed = changed.starts()[1]?.request.params;
  assert.equal(refreshed?.collaborationMode.mode, 'default', '新回合应使用更改后的协作模式');
  assert.equal(refreshed.collaborationMode.settings.model, 'changed-model');
  assert.equal(refreshed.serviceTier, 'flex', '新回合不得复用旧模板的服务层级');

  const child = createRuntime({ directInput: false });
  child.hook.setMinimalFallback(true);
  fail(child);
  await child.advance(60_000);
  assert.equal(child.starts().length, 0, '最小参数退路也不得向禁止直接输入的子代理发送请求');
  const cached = createRuntime({ directInput: false });
  cached.emit('codex-message-from-view', { detail: { type: 'mcp-request', hostId: 'local',
    request: { method: 'turn/start', params: { threadId: THREAD_ID, collaborationMode: SETTINGS.collaboration_mode } } } });
  fail(cached);
  await cached.advance(60_000);
  assert.equal(cached.starts().length, 0, '有缓存模板时也要检查会话是否允许直接输入');
  console.log('ok  (刷新新回合的模型、模式和服务层级，最小参数退路跳过子代理)');
}

function testStringReferences() {
  const { makeHostMessageDecoder, HOST_CHUNK_MARKER } = require('./codex-retry-hook.js');
  const errors = [];
  const decoder = makeHostMessageDecoder({ onError: message => errors.push(message) });
  const original = { first: '第一段字符串', second: '第二段字符串', copy: ['第二段字符串', '第一段字符串', '第一段字符串'] };
  const packets = chunkMessage(original, 'references', { stringReferences: true, chunkSize: 2 });
  assert.equal(packets.flatMap(packet => packet.tokens || []).filter(t => t.type === 'string-ref').length, 3);
  const result = packets.map(packet => decoder.read(packet)).at(-1);
  assert.deepEqual(result, original, '引用必须按标识还原原值，支持交叉与重复引用');
  assert.equal(errors.length, 0);

  function reject(transferId, tokens) {
    const before = errors.length;
    const base = { marker: HOST_CHUNK_MARKER, transferId };
    decoder.read({ ...base, kind: 'start', sequence: 0 });
    decoder.read({ ...base, kind: 'chunk', sequence: 1, tokens });
    assert.equal(errors.length, before + 1, transferId + ' 必须报错');
    assert.equal(decoder.pending(), 0, transferId + ' 必须释放分片缓存');
  }
  const define = id => [{ type: 'string-start', target: 'value' }, { type: 'string-chunk', value: '值' },
    { type: 'string-end', id }];
  reject('cross-transfer', [{ type: 'string-ref', id: 0 }]);
  assert.match(errors[0], /字符串引用无效/);
  reject('duplicate', [{ type: 'array-start' }, ...define(0), ...define(0)]);
  for (const id of [-1, 0.5, '0', Number.MAX_SAFE_INTEGER + 1]) {
    reject('invalid-id-' + id, define(id));
    reject('invalid-ref-' + id, [{ type: 'array-start' }, ...define(0), { type: 'string-ref', id }]);
  }
  console.log('ok  (字符串引用值还原、传输隔离、重复和非法标识丢弃)');
}

async function testAutoCompact() {
  const { isSessionTurnLimitError, normalizeAutoCompactSettings } = require('./codex-retry-hook.js');
  assert.deepEqual(normalizeAutoCompactSettings(null), { enabled: true, rounds: 95 });
  assert.deepEqual(normalizeAutoCompactSettings({ rounds: 78 }), { enabled: true, rounds: 78 });
  assert.deepEqual(normalizeAutoCompactSettings({ enabled: false }), { enabled: false, rounds: 95 });
  assert.deepEqual(normalizeAutoCompactSettings({ enabled: true, rounds: 99 }),
    { enabled: true, rounds: 99 });
  assert.deepEqual(normalizeAutoCompactSettings({ enabled: true, rounds: 100 }),
    { enabled: true, rounds: 95 });
  assert.equal(isSessionTurnLimitError({ code: 'session_turn_limit_exceeded' }), true);
  assert.equal(isSessionTurnLimitError({ message: 'This conversation reached 100 model turns' }), true);
  assert.equal(isSessionTurnLimitError({ message: 'session output contains that phrase' }), false);

  const runtime = createRuntime({ chunked: false });
  assert.equal(runtime.hook.autoCompactStatus().enabled, true, '首次启动应默认开启自动压缩');
  assert.equal(runtime.hook.autoCompactStatus().rounds, 95);
  runtime.hook.setAutoCompact(true, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(runtime.hook.autoCompactStatus())),
    { enabled: true, rounds: 2, counts: {} });
  for (let i = 0; i < 2; i++) {
    runtime.emit('message', { data: { type: 'mcp-notification', method: 'turn/started',
      params: { threadId: THREAD_ID, turn: { id: `round-${i}`, status: 'inProgress' } } } });
    runtime.emit('message', { data: { type: 'mcp-notification', method: 'turn/completed',
      params: { threadId: THREAD_ID, turn: { id: `round-${i}`, status: 'completed', items: [] } } } });
  }
  await runtime.advance(1000);
  const compact = runtime.requests.filter(m => m.request?.method === 'thread/compact/start');
  assert.equal(compact.length, 1, '达到阈值后应发起一次原生压缩 RPC');
  // RPC 参数对象来自隔离的 VM realm，不能用 deepStrictEqual 比较原型。
  assert.equal(compact[0].request.params.threadId, THREAD_ID);
  assert.deepEqual(Object.keys(compact[0].request.params), ['threadId']);
  assert.equal(runtime.hook.autoCompactStatus().counts[THREAD_ID], 2, '受理压缩请求不等于压缩成功');
  finishCompact(runtime);
  await runtime.advance(2000);
  assert.equal(runtime.hook.autoCompactStatus().counts[THREAD_ID], undefined, '压缩成功后计数归零');
  assert.equal(runtime.starts().length, 0, '已经正常结束的任务不能自动续跑');

  const stored = new Map();
  const original = createRuntime({ stored });
  original.hook.setAutoCompact(true, 72);
  original.emit('message', { data: { type: 'mcp-notification', method: 'turn/completed',
    params: { threadId: THREAD_ID, turn: { id: TURN_ID, status: 'completed' } } } });
  original.hook.setAutoCompact(false);
  original.hook.stop();
  const disabled = createRuntime({ chunked: false, stored });
  const restored = disabled.hook.autoCompactStatus();
  assert.equal(restored.enabled, false);
  assert.equal(restored.rounds, 72, '单独关闭开关不能重置自定义轮次');
  assert.equal(restored.counts[THREAD_ID], 1, '重载时保留已完成轮数');
  assert.equal(disabled.hook.usageBarStatus().enabled, true, '自动压缩开关与用量条独立');
  disabled.emit('message', { data: { type: 'mcp-notification', method: 'error', params: {
    threadId: THREAD_ID, turnId: TURN_ID, willRetry: false,
    error: { code: 'session_turn_limit_exceeded', message: 'limit' },
  } } });
  await disabled.advance(1000);
  assert.equal(disabled.requests.filter(m => m.request?.method === 'thread/compact/start').length, 0,
    '关闭开关时 100 轮兜底也必须关闭');

  disabled.hook.setAutoCompact({enabled:true});
  disabled.hook.stop();
  const fallback = createRuntime({ chunked: false, stored });
  assert.equal(fallback.hook.autoCompactStatus().enabled, true);
  assert.equal(fallback.hook.autoCompactStatus().rounds, 72);
  fallback.emit('message', { data: { type: 'mcp-notification', method: 'error', params: {
    threadId: THREAD_ID, turnId: TURN_ID, willRetry: false,
    error: { code: 'session_turn_limit_exceeded', message: 'limit' },
  } } });
  await fallback.advance(1000);
  assert.equal(fallback.requests.filter(m => m.request?.method === 'thread/compact/start').length, 1,
    '结构化 100 轮错误应触发一次兜底压缩');
  const noStorage = createRuntime({ stored: null });
  assert.equal(noStorage.hook.autoCompactStatus().enabled, true);
  assert.equal(noStorage.hook.setAutoCompact(false, 63).enabled, false);
  assert.equal(noStorage.hook.setAutoCompact(true).rounds, 63);
  console.log('ok  (自动压缩默认开启、保存开关与阈值、回合计数、原生压缩 RPC 与 100 轮兜底)');
}

function notify(runtime, method, data, threadId = THREAD_ID) {
  runtime.emit('message', {data:{type:'mcp-notification', method, params:{threadId, ...data}}});
}
function turn(runtime, id, status = 'inProgress', extra = {}) {
  notify(runtime, status === 'inProgress' ? 'turn/started' : 'turn/completed',
    {turn:{id, status, items:[], ...extra}});
}
function markCompact(runtime, method, turnId = 'summary') {
  notify(runtime, method, {turnId, item:{id:'summary-item', type:'contextCompaction'}});
}
function finishCompact(runtime, status = 'completed') {
  turn(runtime, 'summary');
  markCompact(runtime, 'item/started');
  markCompact(runtime, 'item/completed');
  turn(runtime, 'summary', status);
}
function usageUpdate(runtime, n, turnId = TURN_ID) {
  notify(runtime, 'thread/tokenUsage/updated', {turnId, tokenUsage:{
    total:{totalTokens:n*100}, last:{totalTokens:100, outputTokens:10},
  }});
}
const compactions = r => r.requests.filter(m => m.request.method === 'thread/compact/start');
const limitError = {codexErrorInfo:'other', message: JSON.stringify({error:{
  type:'invalid_request_error', code:'session_turn_limit_exceeded',
  message:'当前会话模型已回复 100 轮，达到上限。This conversation has reached 100 model turns. Run /compact to continue with a summarized context, or /new to start a new session.',
}})};
async function hitLimit(r, completedOnly = false) {
  turn(r, TURN_ID);
  if (!completedOnly) notify(r,'error',{turnId:TURN_ID,error:limitError,willRetry:false});
  turn(r,TURN_ID,'failed',{error:limitError});
  await r.advance(500);
  assert.equal(compactions(r).length, 1, '同一上限错误的两种通知只触发一次压缩');
}
async function testCompactResume() {
  const status = {type:'systemError'};
  const r = createRuntime({chunked:false,threadStatus:status});
  await hitLimit(r);
  turn(r, 'summary');
  markCompact(r,'item/started');
  usageUpdate(r,1,'summary');
  await r.advance(134000);
  assert.equal(r.starts().length,0,'实测压缩耗时超过两分钟，不能按固定延时续跑');
  markCompact(r,'item/completed');
  await r.advance(2000);
  assert.equal(r.starts().length,0,'需等待整个压缩回合成功结束');
  status.type = 'idle';
  turn(r,'summary','completed');
  notify(r,'thread/compacted',{turnId:'summary'});
  turn(r,'summary','completed');
  await r.advance(4000);
  assert.equal(r.starts().length,1,'压缩成功后应继续一次');
  const params = r.starts()[0].request.params;
  assert.equal(params.threadId,THREAD_ID);
  assert.equal(params.input.length,0,'不应重复用户消息');
  assert.equal(params.turnTrigger,'capacity_retry_manual');
  assert.equal(params.permissions,null);
  assert.equal(r.hook.autoCompactStatus().counts[THREAD_ID],undefined);
  turn(r,'resumed');
  turn(r,'resumed','failed',{error:limitError});
  await r.advance(3000);
  assert.equal(compactions(r).length,1,'无新进展再次超限时不能无限循环');

  const delayed = createRuntime({chunked:false,responseDelay:100});
  await hitLimit(delayed);
  finishCompact(delayed);
  await delayed.advance(370);
  newTurn(delayed);
  await delayed.advance(3000);
  assert.equal(delayed.starts().length,0,'查询空闲状态期间有新回合时不能再启动');
  const early = createRuntime({chunked:false,startDelay:1500});
  await hitLimit(early);
  finishCompact(early);
  await early.advance(500);
  assert.equal(early.starts().length,0,'未确认压缩请求前不能续跑');
  await early.advance(4000);
  assert.equal(early.starts().length,1,'压缩通知先于请求响应也应成功续跑');

  for (const variant of ['拒绝','中断','失败','关闭','新消息','忙碌','子会话','停止','手动压缩','再次超限']) {
    const threadStatus = {type:'idle'};
    const test = createRuntime({chunked:false,compactError:variant==='拒绝',directInput:variant!=='子会话',threadStatus});
    if (variant==='子会话') {
      turn(test,TURN_ID);
      turn(test,TURN_ID,'failed',{error:limitError});
      await test.advance(2000);
      assert.equal(compactions(test).length,0,'不能中断不接受直接输入的子会话');
      continue;
    }
    if (variant !== '手动压缩') await hitLimit(test, true);
    if (variant==='忙碌') threadStatus.type = 'active';
    if (variant==='再次超限') {
      turn(test,'summary');
      markCompact(test,'item/started');
      notify(test,'error',{turnId:'summary',willRetry:false,error:limitError});
      turn(test,'summary','failed',{error:limitError});
    } else {
      finishCompact(test,variant==='中断'?'interrupted':variant==='失败'?'failed':'completed');
    }
    if (variant==='关闭') test.hook.setAutoCompact(false);
    if (variant==='停止') test.hook.stop();
    if (variant==='新消息') newTurn(test);
    await test.advance(60000);
    assert.equal(test.starts().length,0,variant+'不能触发自动续跑');
    assert.equal(compactions(test).length,variant==='手动压缩'?0:1,variant+'不能循环压缩');
  }
  console.log('ok  (100 轮错误、压缩完成后续跑一次、压缩失败与用户介入保护)');
}
async function testCompactProgress() {
  const history = [
    {type:'session_meta',payload:{id:THREAD_ID}},
    {type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{total_tokens:100}}}},
    {type:'compacted',payload:{}},
    ...[1,2,2,3,4].map(n=>({type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{total_tokens:n*100}}}})),
    {type:'event_msg',payload:{type:'item_completed',item:{type:'WebSearch',id:'search'}}},
  ].map(e=>JSON.stringify(e)).join('\n');
  const r = createRuntime({chunked:false,history});
  r.hook.setUsageBar(false);
  r.hook.setAutoCompact(true,5);
  turn(r,TURN_ID);
  usageUpdate(r,4);
  usageUpdate(r,4);
  await r.advance(1500);
  assert.equal(r.hook.autoCompactStatus().counts[THREAD_ID],4,'历史与实时通知重叠、压缩前记录、相同累计用量都不能重复计数');
  const tool = {turnId:TURN_ID,item:{type:'commandExecution',id:'cmd'}};
  notify(r,'item/started',tool);
  usageUpdate(r,5);
  await r.advance(3000);
  assert.equal(compactions(r).length,0,'工具执行中不能压缩');
  notify(r,'item/completed',tool);
  await r.advance(1000);
  assert.equal(compactions(r).length,1,'一个用户回合内也能达到模型轮次阈值');
  turn(r,TURN_ID,'interrupted');
  finishCompact(r);
  await r.advance(3000);
  assert.equal(r.starts().length,1,'原生压缩打断的未完成任务应接续');
  const stopped = createRuntime();
  stopped.hook.setAutoCompact(true,1);
  turn(stopped,TURN_ID);
  usageUpdate(stopped,1);
  turn(stopped,TURN_ID,'interrupted');
  await stopped.advance(3000);
  assert.equal(compactions(stopped).length,0,'用户中止后不能启动压缩');
  const manual = createRuntime();
  manual.hook.setAutoCompact(true,1);
  turn(manual,TURN_ID);
  usageUpdate(manual,1);
  notify(manual,'thread/status/changed',{status:{type:'active',activeFlags:['waitingOnApproval']}});
  await manual.advance(1500);
  assert.equal(compactions(manual).length,0,'等待审批时不能压缩');
  notify(manual,'thread/status/changed',{status:{type:'active',activeFlags:[]}});
  await manual.advance(1000);
  assert.equal(compactions(manual).length,1);
  finishCompact(manual,'failed');
  await manual.advance(3000);
  assert.equal(manual.hook.autoCompactStatus().counts[THREAD_ID],1,'失败时不清零');
  assert.equal(manual.starts().length,0);
  const search = createRuntime();
  turn(search,TURN_ID);
  const event = {turnId:TURN_ID,item:{type:'webSearch',id:'search-1'}};
  notify(search,'item/completed',event);
  notify(search,'item/completed',event);
  usageUpdate(search,1);
  turn(search,TURN_ID,'completed');
  assert.equal(search.hook.autoCompactStatus().counts[THREAD_ID],2,'搜索按标识去重，任务结束不重复计数');
  console.log('ok  (跨重启恢复、单任务多轮、工具执行保护与阈值续跑)');
}

// 桌面窗口会只转发开始通知。回合结束时 items 也可能为空，完整项需从本地服务读取。
const savedCompact = () => ({data:[{id:'summary',status:'completed',itemsView:'full',
  items:[{type:'contextCompaction',id:'summary-item'}]}]});
function sparseSummary(r) {
  turn(r,'summary');
  markCompact(r,'item/started');
  usageUpdate(r,101,'summary');
  turn(r,'summary','completed');
}
async function testDesktopCompaction() {
  const status = {type:'active',activeFlags:[]};
  for (const threshold of [95,99]) {
    const items = new Map();
    const r = createRuntime({threadStatus:status,chunked:false,readItems:({threadId,turnId,itemIds})=>{
      assert.equal(threadId,THREAD_ID);
      assert.equal(turnId,TURN_ID);
      assert.ok(itemIds.length <= 100);
      return {data:itemIds.map(id=>items.get(id)).filter(Boolean)};
    },latestTurn:params=>{
      assert.equal(params.threadId,THREAD_ID);
      assert.equal(params.itemsView,'full');
      assert.equal(params.limit,1);
      return savedCompact();
    }});
    status.type='active';
    r.hook.setAutoCompact(true,threshold);
    turn(r,TURN_ID);
    for(let i=1;i<=3;i++) {
      const item={type:'webSearch',id:'s'+i};
      notify(r,'item/started',{turnId:TURN_ID,item});
      items.set(item.id,{turnId:TURN_ID,item,completedAtMs:100+i});
    }
    usageUpdate(r,1);
    await r.advance(1000);
    notify(r,'item/completed',{turnId:TURN_ID,item:items.get('s1').item});
    const cmd={type:'commandExecution',id:'cmd',status:'inProgress'};
    notify(r,'item/started',{turnId:TURN_ID,item:cmd});
    items.set('cmd',{turnId:TURN_ID,item:{...cmd,status:'completed'},completedAtMs:500});
    for(let i=2;i<threshold-3;i++) usageUpdate(r,i);
    await r.advance(1000);
    assert.equal(compactions(r).length,0,'阈值前不应压缩');
    usageUpdate(r,threshold-3);
    await r.advance(1500);
    assert.equal(compactions(r).length,1,threshold+' 轮应在上限提示之前压缩，不能永久判忙');
    assert.equal(r.hook.autoCompactStatus().counts[THREAD_ID],threshold,'补查的搜索和晚到的完成通知只计一次');
    turn(r,TURN_ID,'interrupted');
    status.type='idle';
    sparseSummary(r);
    turn(r,'summary','completed');
    await r.advance(3000);
    assert.equal(r.starts().length,1,'确认空列表对应的压缩回合后只续跑一次');
    assert.equal(r.starts()[0].request.params.input.length,0);
    assert.equal(r.hook.autoCompactStatus().counts[THREAD_ID],undefined);
    turn(r,'next');
    usageUpdate(r,102,'next');
    await r.advance(3000);
    assert.equal(compactions(r).length,1,'续跑后不能沿用旧的 100 轮');
  }
  console.log('ok  (仅有开始通知时，补查工具和搜索，在 95/99 轮压缩并续跑)');
}

async function testDesktopConfirmation() {
  for (const variant of ['上限','无开始项','错回合','无压缩项','失败','用户输入','新回合','关停','查询失败','晚到','正常结束']) {
    let reads=0;
    const r=createRuntime({chunked:false,responseDelay:80,threadStatus:{type:'idle'},latestTurn:()=>{
      reads++;
      if(variant==='查询失败') return null;
      const result=savedCompact(), t=result.data[0];
      if(variant==='错回合') t.id='older';
      if(variant==='无压缩项'||(variant==='晚到'&&reads===1)) t.items=[];
      if(variant==='失败') t.status='failed';
      if(variant==='用户输入') t.items.push({type:'userMessage',id:'user'});
      return result;
    }});
    r.hook.setAutoCompact(true,1);
    turn(r,TURN_ID);
    usageUpdate(r,1);
    if(variant==='正常结束') turn(r,TURN_ID,'completed');
    else turn(r,TURN_ID,'failed',{error:limitError});
    await r.advance(800);
    assert.equal(compactions(r).length,1);
    if(variant==='无开始项') {
      turn(r,'summary');
      turn(r,'summary','completed');
    } else sparseSummary(r);
    if(variant==='新回合') newTurn(r);
    if(variant==='关停') r.hook.setAutoCompact(false);
    await r.advance(20000);
    const success=['上限','无开始项','晚到'].includes(variant);
    assert.equal(r.starts().length,success?1:0,variant+'的续跑保护');
    assert.equal(r.hook.autoCompactStatus().counts[THREAD_ID],success||variant==='正常结束'?undefined:1,
      variant+'只能在确认对应压缩成功后清零');
    assert.ok(reads<=3,'历史补查必须有次数上限');
  }
  console.log('ok  (上限兜底、延迟落盘、正常完成、错误结果与用户介入保护)');
}

async function testCompactRechecks() {
  const tool = {turnId:TURN_ID, item:{id:'cmd',type:'commandExecution'}};
  for (const variant of ['未结束','仍在运行','其他回合','其他编号','用户停止','等待输入','已结束']) {
    let reads=0;
    const r=createRuntime({responseDelay:80,threadStatus:{type:'active'},readItems:()=>{
      reads++;
      const item={...tool.item,status:variant==='仍在运行'?'inProgress':'completed'};
      if(variant==='其他编号') item.id='another';
      return {data:[{turnId:variant==='其他回合'?'another':TURN_ID,item,
        completedAtMs:reads===1||variant==='未结束'?null:1234}]};
    }});
    r.hook.setAutoCompact(true,1);
    turn(r,TURN_ID);
    notify(r,'item/started',tool);
    usageUpdate(r,1);
    await r.advance(280);
    if(variant==='用户停止') turn(r,TURN_ID,'interrupted');
    if(variant==='等待输入') notify(r,'thread/status/changed',{status:{type:'active',activeFlags:['waitingOnUserInput']}});
    await r.advance(30000);
    assert.equal(compactions(r).length,variant==='已结束'?1:0,variant+'时核对工具完成情况');
    assert.ok(reads>0&&reads<=5,'工具状态只补查有限次');
  }
  const race=createRuntime({chunked:false,latestTurn:savedCompact});
  race.hook.setAutoCompact(true,1);
  turn(race,TURN_ID);
  usageUpdate(race,1);
  await race.advance(500);
  turn(race,TURN_ID,'failed',{error:limitError});
  sparseSummary(race);
  await race.advance(5000);
  assert.equal(compactions(race).length,1,'阈值请求发出后才收到上限错误不能重复压缩');
  assert.equal(race.starts().length,1,'上限失败不能当作原任务已正常完成');

  const stored=new Map([[require('./codex-retry-hook.js').AUTO_COMPACT_KEY,
    JSON.stringify({enabled:true,rounds:95,counts:{[THREAD_ID]:101}})]]);
  const history=[
    {type:'session_meta',payload:{id:THREAD_ID}},
    {type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{total_tokens:10100}}}},
    {type:'compacted',payload:{}},
    {type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{total_tokens:10100}}}},
  ].map(e=>JSON.stringify(e)).join('\n');
  const upgraded=createRuntime({stored,history,chunked:false});
  turn(upgraded,TURN_ID);
  usageUpdate(upgraded,101);
  await upgraded.advance(1000);
  assert.equal(upgraded.hook.autoCompactStatus().counts[THREAD_ID],undefined,'升级后重新上报的压缩用量不能算作新进展');
  usageUpdate(upgraded,102);
  await upgraded.advance(1000);
  assert.equal(upgraded.hook.autoCompactStatus().counts[THREAD_ID],1);
  assert.equal(compactions(upgraded).length,0,'不能因旧版遗留 101 轮再次压缩');
  console.log('ok  (补查期间中止、等待输入、上限并发与升级恢复)');
}

async function testCompactEventOrder() {
  // 用量先到时，新工具会取消之前的检查。即使工具执行数秒且没有完成通知，也应在结束后再检查。
  for (const threshold of [95,99]) {
    const cmd = {turnId:TURN_ID,item:{type:'commandExecution',id:'cmd'}};
    let finished = false;
    const r = createRuntime({threadStatus:{type:'active'},readItems:()=>({data:[{
      ...cmd, completedAtMs:finished ? 3456 : null,
    }]})});
    r.hook.setAutoCompact(true,threshold);
    turn(r,TURN_ID);
    for (let n=1;n<=threshold;n++) usageUpdate(r,n);
    notify(r,'item/started',cmd);
    await r.advance(2500);
    assert.equal(compactions(r).length,0,'查询时命令仍在执行，不得压缩');
    finished = true;
    await r.advance(4000);
    assert.equal(compactions(r).length,1,threshold+' 轮用量先到、命令后开始且未通知完成时也应压缩');
  }
  console.log('ok  (用量先于工具开始、工具延迟结束且缺失完成通知)');
}

async function testCompactUserInput() {
  for (const phase of ['started','completed']) {
    const r = createRuntime({chunked:false,threadStatus:{type:'idle'}});
    await hitLimit(r);
    const user = {id:'new-message',type:'userMessage'};
    const compact = {id:'compact',type:'contextCompaction'};
    turn(r,'summary','inProgress',{items:phase==='started'?[user]:[]});
    markCompact(r,'item/completed');
    turn(r,'summary','completed',{items:phase==='completed'?[user,compact]:[compact]});
    await r.advance(4000);
    assert.equal(r.starts().length,0,phase+' 通知里已有用户输入时不能再续跑');
  }
  console.log('ok  (回合通知中包含用户输入时取消续跑)');
}

async function testStaleCompactCount() {
  const {AUTO_COMPACT_KEY} = require('./codex-retry-hook.js');
  for (const variant of ['已压缩','普通任务','压缩失败','无记录','已开始新任务','关闭','未触顶']) {
    const count = variant==='未触顶' ? 94 : 101;
    const stored = new Map([[AUTO_COMPACT_KEY,JSON.stringify({
      enabled:true,rounds:95,counts:{[THREAD_ID]:count,[SECOND_THREAD]:12},
    })]]);
    let reads=0;
    const r=createRuntime({stored,chunked:false,responseDelay:100,latestTurn:params=>{
      assert.equal(params.threadId,THREAD_ID);
      reads++;
      if (variant==='无记录') return null;
      const result=savedCompact();
      if (variant==='普通任务') result.data[0].items=[{type:'agentMessage'}];
      if (variant==='压缩失败') result.data[0].status='failed';
      return result;
    }});
    await r.advance(20);
    if (variant==='已开始新任务') turn(r,TURN_ID);
    if (variant==='关闭') r.hook.setAutoCompact(false);
    await r.advance(3000);
    assert.equal(reads,variant==='未触顶'?0:1,'启动时只核实触顶的旧计数，且只查询一次');
    const counts=JSON.parse(stored.get(AUTO_COMPACT_KEY)).counts;
    assert.equal(counts[THREAD_ID],variant==='已压缩'?undefined:count,variant+'的旧计数处理');
    assert.equal(counts[SECOND_THREAD],12);
    assert.equal(compactions(r).length+r.starts().length,0,'启动时不能压缩或续跑以前的任务');
  }
  console.log('ok  (升级时只清理已确认成功压缩的触顶计数，不启动历史任务)');
}

// 原生压缩和后续请求共用工作回合。压缩时可能重报旧用量和摘要用量。
function nativeItem(id) {
  return {turnId:TURN_ID, item:{type:'contextCompaction',id}};
}
async function testNativeCompact() {
  for (const sparse of [false,true]) {
    const saved=new Map();
    const r=createRuntime({chunked:false,responseDelay:80,threadStatus:{type:'active'},
      readItems:({threadId,turnId,itemIds})=>{
        assert.equal(threadId,THREAD_ID);
        assert.equal(turnId,TURN_ID);
        return {data:itemIds.map(id=>saved.get(id)).filter(Boolean)};
      }});
    r.hook.setAutoCompact(true,3);
    turn(r,TURN_ID);
    usageUpdate(r,1);
    usageUpdate(r,2);
    usageUpdate(r,3);
    const items=[];
    for(const n of [3,6]) {
      const event=nativeItem('native-'+n);
      items.push(event.item);
      notify(r,'item/started',event);
      usageUpdate(r,n);
      await r.advance(20000);
      assert.equal(compactions(r).length,0,'原生压缩优先于排队中的阈值压缩');
      usageUpdate(r,n+1);
      usageUpdate(r,n+1);
      saved.set(event.item.id,{...event,completedAtMs:1000+n});
      if (!sparse) notify(r,'item/completed',event);
      usageUpdate(r,n+2);
      usageUpdate(r,n+3);
      await r.advance(3500);
      assert.equal(r.hook.autoCompactStatus().counts[THREAD_ID],2,'同一回合压缩后应只计两次新请求');
      notify(r,'item/completed',event);
      notify(r,'thread/compacted',{turnId:TURN_ID});
      assert.equal(r.hook.autoCompactStatus().counts[THREAD_ID],2,'迟到的重复通知不能清除新进展');
    }
    turn(r,TURN_ID,'completed',{items:sparse?[]:[{type:'userMessage',id:'u'},...items]});
    await r.advance(3000);
    assert.equal(r.hook.autoCompactStatus().counts[THREAD_ID],2,'回合结束列表中的历史压缩项不能再次清零');
    assert.equal(compactions(r).length+r.starts().length,0,'原生压缩自行继续，脚本不能重复启动');
  }
  console.log('ok  (原生压缩优先、同回合连续压缩、缺失完成通知和延迟回包)');
}

async function testNativeFallback() {
  for (const variant of ['阈值','上限','缺失完成通知后上限','停止','禁用','新回合','错误编号','等待审批']) {
    const status={type:'active'};
    const event=nativeItem('auto');
    const r=createRuntime({chunked:false,responseDelay:100,threadStatus:status,
      readItems:()=>({data:[{...event,completedAtMs:123,
        item:variant==='错误编号'?nativeItem('old').item:event.item}]})});
    r.hook.setAutoCompact(true,2);
    turn(r,TURN_ID);
    usageUpdate(r,1);
    notify(r,'item/started',event);
    usageUpdate(r,2);
    await r.advance(300);
    if (variant==='停止') turn(r,TURN_ID,'interrupted');
    if (variant==='禁用') r.hook.setAutoCompact(false);
    if (variant==='新回合') newTurn(r);
    if (variant==='等待审批') notify(r,'thread/status/changed',{status:{type:'active',activeFlags:['waitingOnApproval']}});
    if (variant==='阈值'||variant==='上限') notify(r,'item/completed',event);
    usageUpdate(r,3);
    if (variant.endsWith('上限')) {
      status.type='systemError';
      notify(r,'error',{turnId:TURN_ID,error:limitError,willRetry:false});
      turn(r,TURN_ID,'failed',{error:limitError});
    } else usageUpdate(r,4);
    await r.advance(20000);
    const expected=variant==='阈值'||variant.endsWith('上限');
    assert.equal(compactions(r).length,expected?1:0,'原生压缩后的保护与兜底 '+variant);
    if (expected) {
      if (variant==='阈值') turn(r,TURN_ID,'interrupted');
      status.type='idle';
      finishCompact(r);
      await r.advance(3000);
      assert.equal(r.starts().length,1,'脚本兜底成功后只接续一次');
    }
  }
  console.log('ok  (原生压缩后重新达到阈值、上限兜底、审批和用户干预保护)');
}

async function testEarlyNativeCompact() {
  for (const variant of ['首项压缩','只有旧通知','历史项与上限同时到达','手动压缩失败']) {
    const status={type:'active'};
    const r=createRuntime({chunked:false,threadStatus:status});
    r.hook.setAutoCompact(true,2);
    turn(r,'old');
    usageUpdate(r,1,'old');
    turn(r,'old','completed');
    turn(r,TURN_ID);
    if (variant==='历史项与上限同时到达') {
      status.type='systemError';
      turn(r,TURN_ID,'failed',{error:limitError,items:[nativeItem('early').item]});
    } else {
      if (variant==='只有旧通知') {
        usageUpdate(r,2);
        notify(r,'thread/compacted',{turnId:TURN_ID});
      } else {
        markCompact(r,'item/started',TURN_ID);
        usageUpdate(r,2);
        markCompact(r,'item/completed',TURN_ID);
      }
      if (variant==='手动压缩失败') {
        turn(r,TURN_ID,'failed');
        await r.advance(4000);
        assert.equal(r.hook.autoCompactStatus().counts[THREAD_ID],1,'独立压缩回合失败时保留计数');
        assert.equal(r.starts().length+compactions(r).length,0);
        continue;
      }
      usageUpdate(r,3);
      usageUpdate(r,4);
    }
    await r.advance(3000);
    assert.equal(compactions(r).length,1,variant+'后仍应启用后两层保护');
    assert.equal(r.starts().length,0);
  }
  console.log('ok  (首项压缩、旧版完成通知和带历史压缩项的上限错误)');
}

async function main() {
  testStringReferences();
  await testEarlyNativeCompact();
  await testNativeCompact();
  await testNativeFallback();
  await testStaleCompactCount();
  await testCompactEventOrder();
  await testCompactUserInput();
  await testCompactRechecks();
  await testDesktopConfirmation();
  await testDesktopCompaction();
  await testCompactResume();
  await testCompactProgress();
  await testAutoCompact();
  await testDelivery();
  await testThreadIsolation();
  await testLimits();
  await testTemplateRefresh();

  const { runtime, starts } = await replay();
  if (starts.length !== 1) console.log(JSON.stringify({ retryCount: starts.length, log: runtime.hook.log().slice(-8) }, null, 2));
  assert.equal(starts.length, 1, '令牌限流后必须恢复模板并自动发送一次 turn/start');
  assert.equal(starts[0].request.params.collaborationMode.mode, 'plan', '重试必须保留原来的计划模式');
  assert.equal(starts[0].request.params.collaborationMode.settings.model, 'gpt-6.1-sol');
  assert.deepEqual(JSON.parse(JSON.stringify(starts[0].request.params.input)), [], '自动重试不能复制用户消息');
  console.log('ok  (回放实际令牌限流：分片文件恢复模板，自动重试一次，保留模型和计划模式)');

  assert.equal((await replay({ chunked: false })).starts.length, 1, '旧版完整消息仍然兼容');
  const combined = await replay({ chunkedThread: true, chunkedError: true, errorKind: LIMITED,
    errorMessage: 'exceeded retry limit, last status: 429 Too Many Requests' });
  assert.equal(combined.starts.length, 1, '对象形式的 429 加字符串引用分片必须只重试一次');
  const mode = combined.starts[0].request.params.collaborationMode;
  assert.equal(mode.mode, 'plan');
  assert.equal(mode.settings.model, 'gpt-6.1-sol');
  assert.equal(combined.runtime.hook.stats()[LIMIT_KEY]?.n, 1, '匹配的回合响应必须确认成功');
  console.log('ok  (完整消息兼容；分片通知、含 string-ref 的 thread/read、fs/readFile 共用解码结果)');

  assert.equal((await replay({ willRetry: true, chunkedError: true })).starts.length, 0, 'Codex 正在重试时不能重复发起');
  assert.equal((await replay({ errorKind: 'usageLimitExceeded', chunkedError: true })).starts.length, 0, '配额用尽不能因为消息分片而误重试');
  assert.equal((await replay({ directInput: false })).starts.length, 0, '子代理会话仍然跳过');
  console.log('ok  (不抢应用自己的重试；配额错误和子代理会话仍然跳过)');

  assert.equal((await replay({ errorKind: LIMITED })).starts.length,
               1, '新版对象形式的 429 终态必须被识别');
  const flex = await replay({ errorKind: 'flexUnavailable', errorMessage: 'Resource unavailable',
    chunkedError: true, settings: { ...SETTINGS, service_tier: 'flex' } });
  assert.equal(flex.starts.length, 1);
  assert.equal(flex.starts[0].request.params.serviceTier, 'flex', 'Flex 重试不能改变服务层级');
  assert.equal(flex.starts[0].request.params.collaborationMode.mode, 'plan');
  assert.deepEqual(JSON.parse(JSON.stringify(flex.starts[0].request.params.input)), []);
  for (const kind of ['inferenceHookDenied', 'tooManyDenials']) {
    const denied = await replay({ errorKind: kind, errorMessage: '429 upstream temporarily unavailable', chunkedError: true });
    assert.equal(denied.runtime.requests.length, 0, `${kind} 不应开始模板恢复或重试`);
  }
  assert.equal((await replay({ errorKind: 'flexUnavailable', willRetry: true })).starts.length, 0);
  console.log('ok  (新版 429 对象；Flex 保留服务层级与计划模式；拒绝类型不重试)');

  for (const stopAt of [0, 2500, 2600]) {
    const stopped = createRuntime({ responseDelay: 100 });
    stopped.emit('message', { data: { type: 'mcp-notification', method: 'error', params: {
      threadId: THREAD_ID, turnId: TURN_ID, willRetry: false,
      error: { message: RATE_ERROR, codexErrorInfo: 'rateLimitExceeded' },
    } } });
    await stopped.advance(stopAt);
    stopped.hook.stop();
    await stopped.advance(60_000);
    assert.equal(stopped.requests.filter(m => m.request.method === 'turn/start').length, 0,
                 `停止时刻 ${stopAt}：排队或恢复中的旧脚本不能继续重试`);
    assert.equal(await stopped.hook.retryNow(THREAD_ID), false, '已停止的脚本不能被手动重试复活');
  }
  console.log('ok  (停止旧脚本后，排队及模板恢复中的重试均不再发送)');

  const { makeHostMessageDecoder, HOST_CHUNK_MARKER } = require('./codex-retry-hook.js');
  const decoder = makeHostMessageDecoder();
  const original = JSON.parse('{"type":"mcp-response","message":{"id":"test","result":{"__proto__":{"safe":true},"empty":"","items":[null,true,42,"中文"]}}}');
  const packets = chunkMessage(original, 'structure');
  let result = null;
  for (const packet of packets) {
    const decoded = decoder.read(packet);
    if (packet.kind !== 'end') assert.equal(decoded, null, '尚未结束不能提前处理');
    else result = decoded;
  }
  assert.deepEqual(result, original);
  assert.equal(Object.getPrototypeOf(result.message.result), Object.prototype, '__proto__ 必须只是普通键');
  assert.equal(decoder.pending(), 0, '完整结束后必须释放分片缓存');
  assert.equal(decoder.read(original), original, '完整消息保持原对象');

  const bad = chunkMessage(original, 'out-of-order');
  decoder.read(bad[0]);
  decoder.read(bad[2]);
  for (const packet of bad.slice(1)) assert.equal(decoder.read(packet), null, '缺片后整条消息应丢弃');
  assert.equal(decoder.pending(), 0);

  decoder.read({ marker: HOST_CHUNK_MARKER, kind: 'start', transferId: 'incomplete', sequence: 0 });
  assert.equal(decoder.read({ marker: HOST_CHUNK_MARKER, kind: 'end', transferId: 'incomplete', sequence: 1 }), null);
  assert.equal(decoder.pending(), 0);

  const small = makeHostMessageDecoder({ maxSize: 32 });
  for (const packet of chunkMessage(original, 'too-large')) assert.equal(small.read(packet), null, '超过大小上限必须丢弃');
  assert.equal(small.pending(), 0);

  let clock = 0;
  const expiring = makeHostMessageDecoder({ now: () => clock, ttlMs: 100 });
  expiring.read({ marker: HOST_CHUNK_MARKER, kind: 'start', transferId: 'expired', sequence: 0 });
  clock = 101;
  expiring.read(original);
  assert.equal(expiring.pending(), 0, '过期的未完成消息必须释放');
  console.log('ok  (嵌套与长字符串组装；未完成、乱序、超限、过期分片丢弃并释放缓存)');
}

module.exports = { createRuntime, fail, THREAD_ID, LIMIT_KEY };
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
