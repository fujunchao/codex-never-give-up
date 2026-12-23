"""将当前脚本热换进 Codex，并核对版本；无需重启应用。"""
import asyncio
import json
import pathlib
import subprocess
import sys
import urllib.request

import aiohttp

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from codex_hook import debug_owner_status, debug_port_owner_paths, install_hook, load_hook_source

PORT = 9333


def current_codex_exe():
    try:
        result = subprocess.run(
            ['powershell', '-NoProfile', '-Command', "(Get-AppxPackage -Name 'OpenAI.Codex').InstallLocation"],
            capture_output=True, text=True, errors='replace', creationflags=0x08000000,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if result.returncode != 0 or not result.stdout.strip():
        return None
    exe = pathlib.Path(result.stdout.strip()) / 'app' / 'ChatGPT.exe'
    return exe if exe.exists() else None


async def main():
    source = load_hook_source(ROOT / 'codex-retry-hook.js')
    with urllib.request.urlopen(f'http://127.0.0.1:{PORT}/json/list', timeout=5) as response:
        targets = [t for t in json.load(response) if t.get('type') == 'page' and t.get('webSocketDebuggerUrl')]
    if not targets:
        raise RuntimeError('调试接口中没有可注入的 Codex 页面')
    current_exe = current_codex_exe()
    owners = debug_port_owner_paths(PORT)
    owner_status = debug_owner_status(owners, current_exe)
    if owner_status != 'current':
        if owner_status == 'stale':
            raise RuntimeError(f'调试端口属于旧版 Codex：{", ".join(owners)}；当前安装：{current_exe}')
        raise RuntimeError('无法确认调试端口所属的 Codex 版本，已停止热换')
    async with aiohttp.ClientSession() as session:
        for target in targets:
            current_exe = current_codex_exe()
            owners = debug_port_owner_paths(PORT)
            if debug_owner_status(owners, current_exe) != 'current':
                raise RuntimeError('热换前的 Codex 进程版本核对失败，已停止注入')
            version = await install_hook(session, target, source)
            print(f"  {target.get('url', '?')[:60]}  已核对脚本版本：{version}")


if __name__ == '__main__':
    asyncio.run(main())
