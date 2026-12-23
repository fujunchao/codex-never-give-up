"""热换脚本必须确认调试端口属于当前注册的 Codex 安装。"""
import asyncio
import importlib.util
import json
import pathlib
import unittest
from unittest.mock import AsyncMock, patch

ROOT = pathlib.Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location('hotswap_tool', ROOT / 'tools' / 'hotswap.py')
hotswap = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hotswap)


class FakeResponse:
    def __enter__(self):
        return self

    def __exit__(self, *args):
        pass

    def read(self):
        return json.dumps([{
            'id': 'old-app',
            'type': 'page',
            'webSocketDebuggerUrl': 'ws://old-app',
        }]).encode()


class HotSwapOwnershipTests(unittest.IsolatedAsyncioTestCase):
    async def test_hotswap_includes_usage_module(self):
        current = pathlib.Path('ChatGPT.exe')
        with patch.object(hotswap, 'current_codex_exe', return_value=current), \
             patch.object(hotswap, 'debug_port_owner_paths', return_value=[str(current)]), \
             patch.object(hotswap.urllib.request, 'urlopen', return_value=FakeResponse()), \
             patch.object(hotswap, 'install_hook', AsyncMock(return_value='test')) as installer:
            await hotswap.main()
        installer.assert_awaited_once()
        source = installer.await_args.args[2]
        self.assertIn((ROOT / 'codex-usage-bar.js').read_text(encoding='utf-8'), source)
        self.assertNotIn('/* USAGE_BAR_MODULE */', source)

    async def test_hotswap_refuses_old_codex_process(self):
        current = pathlib.Path(
            r'C:\Program Files\WindowsApps\OpenAI.Codex_26.1212\app\ChatGPT.exe')
        old = r'C:\Program Files\WindowsApps\OpenAI.Codex_26.1111\app\ChatGPT.exe'
        installer = AsyncMock()
        with patch.object(hotswap, 'current_codex_exe', return_value=current), \
             patch.object(hotswap, 'debug_port_owner_paths', return_value=[old]), \
             patch.object(hotswap.urllib.request, 'urlopen', return_value=FakeResponse()), \
             patch.object(hotswap, 'install_hook', installer):
            with self.assertRaisesRegex(RuntimeError, '旧版 Codex'):
                await hotswap.main()
        installer.assert_not_awaited()

    async def test_hotswap_rechecks_owner_immediately_before_injection(self):
        current = pathlib.Path(
            r'C:\Program Files\WindowsApps\OpenAI.Codex_26.1212\app\ChatGPT.exe')
        old = r'C:\Program Files\WindowsApps\OpenAI.Codex_26.1111\app\ChatGPT.exe'
        installer = AsyncMock()
        with patch.object(hotswap, 'current_codex_exe', return_value=current), \
             patch.object(hotswap, 'debug_port_owner_paths', side_effect=[[str(current)], [old]]), \
             patch.object(hotswap.urllib.request, 'urlopen', return_value=FakeResponse()), \
             patch.object(hotswap, 'install_hook', installer):
            with self.assertRaisesRegex(RuntimeError, '热换前'):
                await hotswap.main()
        installer.assert_not_awaited()


if __name__ == '__main__':
    unittest.main()
