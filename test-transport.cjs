// 使用 Node 的模块加载边界，模拟桌面版已加载的入口模块及应用服务。
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { createRuntime, fail, THREAD_ID, LIMIT_KEY } = require('./test-runtime.cjs');

const entry = 'app://-/assets/348410.2d5aa0233e.js';
async function desktop(outcome) {
  const imports = [], calls = [], disposed = [];
  const appServer = {
    async request(payload) {
      calls.push(payload);
      const { id, method } = payload.request;
      const reply = message => ({ hostId: 'local', ...message,
        [Symbol.dispose]() { disposed.push(method); } });
      if (method === 'thread/read') {
        const thread = { id: THREAD_ID, cwd: 'C:/work', path: 'C:/sessions/test.jsonl', canAcceptDirectInput: true };
        if (outcome === 'active') thread.status = { type: 'active' };
        return reply({ type: 'mcp-response', message: { id, result: { thread } } });
      }
      if (method === 'fs/readFile') {
        const settings = { collaboration_mode: { mode: 'plan', settings: { model: 'test-model' } } };
        const line = JSON.stringify({ payload: { type: 'thread_settings_applied', thread_settings: settings } });
        // 正常响应也可从窗口事件返回，先于或晚于发送函数本身完成。
        r.emit('message', { data: { type: 'mcp-response', hostId: 'local',
          message: { id, result: { dataBase64: Buffer.from(line).toString('base64') } } } });
        return;
      }
      if (outcome === 'reject') throw Error('dispatch rejected');
      if (outcome === 'outcome-unknown' || outcome === 'failed') {
        return reply({ type: 'mcp-request-delivery', update: { type: outcome,
          delivery: { requestId: id, method, stage: outcome === 'failed' ? 'not-sent' : outcome } } });
      }
      return reply({ type: 'mcp-response', message: { id, result: { turn: { id: 'confirmed' } } } });
    },
  };
  function loader() { throw Error('不应执行未加载的模块'); }
  loader.c = { arbitraryId: { exports: { setAppServices() {}, get appServices() { return { appServer }; } } } };
  const mod = new vm.SyntheticModule(['__webpack_require__'], function () {
    this.setExport('__webpack_require__', loader);
  });
  await mod.link(() => {});
  await mod.evaluate();
  const r = createRuntime({ importModuleDynamically: async url => { imports.push(url); return mod; } });
  r.window.location = { protocol: 'app:', host: '-', href: 'app://-/index.html' };
  r.document.querySelectorAll = selector => selector.startsWith('script')
    ? [{ src: entry }, { src: 'https://example.invalid/assets/1234.abcdef.js' }] : [];
  fail(r);
  await r.advance(65_000);
  assert.deepEqual(imports, [entry]);
  assert.equal(r.requests.length, 0, '新接口发起后不能向旧通道重复提交');
  for (const payload of calls) {
    assert.equal(payload.hostId, 'local');
    assert.ok(!('type' in payload), '应用服务不接受旧消息外壳');
  }
  assert.equal(calls[0].request.params.includeTurns, false);
  if (outcome === 'active') {
    assert.equal(calls.length, 1, '正在运行的回合不能被后台重试干扰');
    return;
  }
  assert.deepEqual(calls.map(c => c.request.method), ['thread/read', 'fs/readFile', 'turn/start']);
  assert.equal(calls[2].request.params.input.length, 0);
  assert.equal(calls[2].request.params.collaborationMode.settings.model, 'test-model');
  assert.deepEqual(disposed, outcome === 'reject' ? ['thread/read'] : ['thread/read', 'turn/start']);
  assert.equal(r.hook.stats()[LIMIT_KEY]?.n ?? 0, outcome === 'success' ? 1 : 0);
}

(async () => {
  for (const outcome of ['success', 'reject', 'failed', 'outcome-unknown', 'active']) await desktop(outcome);
  console.log('ok  (新版应用服务、直接返回与窗口回包、拒绝与未知结果不重复提交、活动回合保护)');
})().catch(error => { console.error(error); process.exitCode = 1; });
