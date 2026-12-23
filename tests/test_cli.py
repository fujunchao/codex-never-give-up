"""CLI 持续注入必须覆盖新窗口，且单个窗口失败不能阻塞其他窗口。"""
import contextlib
import importlib.util
import io
import pathlib
import unittest
from unittest.mock import AsyncMock, patch

ROOT = pathlib.Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location('retry_cli', ROOT / 'codex-inject.py')
cli = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cli)


class StopWatching(Exception):
    pass


class FakeSession:
    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        pass


def target(name):
    return {'id': name, 'type': 'page', 'url': f'app://-/{name}', 'webSocketDebuggerUrl': f'ws://{name}'}


class CliWatchTests(unittest.IsolatedAsyncioTestCase):
    async def test_watch_continues_after_a_failed_window(self):
        original, broken, new = map(target, ('original', 'broken', 'new'))
        # 原窗口关闭后同时出现两个新窗口；其中一个失败，另一个仍必须注入。
        installer = AsyncMock(side_effect=['OK original', RuntimeError('窗口已关闭'), 'OK new'])
        with patch.object(cli, 'WATCH', True), \
             patch.object(cli, 'app_exe', return_value=pathlib.Path('ChatGPT.exe')), \
             patch.object(cli, 'debug_port_owner_paths', return_value=['ChatGPT.exe'], create=True), \
             patch.object(cli, 'http_json', side_effect=[[original], [broken, new]]), \
             patch.object(cli.aiohttp, 'ClientSession', return_value=FakeSession()), \
             patch.object(cli, 'inject_into', installer), \
             patch.object(cli.asyncio, 'sleep', AsyncMock(side_effect=StopWatching)), \
             contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaises(StopWatching):
                await cli.run()
        self.assertEqual([call.args[1]['id'] for call in installer.await_args_list], ['original', 'broken', 'new'])
        self.assertEqual(installer.await_args_list[-1].kwargs, {'force': False})
        module = (ROOT / 'codex-usage-bar.js').read_text(encoding='utf-8')
        for call in installer.await_args_list:
            self.assertIn(module, call.args[2])
            self.assertNotIn('/* USAGE_BAR_MODULE */', call.args[2])

    async def test_initial_injection_failure_returns_a_failure(self):
        with patch.object(cli, 'app_exe', return_value=pathlib.Path('ChatGPT.exe')), \
             patch.object(cli, 'debug_port_owner_paths', return_value=['ChatGPT.exe'], create=True), \
             patch.object(cli, 'http_json', return_value=[target('broken')]), \
             patch.object(cli.aiohttp, 'ClientSession', return_value=FakeSession()), \
             patch.object(cli, 'inject_into', AsyncMock(side_effect=RuntimeError('调试接口失败'))), \
             contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaises(SystemExit) as result:
                await cli.run()
        self.assertIn('注入失败', str(result.exception))

    async def test_old_codex_debug_target_is_rejected_without_force(self):
        current_exe = pathlib.Path(
            r'C:\Program Files\WindowsApps\OpenAI.Codex_26.1212\app\ChatGPT.exe')
        old_exe = r'C:\Program Files\WindowsApps\OpenAI.Codex_26.1111\app\ChatGPT.exe'
        installer = AsyncMock()
        with patch.object(cli, 'FORCE', False), \
             patch.object(cli, 'app_exe', return_value=current_exe), \
             patch.object(cli, 'debug_port_owner_paths', return_value=[old_exe], create=True), \
             patch.object(cli, 'http_json', return_value=[target('old-app')]), \
             patch.object(cli, 'inject_into', installer), \
             contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaises(SystemExit) as result:
                await cli.run()
        self.assertIn('旧版 Codex', str(result.exception))
        installer.assert_not_awaited()

    async def test_force_relaunches_old_codex_debug_target(self):
        current_exe = pathlib.Path(
            r'C:\Program Files\WindowsApps\OpenAI.Codex_26.1212\app\ChatGPT.exe')
        old_exe = r'C:\Program Files\WindowsApps\OpenAI.Codex_26.1111\app\ChatGPT.exe'
        old_target, new_target = target('old-app'), target('new-app')
        installer = AsyncMock(return_value='OK new-app')
        with patch.object(cli, 'FORCE', True), \
             patch.object(cli, 'app_exe', return_value=current_exe), \
             patch.object(cli, 'debug_port_owner_paths', side_effect=[
                 [old_exe], [str(current_exe)], [str(current_exe)]
             ], create=True), \
             patch.object(cli, 'http_json', side_effect=[[old_target], [new_target]]), \
             patch.object(cli, 'live_pids', side_effect=[['123'], [], []]), \
             patch.object(cli, 'ps'), \
             patch.object(cli, 'launch_codex', return_value=456), \
             patch.object(cli.aiohttp, 'ClientSession', return_value=FakeSession()), \
             patch.object(cli, 'inject_into', installer), \
             patch.object(cli.time, 'sleep'), \
             contextlib.redirect_stdout(io.StringIO()):
            await cli.run()
        self.assertEqual([call.args[1]['id'] for call in installer.await_args_list], ['new-app'])

    async def test_watch_stops_when_debug_port_changes_to_old_codex(self):
        original, new = target('current-app'), target('after-update')
        installer = AsyncMock(return_value='OK current-app')
        current_exe = pathlib.Path('ChatGPT.exe')
        old_exe = r'C:\Program Files\WindowsApps\OpenAI.Codex_26.1111\app\ChatGPT.exe'
        output = io.StringIO()
        with patch.object(cli, 'WATCH', True), \
             patch.object(cli, 'FORCE', False), \
             patch.object(cli, 'app_exe', return_value=current_exe), \
             patch.object(cli, 'debug_port_owner_paths', side_effect=[['ChatGPT.exe'], ['ChatGPT.exe'], [old_exe]]), \
             patch.object(cli, 'http_json', side_effect=[[original], [new]]), \
             patch.object(cli.aiohttp, 'ClientSession', return_value=FakeSession()), \
             patch.object(cli, 'inject_into', installer), \
             contextlib.redirect_stdout(output):
            await cli.run()
        self.assertEqual([call.args[1]['id'] for call in installer.await_args_list], ['current-app'])
        self.assertIn('停止监听', output.getvalue())

    async def test_cli_rechecks_codex_version_immediately_before_injection(self):
        current_exe = pathlib.Path('ChatGPT.exe')
        old_exe = r'C:\Program Files\WindowsApps\OpenAI.Codex_26.1111\app\ChatGPT.exe'
        installer = AsyncMock()
        with patch.object(cli, 'FORCE', False), \
             patch.object(cli, 'app_exe', return_value=current_exe), \
             patch.object(cli, 'debug_port_owner_paths', side_effect=[['ChatGPT.exe'], [old_exe]]), \
             patch.object(cli, 'http_json', return_value=[target('switched-app')]), \
             patch.object(cli.aiohttp, 'ClientSession', return_value=FakeSession()), \
             patch.object(cli, 'inject_into', installer), \
             contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaisesRegex(SystemExit, '注入前'):
                await cli.run()
        installer.assert_not_awaited()


if __name__ == '__main__':
    unittest.main()
