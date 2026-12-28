"""版本升级、页面重载与 GUI 旧脚本状态的回归测试。"""
import importlib.machinery
import importlib.util
import json
import pathlib
import subprocess
import tempfile
import time
import unittest
from unittest.mock import AsyncMock, patch

import codex_hook
from codex_hook import debug_owner_status, debug_port_owner_paths, hook_version, install_hook, install_source

ROOT = pathlib.Path(__file__).resolve().parent.parent
SOURCE = codex_hook.load_hook_source(ROOT / 'codex-retry-hook.js')
VERSION = hook_version(SOURCE)
loader = importlib.machinery.SourceFileLoader('retry_gui', str(ROOT / 'codex_retry_gui.pyw'))
spec = importlib.util.spec_from_loader(loader.name, loader)
gui = importlib.util.module_from_spec(spec)
loader.exec_module(gui)


class VersionLifecycleTests(unittest.TestCase):
    def test_usage_switch_checks_version_and_confirms_actual_state(self):
        javascript = r"""
const assert = require('node:assert/strict');
const vm = require('node:vm');
const expr = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
const h = {version: 'old', stats: () => ({}), log: () => []};
const run = code => vm.runInNewContext(code, {window: {__codexRetryHook: h}});
assert.equal(JSON.parse(run(expr.stats)).usageBarEnabled, null);
assert.equal(run(expr.on), null);
let enabled = false;
h.setUsageBar = v => {enabled = v};
h.usageBarStatus = () => ({enabled});
assert.equal(run(expr.on), null);
assert.equal(enabled, false);
h.version = expr.version;
assert.equal(run(expr.on), true);
assert.equal(JSON.parse(run(expr.stats)).usageBarEnabled, true);
assert.equal(run(expr.off), false);
h.setUsageBar = () => true;
assert.equal(run(expr.on), false);
"""
        result = subprocess.run(['node', '-e', javascript], input=json.dumps({
            'on': gui.usage_expr(True, VERSION), 'off': gui.usage_expr(False, VERSION),
            'stats': gui.STATS_EXPR, 'version': VERSION,
        }), text=True, encoding='utf-8', capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_upgrade_reload_and_manual_refresh(self):
        # 真实 hook 在隔离 JavaScript 环境中运行，不向任何 Codex 会话发送请求。
        javascript = r"""
const assert = require('node:assert/strict');
const vm = require('node:vm');
const input = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
function page() {
  return vm.createContext({
    window: { addEventListener() {}, removeEventListener() {} },
    document: { addEventListener() {}, removeEventListener() {}, querySelectorAll: () => [], documentElement: {} },
    localStorage: { getItem: () => null, setItem() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
    crypto: { randomUUID: () => 'test-id' }, console: { log() {} },
  });
}
for (const oldVersion of [null, '2026-11-13.chunked-ipc-v1']) {
  const context = page();
  let stops = 0;
  context.window.__codexRetryHook = { version: oldVersion, stop() { stops++; } };
  vm.runInContext(input.wrapped, context);
  const current = context.window.__codexRetryHook;
  assert.equal(current.version, input.version);
  assert.equal(stops, 1);
  current.cfg['ipc:flexUnavailable'].gapMs = 43210;
  vm.runInContext(input.wrapped, context);
  assert.equal(context.window.__codexRetryHook, current, '重复注册不能重置当前实例');
  vm.runInContext(input.forced, context);
  assert.equal(context.window.__codexRetryHook.cfg['ipc:flexUnavailable'].gapMs, 30000,
               '手动重新注入必须应用同版本中的配置编辑');
}
// 模拟页面重载时先执行旧注册脚本，随后执行最新注册脚本。
const reloaded = page();
vm.runInContext('window.__codexRetryHook={stop(){},version:"old"}', reloaded);
vm.runInContext(input.wrapped, reloaded);
assert.equal(reloaded.window.__codexRetryHook.version, input.version);
"""
        result = subprocess.run(['node', '-e', javascript], input=json.dumps({
            'wrapped': install_source(SOURCE), 'forced': install_source(SOURCE, force=True), 'version': VERSION,
        }), text=True, encoding='utf-8', capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_missing_source_version_is_rejected(self):
        with self.assertRaisesRegex(ValueError, 'HOOK_VERSION'):
            install_source('window.__codexRetryHook = {};')


class DebugTargetOwnershipTests(unittest.TestCase):
    def test_debug_target_is_reused_only_when_its_process_matches_current_install(self):
        current = r'C:\Program Files\WindowsApps\OpenAI.Codex_26.1212.5555.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe'
        old = r'C:\Program Files\WindowsApps\OpenAI.Codex_26.1111.21308.0_x64__2p2nqsd0c76g0\app\ChatGPT.exe'
        self.assertEqual(debug_owner_status([current.upper()], current), 'current')
        self.assertEqual(debug_owner_status([old], current), 'stale')
        self.assertEqual(debug_owner_status([], current), 'unknown')
        self.assertEqual(debug_owner_status([current], None), 'unknown')

    def test_debug_port_owner_query_returns_only_executable_paths(self):
        path = r'C:\Program Files\WindowsApps\OpenAI.Codex_26.1212\app\ChatGPT.exe'
        completed = subprocess.CompletedProcess([], 0, stdout=f'{path}\r\n\r\n', stderr='')
        with patch.object(codex_hook.subprocess, 'run', return_value=completed) as run:
            self.assertEqual(debug_port_owner_paths(9333), [path])
        self.assertIn('Get-NetTCPConnection', run.call_args.args[0][-1])
        with self.assertRaises(ValueError):
            debug_port_owner_paths(0)

    def test_codex_path_lookup_does_not_guess_an_unregistered_package(self):
        with patch.object(gui, 'ps', side_effect=[
            '', r'C:\Program Files\WindowsApps\OpenAI.Codex_26.1111.21308.0_x64__2p2nqsd0c76g0'
        ]) as run_powershell, patch.object(gui.os.path, 'exists', return_value=True):
            self.assertIsNone(gui.find_codex())
        self.assertEqual(run_powershell.call_count, 1)


class FakeSocket:
    def __init__(self, version):
        self.version = version
        self.messages = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        pass

    async def send_json(self, message):
        self.messages.append(message)
        result = {}
        if message['method'] == 'Runtime.evaluate' and message['params'].get('returnByValue'):
            result = {'result': {'value': self.version}}
        self.reply = json.dumps({'id': message['id'], 'result': result})

    async def receive_str(self):
        return self.reply


class FakeSession:
    def __init__(self, version):
        self.socket = FakeSocket(version)

    def ws_connect(self, *args, **kwargs):
        return self.socket


class InstallProtocolTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = pathlib.Path(folder.name) / 'settings.json'
        path_override = patch.object(codex_hook, 'settings_path', return_value=self.path)
        path_override.start()
        self.addCleanup(path_override.stop)

    async def test_remembers_explicit_off_and_threshold_during_hot_swap(self):
        gui.save_settings(self.path, gui.CompactSettings(False, 63))
        gui.save_usage_bar_enabled(self.path, False)
        session = FakeSession(VERSION)
        await install_hook(session, {'webSocketDebuggerUrl': 'ws://test'}, SOURCE)
        immediate = session.socket.messages[2]['params']['expression']
        self.assertIn('setAutoCompact?.(false,63)', immediate)
        self.assertIn('setUsageBar?.(false)', immediate)
        self.assertFalse(gui.load_usage_bar_enabled(self.path))
        self.assertEqual(gui.load_settings(self.path), gui.CompactSettings(False, 63))

    async def test_current_page_syncs_offline_settings_without_freezing_future_reloads(self):
        for value, expected in ((True, 'true'), (False, 'false'), (ValueError(), 'false')):
            session = FakeSession(VERSION)
            with patch.object(codex_hook, 'load_usage_bar_enabled', side_effect=[value]):
                await install_hook(session, {'webSocketDebuggerUrl': 'ws://test'}, SOURCE)
            registration, immediate = session.socket.messages[1:3]
            self.assertEqual(registration['params']['source'], install_source(SOURCE))
            self.assertTrue(immediate['params']['expression'].endswith(f'setUsageBar?.({expected});'))

    async def test_actual_runtime_version_is_required(self):
        target = {'webSocketDebuggerUrl': 'ws://test'}
        with self.assertRaisesRegex(RuntimeError, '版本不一致'):
            await install_hook(FakeSession(None), target, SOURCE)
        self.assertFalse(self.path.exists())
        session = FakeSession(VERSION)
        self.assertEqual(await install_hook(session, target, SOURCE), VERSION)
        self.assertTrue(self.path.exists())
        self.assertTrue(gui.load_usage_bar_enabled(self.path))
        self.assertTrue(gui.load_settings(self.path).enabled)
        registrations = [m for m in session.socket.messages if m['method'] == 'Page.addScriptToEvaluateOnNewDocument']
        self.assertEqual(len(registrations), 1)
        self.assertEqual(registrations[0]['params']['source'], install_source(SOURCE))


class GuiPollingTests(unittest.IsolatedAsyncioTestCase):
    def snapshot(self, usage_enabled, compact_enabled=True, threshold=95):
        return json.dumps({'version': VERSION, 'usageBarEnabled': usage_enabled,
                           'compact': {'enabled': compact_enabled, 'rounds': threshold}})

    def worker(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        with patch.object(gui, 'settings_path', return_value=pathlib.Path(folder.name) / 'settings.json'):
            worker = gui.Worker()
        worker.exe = 'test-codex.exe'
        return worker

    def state(self, worker):
        messages = []
        while not worker.out.empty():
            messages.append(worker.out.get_nowait())
        return [m for m in messages if m['kind'] == 'state'][-1]

    async def test_attach_existing_never_restarts_codex_when_port_is_missing(self):
        worker = self.worker()
        with patch.object(gui, 'page_targets', return_value=[]), \
             patch.object(gui, 'find_codex', return_value=worker.exe), \
             patch.object(gui, 'live_pids') as pids, patch.object(gui, 'launch_codex') as launch:
            await worker.do_inject(None, existing_only=True)
        self.assertEqual(self.state(worker)['state'], 'off')
        pids.assert_not_called()
        launch.assert_not_called()

    async def test_unmanaged_legacy_hook_is_reported_without_silent_upgrade(self):
        worker = self.worker()
        with patch.object(gui, 'page_targets', return_value=[{'id': 'legacy'}]), \
             patch.object(gui, 'find_codex', return_value=worker.exe), \
             patch.object(gui, 'debug_port_owner_paths', return_value=[worker.exe]), \
             patch.object(gui, 'cdp_eval', AsyncMock(return_value=json.dumps({'stats': {}, 'log': []}))), \
             patch.object(gui, 'cdp_install', AsyncMock()) as installer:
            await worker.do_poll(None)
        self.assertEqual(self.state(worker)['state'], 'outdated')
        installer.assert_not_awaited()

    async def test_managed_legacy_hook_is_recovered(self):
        worker = self.worker()
        worker.injected.add('managed')
        worker.usage_bar_enabled = True
        values = [json.dumps({'version': None}), self.snapshot(False), True]
        with patch.object(gui, 'page_targets', return_value=[{'id': 'managed'}]), \
             patch.object(gui, 'find_codex', return_value=worker.exe), \
             patch.object(gui, 'debug_port_owner_paths', return_value=[worker.exe]), \
             patch.object(gui, 'cdp_eval', AsyncMock(side_effect=values)) as evaluate, \
             patch.object(gui, 'cdp_install', AsyncMock(return_value=True)) as installer:
            await worker.do_poll(None)
        installer.assert_awaited_once()
        self.assertEqual(evaluate.await_args.args[2], gui.usage_expr(True, VERSION))
        self.assertEqual(self.state(worker)['state'], 'on')

    async def test_new_window_is_injected_after_original_window_closes(self):
        worker = self.worker()
        worker.injected.add('closed-window')
        worker.usage_bar_enabled = True
        values = [self.snapshot(False), True]
        with patch.object(gui, 'page_targets', return_value=[{'id': 'new-window'}]), \
             patch.object(gui, 'find_codex', return_value=worker.exe), \
             patch.object(gui, 'debug_port_owner_paths', return_value=[worker.exe]), \
             patch.object(gui, 'cdp_eval', AsyncMock(side_effect=values)) as evaluate, \
             patch.object(gui, 'cdp_install', AsyncMock(return_value=True)) as installer:
            await worker.do_poll(None)
        installer.assert_awaited_once()
        self.assertIn('new-window', worker.injected)
        self.assertEqual(evaluate.await_args.args[2], gui.usage_expr(True, VERSION))
        self.assertEqual(self.state(worker)['state'], 'on')

    async def test_managed_window_recovers_a_missing_hook_after_reload(self):
        worker = self.worker()
        worker.injected.add('reloaded-window')
        worker.usage_bar_enabled = False
        values = [None, self.snapshot(True), False]
        with patch.object(gui, 'page_targets', return_value=[{'id': 'reloaded-window'}]), \
             patch.object(gui, 'find_codex', return_value=worker.exe), \
             patch.object(gui, 'debug_port_owner_paths', return_value=[worker.exe]), \
             patch.object(gui, 'cdp_eval', AsyncMock(side_effect=values)) as evaluate, \
             patch.object(gui, 'cdp_install', AsyncMock(return_value=True)) as installer:
            await worker.do_poll(None)
        installer.assert_awaited_once()
        self.assertEqual(evaluate.await_args.args[2], gui.usage_expr(False, VERSION))
        self.assertEqual(self.state(worker)['state'], 'on')

    def test_usage_switch_saved_while_offline_and_restored_after_save_failure(self):
        worker = self.worker()
        self.assertIs(worker.usage_bar_enabled, True)
        worker.change_usage_bar(False)
        self.assertTrue(worker.out.get_nowait()['saved'])
        with patch.object(gui, 'settings_path', return_value=worker.compact_settings_path):
            restarted = gui.Worker()
        self.assertIs(restarted.usage_bar_enabled, False)
        with patch.object(gui, 'save_usage_bar_enabled', side_effect=OSError('write failed')):
            restarted.change_usage_bar(True)
        self.assertIs(restarted.usage_bar_enabled, False)
        self.assertEqual(restarted.out.get_nowait()['kind'], 'log')
        self.assertEqual(restarted.out.get_nowait(), {'kind': 'usage-settings', 'enabled': False, 'saved': False})

    def test_both_toggles_persist_independently_across_restarts(self):
        worker = self.worker()
        worker.change_compact(True, 77)
        worker.change_usage_bar(False)
        worker.change_compact(False, None)
        with patch.object(gui, 'settings_path', return_value=worker.compact_settings_path):
            restarted = gui.Worker()
            self.assertEqual(restarted.compact_settings, gui.CompactSettings(False, 77))
            self.assertFalse(restarted.usage_bar_enabled)
            with patch.object(gui, 'save_settings', side_effect=OSError('write failed')):
                restarted.change_compact(True, None)
            self.assertEqual(restarted.compact_settings, gui.CompactSettings(False, 77))
            restarted.change_compact(True, None)
            final = gui.Worker()
            self.assertEqual(final.compact_settings, gui.CompactSettings(True, 77))
            self.assertFalse(final.usage_bar_enabled)

    async def test_compact_sync_retries_after_failure_and_skips_matching_window(self):
        worker = self.worker()
        worker.change_compact(False, 64)
        values = [self.snapshot(True), False, self.snapshot(True), True, self.snapshot(True, False, 64)]
        with patch.object(gui, 'page_targets', return_value=[{'id': 'current'}]), \
             patch.object(gui, 'find_codex', return_value=worker.exe), \
             patch.object(gui, 'debug_port_owner_paths', return_value=[worker.exe]), \
             patch.object(gui, 'cdp_eval', AsyncMock(side_effect=values)) as evaluate:
            for expected in (False, True, True):
                await worker.do_poll(None)
                self.assertIs(self.state(worker)['compact_synced'], expected)
        self.assertEqual(evaluate.await_count, 5)
        self.assertEqual(evaluate.await_args_list[1].args[2], gui.compact_expr(worker.compact_settings, VERSION))

    async def test_already_running_hook_syncs_only_when_the_value_differs(self):
        worker = self.worker()
        worker.change_usage_bar(True)
        targets = [{'id': 'first'}, {'id': 'second'}]
        values = [self.snapshot(False), True, self.snapshot(True)]
        with patch.object(gui, 'page_targets', return_value=targets), \
             patch.object(gui, 'find_codex', return_value=worker.exe), \
             patch.object(gui, 'debug_port_owner_paths', return_value=[worker.exe]), \
             patch.object(gui, 'cdp_eval', AsyncMock(side_effect=values)) as evaluate, \
             patch.object(gui, 'cdp_install', AsyncMock()) as installer:
            await worker.do_poll(None)
        installer.assert_not_awaited()
        self.assertTrue(self.state(worker)['usage_synced'])
        self.assertEqual(evaluate.await_count, 3)
        self.assertEqual(evaluate.await_args_list[1].args, (None, targets[0], gui.usage_expr(True, VERSION)))

    async def test_switch_rechecks_owner_before_writing_and_skips_stale_process(self):
        worker = self.worker()
        worker.injected.add('managed')
        worker.last_debug_check = time.monotonic()
        worker.debug_status = 'current'
        value = self.snapshot(False)
        with patch.object(gui, 'find_codex', return_value=worker.exe), \
             patch.object(gui, 'debug_port_owner_paths', return_value=['old-codex.exe']), \
             patch.object(gui, 'page_targets', return_value=[{'id': 'managed'}]), \
             patch.object(gui, 'cdp_eval', AsyncMock(return_value=value)) as evaluate:
            await worker.do_poll(None)
        evaluate.assert_awaited_once_with(None, {'id': 'managed'}, gui.STATS_EXPR)
        self.assertEqual(self.state(worker)['state'], 'outdated')

    async def test_sync_failure_does_not_disable_retry_and_is_retried_next_poll(self):
        worker = self.worker()
        worker.change_usage_bar(True)
        value = self.snapshot(False)
        values = [value, OSError('closed'), value, True]
        with patch.object(gui, 'find_codex', return_value=worker.exe), \
             patch.object(gui, 'debug_port_owner_paths', return_value=[worker.exe]), \
             patch.object(gui, 'page_targets', return_value=[{'id': 'managed'}]), \
             patch.object(gui, 'cdp_eval', AsyncMock(side_effect=values)):
            await worker.do_poll(None)
            first = self.state(worker)
            self.assertEqual(first['state'], 'on')
            self.assertFalse(first['usage_synced'])
            await worker.do_poll(None)
            self.assertTrue(self.state(worker)['usage_synced'])

    async def test_old_codex_process_is_reported_even_when_hook_version_is_current(self):
        worker = self.worker()
        worker.exe = r'C:\Program Files\WindowsApps\OpenAI.Codex_26.1212\app\ChatGPT.exe'
        current_hook = json.dumps({'version': VERSION, 'stats': {}, 'log': []})
        with patch.object(gui, 'find_codex', return_value=worker.exe), \
             patch.object(gui, 'debug_port_owner_paths', return_value=[
                 r'C:\Program Files\WindowsApps\OpenAI.Codex_26.1111\app\ChatGPT.exe'
             ], create=True), \
             patch.object(gui, 'page_targets', return_value=[{'id': 'old-app'}]), \
             patch.object(gui, 'cdp_eval', AsyncMock(return_value=current_hook)):
            await worker.do_poll(None)
        state = self.state(worker)
        self.assertEqual(state['state'], 'outdated')
        self.assertIn('Codex', state['msg'])

    async def test_manual_injection_does_not_attach_to_old_codex_process(self):
        worker = self.worker()
        worker.exe = r'C:\Program Files\WindowsApps\OpenAI.Codex_26.1111\app\ChatGPT.exe'
        current = r'C:\Program Files\WindowsApps\OpenAI.Codex_26.1212\app\ChatGPT.exe'
        installer = AsyncMock(return_value=VERSION)
        with patch.object(gui, 'find_codex', return_value=current), \
             patch.object(gui, 'debug_port_owner_paths', return_value=[
                 r'C:\Program Files\WindowsApps\OpenAI.Codex_26.1111\app\ChatGPT.exe'
             ], create=True), \
             patch.object(gui, 'page_targets', return_value=[{'id': 'old-app'}]), \
             patch.object(gui, 'cdp_install', installer):
            await worker.do_inject(None)
        installer.assert_not_awaited()
        self.assertEqual(self.state(worker)['state'], 'outdated')
        self.assertEqual(worker.exe, current, '跨更新后手动注入前必须刷新已注册安装路径')

    async def test_new_window_is_not_auto_injected_after_codex_update(self):
        worker = self.worker()
        worker.injected.add('previous-window')
        worker.exe = r'C:\Program Files\WindowsApps\OpenAI.Codex_26.1212\app\ChatGPT.exe'
        worker.last_debug_check = time.monotonic()
        worker.debug_status = 'current'
        installer = AsyncMock(return_value=True)
        with patch.object(gui, 'find_codex', return_value=worker.exe), \
             patch.object(gui, 'debug_port_owner_paths', return_value=[
                 r'C:\Program Files\WindowsApps\OpenAI.Codex_26.1111\app\ChatGPT.exe'
             ]), \
             patch.object(gui, 'page_targets', return_value=[{'id': 'new-window'}]), \
             patch.object(gui, 'cdp_install', installer):
            await worker.do_poll(None)
        installer.assert_not_awaited()
        self.assertEqual(self.state(worker)['state'], 'outdated')

    async def test_managed_page_reload_rechecks_owner_before_recovery_injection(self):
        worker = self.worker()
        worker.injected.add('reloaded-window')
        worker.last_debug_check = time.monotonic()
        worker.debug_status = 'current'
        current_hook = json.dumps({'version': VERSION, 'stats': {}, 'log': []})
        installer = AsyncMock(return_value=True)
        with patch.object(gui, 'find_codex', return_value=worker.exe), \
             patch.object(gui, 'debug_port_owner_paths', return_value=[
                 r'C:\Program Files\WindowsApps\OpenAI.Codex_26.1111\app\ChatGPT.exe'
             ]), \
             patch.object(gui, 'page_targets', return_value=[{'id': 'reloaded-window'}]), \
             patch.object(gui, 'cdp_eval', AsyncMock(side_effect=[None, current_hook])), \
             patch.object(gui, 'cdp_install', installer):
            await worker.do_poll(None)
        installer.assert_not_awaited()
        self.assertEqual(self.state(worker)['state'], 'outdated')


if __name__ == '__main__':
    unittest.main()
