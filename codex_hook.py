"""GUI、命令行与热换工具共用的注入和版本校验。"""
import asyncio
import json
import os
from pathlib import Path
import re
import subprocess

from auto_compact_settings import (CompactSettings, ensure_settings, load_settings,
                                   load_usage_bar_enabled, settings_path)


USAGE_MODULE_NAME = 'codex-usage-bar.js'
USAGE_MODULE_MARKER = '/* USAGE_BAR_MODULE */'


def load_hook_source(path):
    """从同一目录读取主脚本和用量条，组装成可独立运行的注入源码。"""
    path = Path(path)
    source = path.read_text(encoding='utf-8')
    if source.count(USAGE_MODULE_MARKER) != 1:
        raise ValueError('主脚本必须包含且只包含一个 USAGE_BAR_MODULE 标记')
    usage = path.with_name(USAGE_MODULE_NAME).read_text(encoding='utf-8')
    if not usage.strip():
        raise ValueError(f'{USAGE_MODULE_NAME} 为空')
    return source.replace(USAGE_MODULE_MARKER, usage)


def debug_owner_status(owner_paths, current_exe):
    """判断调试端口所属进程是否来自当前注册的 Codex 安装。"""
    if not current_exe or not owner_paths:
        return "unknown"

    def normalized(path):
        return os.path.normcase(os.path.normpath(os.path.abspath(os.fspath(path))))

    expected = normalized(current_exe)
    owners = {normalized(path) for path in owner_paths if path}
    if not owners:
        return "unknown"
    return "current" if owners == {expected} else "stale"


def debug_port_owner_paths(port):
    """读取监听调试端口的进程可执行文件路径，查询失败时返回空列表。"""
    port = int(port)
    if not 1 <= port <= 65535:
        raise ValueError("调试端口必须在 1 到 65535 之间")
    command = (
        f"$owners = @(Get-NetTCPConnection -State Listen -LocalPort {port} "
        "-ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique); "
        "foreach ($ownerId in $owners) { "
        "$proc = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $ownerId) "
        "-ErrorAction SilentlyContinue; "
        "if ($proc -and $proc.ExecutablePath) { $proc.ExecutablePath } }"
    )
    try:
        result = subprocess.run(
            ["powershell", "-NoProfile", "-Command", command],
            capture_output=True,
            text=True,
            errors="replace",
            creationflags=0x08000000,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    if result.returncode != 0:
        return []
    return [line.strip() for line in result.stdout.splitlines() if line.strip()]


def hook_version(source):
    match = re.search(r'\bconst\s+HOOK_VERSION\s*=\s*"([^"]+)"', source)
    if not match:
        raise ValueError("注入脚本缺少 HOOK_VERSION 版本标记")
    return match.group(1)


def install_source(source, force=False):
    """只替换版本不同的脚本；页面重载时也执行同样的检查。"""
    version = json.dumps(hook_version(source))
    keep_current = "" if force else f"if (previous && previous.version === {version}) return;"
    return (
        "(() => { const previous = window.__codexRetryHook;"
        + keep_current +
        "if (previous) {"
        "if (typeof previous.setBackgroundSend === 'function') previous.setBackgroundSend(false);"
        "if (typeof previous.setRecovery === 'function') previous.setRecovery(false);"
        "if (typeof previous.stop === 'function') previous.stop();"
        "delete window.__codexRetryHook; }\n" + source + "\n})()"
    )


async def install_hook(session, target, source, force=True):
    expected = hook_version(source)
    wrapped = install_source(source)
    # 命令行和热换也要应用离线时保存的设置。重载脚本沿用窗口中最后一次切换的值。
    path = settings_path()
    try:
        enabled = load_usage_bar_enabled(path)
    except (OSError, ValueError):
        enabled = False
    try:
        compact = load_settings(path)
    except (OSError, ValueError):
        compact = CompactSettings(False)
    current = install_source(source, force=force) + (
        f';\nwindow.__codexRetryHook?.setAutoCompact?.({json.dumps(compact.enabled)},{compact.threshold})'
        f';\nwindow.__codexRetryHook?.setUsageBar?.({json.dumps(enabled)});'
    )
    async with session.ws_connect(target["webSocketDebuggerUrl"], max_msg_size=0, timeout=15) as ws:
        call_id = 0

        async def call(method, params=None):
            nonlocal call_id
            call_id += 1
            await ws.send_json({"id": call_id, "method": method, "params": params or {}})
            while True:
                reply = json.loads(await asyncio.wait_for(ws.receive_str(), timeout=15))
                if reply.get("id") == call_id:
                    if reply.get("error"):
                        raise RuntimeError(f"调试接口失败：{reply['error']}")
                    return reply.get("result", {})

        await call("Page.enable")
        await call("Page.addScriptToEvaluateOnNewDocument", {"source": wrapped})
        result = await call("Runtime.evaluate", {"expression": current})
        if result.get("exceptionDetails"):
            raise RuntimeError(result["exceptionDetails"].get("text", "注入脚本执行失败"))
        result = await call("Runtime.evaluate", {
            "expression": "window.__codexRetryHook && window.__codexRetryHook.version",
            "returnByValue": True,
        })
        actual = result.get("result", {}).get("value")
        if actual != expected:
            raise RuntimeError(f"注入版本不一致：预期 {expected}，实际 {actual or '无版本标记'}")
        try:
            ensure_settings(path)
        except (OSError, ValueError) as error:
            # 只读目录或配置损坏时保留原文件，已安装的重试脚本仍可工作。
            import warnings
            warnings.warn(f'无法补齐本地设置，独立插件可能重复显示：{error}', RuntimeWarning)
        return actual
