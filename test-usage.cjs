// 纯计算和注入后的本地通知回放，不启动 Codex 或调用模型。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const {normalizeUsage, priceUsage, usageHistory, usageLabel, usageFee} = require('./codex-usage-bar.js');
const {createRuntime, THREAD_ID} = require('./test-runtime.cjs');

const model = 'gpt-6.3-astra';
const raw = (input = 54607, cached = 40000, output = 122, write = 0) => ({
  input_tokens:input, cached_input_tokens:cached, output_tokens:output, cache_write_input_tokens:write,
});
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-10, actual + ' != ' + expected);
const counts = normalizeUsage(raw());
for (const args of [[-1, 0], [false, 0], [10, 9, 2, 3], [1.5, 0], [2, 0, NaN]]) {
  assert.equal(normalizeUsage(raw(...args)), null);
}
assert.equal(normalizeUsage({input_tokens: 11, output_tokens: 10}), null);
near(priceUsage(model, 'default', counts), 0.137736);
near(priceUsage(model, 'fast', counts), 0.275472);
near(priceUsage('gpt-6.2-sol', 'batch', counts), 0.137736 / 8);
near(priceUsage(model, '', normalizeUsage(raw(272000, 0, 20, 100))), (271900*8 + 100*10 + 20*40)/1e6);
near(priceUsage(model, '', normalizeUsage(raw(272001, 1, 20, 100))), (271900*16 + 0.8 + 100*20 + 20*60)/1e6);
assert.equal(priceUsage('other', 'standard', counts), null);
assert.equal(priceUsage(model, 'standard', normalizeUsage({...raw(),other_input_tokens:8})), null);
assert.equal(priceUsage(model, 'ultrafast', counts), null);
assert.equal(priceUsage(model, 'flex', counts), null);
const end = Date.UTC(2027, 2, 1, 8);
near(priceUsage('gpt-6.2-astra', 'ultrafast', counts, end-1), 0.137736*3);
near(priceUsage('gpt-6.2-sol', 'ultrafast', counts, end), 0.137736*6/4);
console.log('ok  输入、缓存、写入、输出分项计价，长短边界，服务档位及未知价格');

const event = (type, props) => ({type:'event_msg',payload:{type,...props}});
const started = turn_id => event('task_started', {turn_id, started_at:1000});
const done = turn_id => event('task_complete', {turn_id, duration_ms:15000, last_agent_message:'私有回答'});
const usage = (last, total = last) => event('token_count',{info:{last_token_usage:last,total_token_usage:total}});
const tg = (turn_id, effort) => ({type:'turn_context',payload:{turn_id, model, effort, cwd:'私有路径'}});
const historyText = [
  {type:'session_meta',payload:{id:THREAD_ID}},
  started('a'), tg('a','high'),
  event('thread_settings_applied', {thread_id:THREAD_ID, thread_settings:{model, service_tier:'default'}}),
  usage(raw()), usage(raw()), done('a'),
  started('b'), tg('b','ultra'), usage(raw()), // 重播上一轮通知
  usage(raw(180000,0,10),raw(234607,40000,132)),
  usage(raw(120000,0,10),raw(354607,40000,142)),
  usage(raw(300000,0,10),raw(654607,40000,152)), done('b'),
  started('cancel'), usage(raw(1,0,1),raw(654608,40000,153)), event('turn_aborted', {turn_id:'cancel'}),
  started('c'), usage(raw(10,0,3),raw(654650,40000,159)), done('c'), // 计数缺口
  started('d'), usage(raw(11,0,3),raw(654661,40000,162)), done('d'),
  started('e'), usage(raw(20,0,5),raw(654681,40000,167)),
].map(row => JSON.stringify(row)).join('\n');
const history = usageHistory(historyText, THREAD_ID);
assert.deepEqual([...history.keys()], ['a','b','c','d']);
assert.equal(usageHistory(historyText, 'other').size, 0);
const a = history.get('a'), b = history.get('b');
assert.equal(a.requests,1);
near(usageFee(a),0.137736);
assert.equal(b.requests,3);
assert.equal(b.input,600000);
near(usageFee(b),(300000*8 + 20*40 + 300000*16 + 10*60)/1e6);
assert.equal(usageFee(history.get('c')),null);
near(usageFee(history.get('d')),0.000208);
assert.match(usageLabel(a).title, /6\.3 Astra.*High.*8\.1 tok\/s.*15秒.*54\.7k.*73\.3%.*\$0\.1377/);
assert.match(usageLabel(b).title, /Ultra/);
assert.doesNotMatch(JSON.stringify([...history]), /私有/);
const mixed = usageHistory([
  started('switch'), tg('switch','high'), usage(raw()),
  event('thread_settings_applied', {thread_settings:{model:'gpt-6.2-sol', service_tier:'fast'}}),
  usage(raw(), raw(109214,80000,244)), done('switch'),
].map(row => JSON.stringify(row)).join('\n'), THREAD_ID).get('switch');
near(usageFee(mixed), 0.137736 * 1.5);
assert.match(usageLabel(mixed).title, /多模型/);
console.log('ok  历史按轮回填，混合长短请求、重复上报、计数缺口、失败隔离及隐私');

async function integration() {
  const stored = new Map();
  const initial = createRuntime({stored});
  assert.equal(initial.hook.usageBarStatus().enabled, true, '首次启动应默认开启用量条');
  initial.hook.setUsageBar(false);
  initial.hook.stop();
  const r = createRuntime({stored});
  const h = r.hook;
  const emit = (method, body, hostId = 'local') => r.emit('message', {data:{
    type:'mcp-notification',hostId,method,params:{threadId:THREAD_ID,...body},
  }});
  const start = {turn:{id:'t1'}};
  const finish = {turn:{id:'t1',status:'completed',durationMs:15000}};
  const last = {inputTokens:54607,cachedInputTokens:40000,outputTokens:122};
  const batch = {turnId:'t1',tokenUsage:{last,total:last}};
  assert.equal(h.usageBarStatus().enabled,false);
  assert.equal(h.autoCompactStatus().enabled,true,'关闭用量条不应影响自动压缩');
  emit('turn/started',start);
  emit('thread/tokenUsage/updated', batch);
  emit('turn/completed',finish);
  assert.equal(h.usageBarStatus().snapshots,0);
  h.setUsageBar(true);
  emit('turn/started',start,'remote');
  assert.equal(h.usageBarStatus().snapshots,0);
  emit('turn/started',start);
  emit('thread/settings/updated',{threadSettings:{model,effort:'ultra',serviceTier:'fast'}});
  emit('thread/tokenUsage/updated',batch);
  emit('thread/tokenUsage/updated',batch);
  emit('turn/completed',finish);
  emit('turn/completed',finish);
  emit('turn/started',{...start,threadId:'other'});
  emit('turn/completed',{threadId:'other',turn:{id:'t1',status:'failed'}});
  assert.equal(h.usageBarStatus().snapshots,1);
  await r.advance(300);
  assert.equal(r.requests.length,0,'没有本地回复节点时不能主动请求历史或发起模型回合');
  h.setUsageBar(false);
  assert.equal(h.usageBarStatus().enabled,false);
  h.setUsageBar(true);
  h.stop();
  assert.equal(h.setUsageBar(true).enabled,false);
  assert.equal(h.usageBarStatus().snapshots,0);
  const reopened = createRuntime({stored});
  assert.equal(reopened.hook.usageBarStatus().enabled,true,'停止旧脚本不能覆盖重新开启的状态');
  const noStorage = createRuntime({stored:null});
  assert.equal(noStorage.hook.usageBarStatus().enabled,true);
  assert.equal(noStorage.hook.setUsageBar(false).enabled,false);
  assert.equal(noStorage.hook.setUsageBar(true).enabled,true);
  console.log('ok  默认开启、开关持久化、远程过滤、重复完成、会话隔离与停止清理');
}

// 模拟一行被反复使用的回答。仅从最终展示给用户的提示文字核对统计值。
function usageRow(history = '', metadata = {sizeBytes:Buffer.byteLength(history)}) {
  let bar, observer, scheduled;
  let reads = 0;
  const root = {
    dataset: {responseUpdateHost:'local', responseUpdateThread:THREAD_ID, responseUpdateTurn:'t1'},
    querySelector: selector => selector.includes('turn-action-controls') ? root : bar,
    append(node) { bar = node; node.parentElement = root; },
  };
  const document = {
    head: {append(node) { node.isConnected = true; }},
    querySelectorAll: selector => selector.includes('data-final-response') ? [root] : bar ? [bar] : [],
    createElement: () => ({
      dataset:{}, setAttribute() {}, append() {}, replaceChildren(node) { this.firstElementChild = node; },
      remove() { if (bar === this) bar = null; },
    }),
  };
  const context = vm.createContext({
    document, setTimeout(fn) { scheduled = fn; return 1; }, clearTimeout() { scheduled = null; },
    MutationObserver: class {
      constructor(fn) { this.notify = fn; }
      observe(target, options) { this.options = options; observer = this; }
      disconnect() { observer = null; }
    },
  });
  vm.runInContext(fs.readFileSync(require.resolve('./codex-usage-bar.js'), 'utf8'), context);
  const usageBar = context.makeUsageBar({
    fiberOf: () => null, note: message => assert.fail(message),
    readThread: async id => ({id, path:'rollout-test-' + id + '.jsonl'}),
    rpc: async method => {
      if (method === 'fs/getMetadata') return {isFile:true, isSymlink:false, ...metadata};
      assert.equal(method, 'fs/readFile');
      reads++;
      return {dataBase64:Buffer.from(history).toString('base64')};
    },
    decodeBase64Text: data => Buffer.from(data, 'base64').toString(),
  });
  assert.equal(usageBar.status().enabled, true, '无本地存储时仍按默认配置显示用量条');
  const emit = (method, data) => usageBar.onEvent(method, {threadId:THREAD_ID, ...data});
  return {
    readCount: () => reads,
    start(settings) {
      emit('turn/started', {turn:{id:'t1', startedAt:1000}});
      emit('thread/settings/updated', {threadSettings:{model, ...settings}});
    },
    count(turnId, n) {
      const total = raw(n * 54607, n * 40000, n * 122);
      emit('thread/tokenUsage/updated', {turnId, tokenUsage:{last:raw(), total}});
    },
    finish(id) { emit('turn/completed', {turn:{id, status:'completed', durationMs:15000}}); },
    changeHost(host) {
      root.dataset.responseUpdateHost = host;
      const {attributes, attributeFilter} = observer.options;
      if (attributes && (!attributeFilter || attributeFilter.includes('data-response-update-host'))) observer.notify();
    },
    async title() {
      for (let i = 0; scheduled && i < 5; i++) {
        const callback = scheduled;
        scheduled = null;
        callback();
        await new Promise(resolve => setImmediate(resolve));
      }
      assert.equal(scheduled, null, '刷新应当收敛');
      return bar?.title;
    },
  };
}

async function usageRowRegression() {
  // 历史文件可能只写完第一笔。缺少档位或强度时只补元数据，保留实时的两次计数。
  const history = [
    {type:'session_meta',payload:{id:THREAD_ID}}, started('t1'), tg('t1', 'ultra'),
    event('thread_settings_applied', {thread_id:THREAD_ID, thread_settings:{model, service_tier:'fast'}}),
    usage(raw()), done('t1'),
  ].map(row => JSON.stringify(row)).join('\n');
  assert.match(await usageRow(history, {size:Buffer.byteLength(history)}).title(), /Ultra.*54\.7k/);
  for (const meta of [{}, {sizeBytes:16000001}, {sizeBytes:500,isSymlink:true}, {sizeBytes:500,isFile:false}]) {
    const skipped = usageRow(history, meta);
    assert.equal(await skipped.title(), undefined);
    assert.equal(skipped.readCount(), 0, '跳过大小未知、过大或非普通的文件');
  }
  for (const [settings, expected] of [
    [{effort:'high'}, /High.*109\.5k.*\$0\.5509/],       // 仅补历史 fast，保留已知强度。
    [{serviceTier:'default'}, /Ultra.*109\.5k.*\$0\.2755/], // 仅补历史 ultra，保留已知费率。
  ]) {
    const row = usageRow(history);
    row.start(settings);
    row.count('t1', 1);
    row.count('t1', 2);
    row.finish('t1');
    const title = await row.title();
    assert.match(title, expected, JSON.stringify(settings));
    assert.match(title, /本轮 2 次请求/);
  }
  const row = usageRow();
  row.count('old', 3);
  row.count('old', 4);
  row.count('old', 3); // 迟到的通知不能覆盖新基线。
  row.finish('old');
  row.start({effort:'high', serviceTier:'default'});
  row.count('unrelated', 9); // 已有活跃轮次时，其他轮次不能污染本轮。
  row.count('t1', 5);
  row.finish('t1');
  assert.match(await row.title(), /High.*54\.7k.*\$0\.1377/);
  row.changeHost('remote');
  assert.equal(await row.title(), undefined, '仅宿主发生变化时也必须移除本地用量');
  row.changeHost('local');
  assert.match(await row.title(), /54\.7k.*\$0\.1377/);
  console.log('ok  独立补齐档位或强度、中途启用累计基线、迟到通知和宿主切换');
}

integration().then(usageRowRegression).catch(error => {console.error(error); process.exitCode = 1;});
