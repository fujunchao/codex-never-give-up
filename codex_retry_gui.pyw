#!/usr/bin/env pythonw
"""Codex 自動重試 — 一鍵注入的 GUI。點一下就好，沒有黑框。

  pythonw codex_retry_gui.pyw              直接跑
  python  codex_retry_gui.pyw --selftest   自我檢查（不開視窗）
  python  codex_retry_gui.pyw --attach-existing   仅连接已运行的 Codex，不关闭或重启应用
"""
import asyncio, json, os, queue, subprocess, sys, threading, time
import urllib.request
from codex_hook import debug_owner_status, debug_port_owner_paths, hook_version, install_hook, load_hook_source
from auto_compact_settings import (CompactSettings, DEFAULT_THRESHOLD,
                                   load_settings, parse_threshold, save_settings,
                                   load_usage_bar_enabled, save_usage_bar_enabled, settings_path)

PORT = 9333
POLL_MS = 400
INSTALL_CHECK_SECONDS = 30
DEBUG_OWNER_CHECK_SECONDS = 15
NO_WINDOW = 0x08000000          # CREATE_NO_WINDOW，不讓 powershell 閃黑框

# CODEX 路徑狀態
P_SEARCH, P_FOUND, P_MISSING, P_INJECTED = '搜尋中', '已找到', '未安裝', '已注入'
# 只有這兩個狀態代表路徑確定存在，才允許注入
P_OK = (P_FOUND, P_INJECTED)


def res_dir():
    # PyInstaller 打包後資源在 _MEIPASS，沒打包就是腳本自己的目錄
    return getattr(sys, '_MEIPASS', os.path.dirname(os.path.abspath(__file__)))


def hook_src():
    p = os.path.join(res_dir(), 'codex-retry-hook.js')
    if not os.path.exists(p):
        raise FileNotFoundError('找不到 codex-retry-hook.js')
    return load_hook_source(p)


def ps(cmd):
    return subprocess.run(['powershell', '-NoProfile', '-Command', cmd],
                          capture_output=True, text=True,
                          creationflags=NO_WINDOW).stdout.strip()


def activate_msix(aumid, args):
    """Store/MSIX 不能 CreateProcess（WinError 5），要用 IApplicationActivationManager。"""
    import ctypes
    from ctypes import wintypes

    class GUID(ctypes.Structure):
        _fields_ = (('Data1', wintypes.DWORD),
                    ('Data2', wintypes.WORD),
                    ('Data3', wintypes.WORD),
                    ('Data4', wintypes.BYTE * 8))

        def __init__(self, s):
            super().__init__()
            ctypes.oledll.ole32.CLSIDFromString(s, ctypes.byref(self))

    ole32 = ctypes.oledll.ole32
    try:
        ole32.CoInitializeEx(None, 0x2)
    except OSError:
        pass
    clsid = GUID('{45BA127D-10A8-46EA-8AB7-56EA9078943C}')
    iid = GUID('{2e941141-7f97-4756-ba1d-9decde894a3d}')
    mgr = ctypes.c_void_p()
    ole32.CoCreateInstance(ctypes.byref(clsid), None, 4, ctypes.byref(iid),
                           ctypes.byref(mgr))
    vtbl = ctypes.cast(mgr, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p)))[0]
    ActivateApplication = ctypes.WINFUNCTYPE(
        ctypes.HRESULT, ctypes.c_void_p, wintypes.LPCWSTR, wintypes.LPCWSTR,
        ctypes.c_int, ctypes.POINTER(wintypes.DWORD)
    )(vtbl[3])
    pid = wintypes.DWORD()
    hr = ActivateApplication(mgr, aumid, args or '', 0, ctypes.byref(pid))
    if hr < 0:
        raise OSError(None, 'ActivateApplication failed', None, hr & 0xFFFFFFFF)
    if not pid.value:
        raise RuntimeError('ActivateApplication 沒有回傳 pid')
    return pid.value


def launch_codex(port):
    fam = ps("(Get-AppxPackage -Name 'OpenAI.Codex').PackageFamilyName")
    if not fam:
        raise RuntimeError('找不到 OpenAI.Codex PackageFamilyName')
    args = (f'--remote-debugging-port={port} '
            '--remote-debugging-address=127.0.0.1 '
            '--remote-allow-origins=*')
    return activate_msix(f'{fam}!App', args)


def find_codex():
    """回傳 ChatGPT.exe 的完整路徑，找不到回 None。"""
    loc = ps("(Get-AppxPackage -Name 'OpenAI.Codex').InstallLocation")
    if not loc:
        return None
    p = os.path.join(loc, 'app', 'ChatGPT.exe')
    if os.path.exists(p):
        return p
    return None


def live_pids():
    out = ps("(Get-Process -Name ChatGPT -ErrorAction SilentlyContinue | "
             "Where-Object { $_.Path -like '*OpenAI.Codex*' }).Id -join ','")
    return [x for x in out.split(',') if x.strip()]


def page_targets():
    try:
        with urllib.request.urlopen(f'http://127.0.0.1:{PORT}/json/list', timeout=3) as r:
            return [t for t in json.loads(r.read())
                    if t.get('type') == 'page' and t.get('webSocketDebuggerUrl')]
    except Exception:
        return []


STATS_EXPR = ("(()=>{const h=window.__codexRetryHook;"
              "if(!h)return null;let usageBarEnabled=null,compact=null;"
              "try{usageBarEnabled=h.usageBarStatus?.()?.enabled??null;}catch{}"
              "try{const c=h.autoCompactStatus?.();if(c)compact={enabled:c.enabled,rounds:c.rounds};}catch{}"
              "return JSON.stringify({version:h.version||null,stats:h.stats(),"
              "log:h.log().slice(-6),usageBarEnabled,compact});})()")


def usage_expr(enabled, version):
    """变更前确认版本与接口，变更后重新读取开关以确认实际状态。"""
    return ("(()=>{const h=window.__codexRetryHook;"
            f"if(!h||h.version!=={json.dumps(version)}||typeof h.setUsageBar!=='function'||"
            "typeof h.usageBarStatus!=='function')return null;"
            f"h.setUsageBar({json.dumps(enabled)});return h.usageBarStatus().enabled;}})()")


def compact_expr(settings, version):
    """同步压缩开关与轮次，并校验脚本实际应用的值。"""
    enabled = 'true' if settings.enabled else 'false'
    return ("(()=>{const h=window.__codexRetryHook;"
            f"if(!h||h.version!=={json.dumps(version)}||typeof h.setAutoCompact!=='function')return null;"
            f"const c=h.setAutoCompact({enabled},{settings.threshold});"
            f"return c?.enabled==={enabled}&&c.rounds==={settings.threshold};}})()")


async def cdp_eval(session, target, expr):
    async with session.ws_connect(target['webSocketDebuggerUrl'],
                                  max_msg_size=0, timeout=15) as ws:
        await ws.send_json({'id': 1, 'method': 'Runtime.evaluate',
                            'params': {'expression': expr, 'returnByValue': True}})
        while True:
            m = json.loads(await ws.receive_str())
            if m.get('id') == 1:
                break
        return (m.get('result') or {}).get('result', {}).get('value')


async def cdp_install(session, target, src, force=True):
    await install_hook(session, target, src, force=force)
    return True


class Worker(threading.Thread):
    """所有網路 / 子行程都在這裡跑，GUI 只讀 out 佇列。"""

    def __init__(self):
        super().__init__(daemon=True)
        self.out = queue.Queue()
        self.cmd = queue.Queue()
        self.injected = set()
        self.exe = None
        self.last_install_check = 0.0
        self.last_debug_check = 0.0
        self.debug_status = 'unknown'
        self.debug_owner_paths = []
        self.path_state = P_SEARCH
        # 累計點擊要單調遞增：hook 的 stats 會因為閒置歸零，不能拿來加總。
        # 改成數 log 裡不重複的 click 行。
        self.seen_clicks = set()
        self.expected_version = hook_version(hook_src())
        self.compact_settings_path = settings_path()
        try:
            self.compact_settings = load_settings(self.compact_settings_path)
        except (OSError, ValueError) as e:
            self.compact_settings = CompactSettings(False)
            self.say('log', line=f'自动压缩设置读取失败，已关闭：{e}')
        try:
            self.usage_bar_enabled = load_usage_bar_enabled(self.compact_settings_path)
        except (OSError, ValueError) as e:
            self.usage_bar_enabled = False
            self.say('log', line=f'API 用量统计条设置读取失败，已关闭：{e}')

    def say(self, kind, **kw):
        self.out.put(dict(kind=kind, **kw))

    def set_path(self, state, path=None):
        if state != self.path_state:
            self.path_state = state
            self.say('path', state=state, path=path or self.exe or '')

    async def refresh_install_path(self, force=False):
        now = time.monotonic()
        if not force and now - self.last_install_check < INSTALL_CHECK_SECONDS:
            return self.exe
        self.last_install_check = now
        loop = asyncio.get_running_loop()
        current = await loop.run_in_executor(None, find_codex)
        if current != self.exe:
            previous = self.exe
            self.exe = current
            self.last_debug_check = 0.0
            self.path_state = P_SEARCH
            self.set_path(P_FOUND if current else P_MISSING, current or '')
            if current:
                self.say('log', line=f'Codex 安装路径已刷新：{current}')
            elif previous:
                self.say('log', line='未找到已注册的 Codex 安装')
        return self.exe

    async def inspect_debug_owner(self, force=False):
        if force:
            await self.refresh_install_path(force=True)
        now = time.monotonic()
        if not force and now - self.last_debug_check < DEBUG_OWNER_CHECK_SECONDS:
            return self.debug_status
        loop = asyncio.get_running_loop()
        try:
            self.debug_owner_paths = await loop.run_in_executor(
                None, debug_port_owner_paths, PORT)
        except Exception as e:
            self.debug_owner_paths = []
            self.say('log', line=f'无法读取调试端口进程：{e}')
        self.debug_status = debug_owner_status(self.debug_owner_paths, self.exe)
        self.last_debug_check = time.monotonic()
        return self.debug_status

    def debug_owner_message(self):
        if self.debug_status == 'stale':
            owner = ', '.join(self.debug_owner_paths) or '未知进程'
            return (f'调试端口仍连接旧版 Codex。请完全退出旧窗口后再注入。'
                    f'当前版本路径：{self.exe}；旧进程路径：{owner}')
        return ('无法确认调试端口所属的 Codex 版本。为避免注入到旧窗口，请完全退出 Codex 后重试。')

    def run(self):
        asyncio.run(self.loop())

    async def loop(self):
        import aiohttp
        self.say('path', state=P_SEARCH, path='')
        self.exe = await asyncio.get_running_loop().run_in_executor(None, find_codex)
        self.last_install_check = time.monotonic()
        if self.exe:
            self.path_state = P_SEARCH          # 讓 set_path 一定會發出通知
            self.set_path(P_FOUND, self.exe)
            self.say('log', line=f'Codex: {self.exe}')
        else:
            self.path_state = P_SEARCH
            self.set_path(P_MISSING)
            self.say('log', line='找不到 OpenAI.Codex 套件，無法注入')
        async with aiohttp.ClientSession() as s:
            c = None
            while True:
                if c == 'quit':
                    return
                if c in ('inject', 'attach-existing'):
                    try:
                        if self.exe:
                            await self.do_inject(s, existing_only=c == 'attach-existing')
                        else:
                            self.say('log', line='沒有 Codex 路徑，注入已略過')
                    except Exception as e:
                        self.say('state', state='error', msg=f'啟動/注入失敗: {e}')
                        self.say('log', line=f'{type(e).__name__}: {e}')
                elif isinstance(c, tuple) and c and c[0] == 'usage-settings':
                    self.change_usage_bar(c[1])
                elif isinstance(c, tuple) and c and c[0] == 'compact-settings':
                    self.change_compact(c[1], c[2])
                await self.do_poll(s)
                if not self.exe:                # 之後才安裝的話也能接上
                    self.exe = await asyncio.get_running_loop().run_in_executor(
                        None, find_codex)
                    if self.exe:
                        self.set_path(P_FOUND, self.exe)
                        self.say('log', line=f'Codex: {self.exe}')
                # 有界面操作时立即处理，空闲时仍每两秒轮询一次。
                try:
                    c = await asyncio.to_thread(self.cmd.get, timeout=2)
                except queue.Empty:
                    c = None

    def change_compact(self, enabled, threshold):
        try:
            # 切换开关沿用已保存的轮次，输入框内尚未确认的草稿继续保留。
            value = self.compact_settings.threshold if threshold is None else threshold
            settings = CompactSettings(enabled, value)
            save_settings(self.compact_settings_path, settings)
        except (OSError, ValueError, TypeError) as e:
            self.say('log', line=f'自动压缩设置保存失败：{e}')
            self.say('compact-settings', enabled=self.compact_settings.enabled,
                     threshold=self.compact_settings.threshold, applied=False, error=str(e))
            return
        self.compact_settings = settings
        self.say('compact-settings', enabled=enabled, threshold=settings.threshold,
                 applied=True, toggle_only=threshold is None)

    def change_usage_bar(self, enabled):
        try:
            save_usage_bar_enabled(self.compact_settings_path, enabled)
        except (OSError, ValueError, TypeError) as e:
            self.say('log', line=f'API 用量统计条设置保存失败：{e}')
            self.say('usage-settings', enabled=self.usage_bar_enabled, saved=False)
            return
        self.usage_bar_enabled = enabled
        self.say('usage-settings', enabled=enabled, saved=True)

    async def do_poll(self, s):
        await self.refresh_install_path()
        tg = page_targets()
        if not tg:
            self.say('state', state='off',
                     msg='Codex 開著但沒注入' if live_pids() else '未注入')
            if self.exe:
                self.set_path(P_FOUND, self.exe)
            return
        unseen_targets = [t for t in tg if t['id'] not in self.injected]
        if await self.inspect_debug_owner(force=bool(unseen_targets)) != 'current':
            self.say('state', state='outdated', msg=self.debug_owner_message())
            return
        # 用户已启动注入后，即使原窗口关闭，也要给所有新窗口补上脚本。
        if self.injected:
            src = hook_src()
            self.expected_version = hook_version(src)
            for t in [t for t in tg if t['id'] not in self.injected]:
                try:
                    if await self.inspect_debug_owner(force=True) != 'current':
                        self.say('state', state='outdated', msg=self.debug_owner_message())
                        return
                    if await cdp_install(s, t, src, force=False):
                        self.injected.add(t['id'])
                        self.say('log', line='新窗口已补上当前版本脚本')
                except Exception as e:
                    self.say('log', line=f'新窗口注入失败：{e}')
        lines, live, outdated = [], 0, 0
        usage_synced = compact_synced = True
        old_version = None
        for t in tg:
            try:
                v = await cdp_eval(s, t, STATS_EXPR)
                if not v and t['id'] in self.injected:
                    # 页面重载后实例可能尚未恢复，同一窗口也需要补注入。
                    if await self.inspect_debug_owner(force=True) != 'current':
                        self.say('state', state='outdated', msg=self.debug_owner_message())
                        return
                    await cdp_install(s, t, hook_src(), force=False)
                    v = await cdp_eval(s, t, STATS_EXPR)
            except Exception:
                continue
            if not v:
                continue
            d = json.loads(v)
            if d.get('version') != self.expected_version:
                # 尚未点击注入时只提示；已管理的窗口可自动恢复到当前版本。
                if t['id'] in self.injected:
                    try:
                        if await self.inspect_debug_owner(force=True) != 'current':
                            self.say('state', state='outdated', msg=self.debug_owner_message())
                            return
                        await cdp_install(s, t, hook_src(), force=False)
                        d = json.loads(await cdp_eval(s, t, STATS_EXPR))
                    except Exception:
                        pass
                if d.get('version') != self.expected_version:
                    outdated += 1
                    old_version = d.get('version')
                    continue
            # 统一处理新窗口、已注入窗口、页面重载和版本升级，状态相同时不重复写入。
            usage_changed = d.get('usageBarEnabled') is not self.usage_bar_enabled
            compact_changed = d.get('compact') != {'enabled': self.compact_settings.enabled,
                                                    'rounds': self.compact_settings.threshold}
            if usage_changed or compact_changed:
                if await self.inspect_debug_owner(force=True) != 'current':
                    self.say('state', state='outdated', msg=self.debug_owner_message())
                    return
                if compact_changed and not await self.apply_compact_target(s, t):
                    compact_synced = False
                if usage_changed and not await self.apply_usage_target(s, t):
                    usage_synced = False
            live += 1
            for line in (d.get('log') or []):
                if ' click #' in line and line not in self.seen_clicks:
                    self.seen_clicks.add(line)
            lines = d.get('log') or lines
        if outdated:
            if self.exe:
                self.set_path(P_FOUND, self.exe)
            self.say('state', state='outdated', msg=f'检测到旧脚本（{outdated} 个窗口），请重新注入',
                     version=old_version or '无版本标记')
            return
        if not live:
            self.say('state', state='off', msg='Codex 開著但沒注入')
            if self.exe:
                self.set_path(P_FOUND, self.exe)
            return
        self.set_path(P_INJECTED, self.exe)
        self.say('state', state='on', msg=f'運作中（{live} 個視窗）',
                 clicks=len(self.seen_clicks), log=lines, version=self.expected_version,
                 usage_synced=usage_synced, compact_synced=compact_synced)

    async def do_inject(self, s, *, existing_only=False):
        await self.refresh_install_path(force=True)
        if not self.exe:
            self.say('state', state='error', msg='找不到当前注册的 Codex 安装')
            return
        try:
            src = hook_src()
            self.expected_version = hook_version(src)
        except Exception as e:
            return self.say('state', state='error', msg=str(e))

        targets = page_targets()
        if targets:
            if await self.inspect_debug_owner(force=True) != 'current':
                self.say('state', state='outdated', msg=self.debug_owner_message())
                return
        elif existing_only:
            self.say('state', state='off', msg='未找到可连接的 Codex 窗口，已保留当前应用状态')
            return
        else:
            pids = live_pids()
            if pids:
                self.say('state', state='busy', msg=f'關閉 Codex（{len(pids)} 個處理程序）…')
                ps('Get-Process -Name ChatGPT -ErrorAction SilentlyContinue | '
                   "Where-Object { $_.Path -like '*OpenAI.Codex*' } | Stop-Process -Force")
                for _ in range(40):
                    if not live_pids():
                        break
                    await asyncio.sleep(0.5)
            self.say('state', state='busy', msg='啟動 Codex…')
            try:
                pid = launch_codex(PORT)
                self.say('log', line=f'已啟動 Codex pid {pid}')
            except Exception as e:
                return self.say('state', state='error', msg=f'啟動失敗: {e}')
            deadline = time.time() + 90
            while time.time() < deadline and not page_targets():
                left = int(deadline - time.time())
                if left % 5 == 0:
                    self.say('state', state='busy',
                             msg=f'啟動 Codex… 等待 debug port（剩 {left}s）')
                await asyncio.sleep(1)
            if not page_targets():
                return self.say('state', state='error',
                                msg=f'等不到 debug port {PORT}')

            if await self.inspect_debug_owner(force=True) != 'current':
                self.say('state', state='outdated', msg=self.debug_owner_message())
                return self.say('log', line='启动后的调试端口版本校验失败，已停止注入')

        self.say('state', state='busy', msg='注入中…')
        ok = 0
        for t in page_targets():
            if await self.inspect_debug_owner(force=True) != 'current':
                self.say('state', state='outdated', msg=self.debug_owner_message())
                return
            try:
                if await cdp_install(s, t, src):
                    ok += 1
                    self.injected.add(t['id'])
            except Exception as e:
                self.say('log', line=f'{str(t.get("url", "?"))[:38]}: {e}')
        self.say('log', line=f'注入 {ok} 個視窗成功' if ok else '注入失敗')
        if not ok:
            self.say('state', state='error', msg='注入失敗')

    async def apply_usage_target(self, session, target):
        try:
            value = await cdp_eval(session, target, usage_expr(self.usage_bar_enabled, self.expected_version))
            return value is self.usage_bar_enabled
        except Exception as e:
            self.say('log', line=f'API 用量统计条设置同步失败：{e}')
            return False

    async def apply_compact_target(self, session, target):
        try:
            expr = compact_expr(self.compact_settings, self.expected_version)
            return await cdp_eval(session, target, expr) is True
        except Exception as e:
            self.say('log', line=f'自动压缩设置同步失败：{e}')
            return False


COLORS = {'off': '#9aa0a6', 'busy': '#e8a33d', 'outdated': '#e8a33d', 'on': '#2ecc71', 'error': '#e74c3c'}
PATH_COLORS = {P_SEARCH: '#e8a33d', P_FOUND: '#5b9bf8',
               P_MISSING: '#e74c3c', P_INJECTED: '#2ecc71'}
FONT = 'Microsoft JhengHei UI'


def build(root, worker):
    import tkinter as tk
    root.title('Codex 自動重試')
    root.configure(bg='#16181d')
    # 高度跟随系统字体和缩放比例，防止新增设置挤掉日志或注入按钮。
    root.minsize(420, 0)
    root.resizable(False, False)

    tk.Label(root, text='Codex 自動重試', bg='#16181d', fg='#e8eaed',
             font=(FONT, 15, 'bold')).pack(pady=(18, 8))

    pathlbl = tk.Label(root, text=f'[CODEX路徑:{P_SEARCH}]', bg='#16181d',
                       fg=PATH_COLORS[P_SEARCH], font=('Consolas', 10, 'bold'))
    pathlbl.pack()

    row = tk.Frame(root, bg='#16181d')
    row.pack(pady=(14, 4))
    dot = tk.Canvas(row, width=14, height=14, bg='#16181d', highlightthickness=0)
    circle = dot.create_oval(2, 2, 12, 12, fill=COLORS['off'], outline='')
    dot.pack(side='left', padx=(0, 7))
    status = tk.Label(row, text='未注入', bg='#16181d', fg='#e8eaed', wraplength=370,
                      font=(FONT, 11, 'bold'))
    status.pack(side='left')

    clicks = tk.Label(root, text='自動點擊 0 次', bg='#16181d', fg='#8a9099', font=(FONT, 10))
    clicks.pack()
    versionlbl = tk.Label(root, text='脚本版本：待检测', bg='#16181d', fg='#8a9099', font=('Consolas', 8))
    versionlbl.pack()

    # 自动压缩由本地配置保存，启动器和原生适配器可以读取同一份设置。
    compact = tk.LabelFrame(root, text='按轮次自动压缩', bg='#16181d', fg='#e8eaed',
                            font=(FONT, 10, 'bold'), bd=1, relief='groove')
    compact.pack(fill='x', padx=14, pady=(8, 6))
    enabled_var = tk.BooleanVar(value=worker.compact_settings.enabled)
    threshold_var = tk.StringVar(value=str(worker.compact_settings.threshold))
    compact_toggle = tk.Checkbutton(
        compact, text='达到阈值或上限时自动压缩，成功后继续未完成的任务',
        variable=enabled_var, bg='#16181d', fg='#e8eaed',
        activebackground='#16181d', activeforeground='#e8eaed',
        selectcolor='#232730', anchor='w', cursor='hand2')
    compact_toggle.pack(fill='x', padx=8, pady=(5, 2))
    compact_row = tk.Frame(compact, bg='#16181d')
    compact_row.pack(fill='x', padx=8, pady=(1, 6))
    tk.Label(compact_row, text='估算模型轮次（1–99）', bg='#16181d', fg='#c5cad1',
             font=(FONT, 9)).pack(side='left')
    threshold = tk.Spinbox(compact_row, from_=1, to=99, width=5, textvariable=threshold_var,
                           justify='center', bg='#0f1114', fg='#e8eaed',
                           insertbackground='#e8eaed', buttonbackground='#3b82f6',
                           relief='flat', font=('Consolas', 10))
    threshold.pack(side='left', padx=(8, 4))
    for value in ('95', '99'):
        tk.Button(compact_row, text=value, width=3, relief='flat', bd=0,
                  bg='#303744', fg='#e8eaed', activebackground='#3b82f6',
                  command=lambda v=value: threshold_var.set(v)).pack(side='left', padx=2)
    compact_save = tk.Button(compact_row, text='保存', width=6, relief='flat', bd=0,
                             bg='#3b82f6', fg='white', activebackground='#2f6fd0')
    compact_save.pack(side='right')
    initial_mode = '已开启' if worker.compact_settings.enabled else '已关闭'
    compact_status = tk.Label(compact,
                              text=f'{initial_mode}，约每 {worker.compact_settings.threshold} 轮自动压缩',
                              bg='#16181d',
                              fg='#8a9099', font=(FONT, 8), anchor='w')
    compact_status.pack(fill='x', padx=8, pady=(0, 5))

    def save_compact_from_ui(toggle_only=False):
        try:
            threshold_value = None if toggle_only else parse_threshold(threshold_var.get())
        except ValueError as e:
            compact_status.configure(text=str(e), fg='#e74c3c')
            return
        compact_toggle.configure(state='disabled')
        compact_save.configure(state='disabled')
        worker.cmd.put(('compact-settings', enabled_var.get(), threshold_value))
        compact_status.configure(text='保存中…', fg='#e8a33d')

    compact_toggle.configure(command=lambda: save_compact_from_ui(toggle_only=True))
    compact_save.configure(command=save_compact_from_ui)

    usage = tk.LabelFrame(root, text='API 用量统计条', bg='#16181d', fg='#e8eaed',
                          font=(FONT, 10, 'bold'), bd=1, relief='groove')
    usage.pack(fill='x', padx=14, pady=(2, 0))
    usage_var = tk.BooleanVar(value=worker.usage_bar_enabled)
    usage_toggle = tk.Checkbutton(usage, text='在回答下方显示用量和预估费用', variable=usage_var,
                                  bg='#16181d', fg='#e8eaed', activebackground='#16181d',
                                  activeforeground='#e8eaed', selectcolor='#232730',
                                  disabledforeground='#8a9099', cursor='hand2', anchor='w')
    usage_toggle.pack(side='left', padx=8, pady=5)
    usage_status = tk.Label(usage, text='待注入' if worker.usage_bar_enabled else '已关闭',
                            font=(FONT, 9), bg='#16181d', fg='#8a9099')
    usage_status.pack(side='right', padx=10)

    def save_usage_from_ui():
        usage_toggle.configure(state='disabled')
        usage_status.configure(text='保存中…', fg='#e8a33d')
        worker.cmd.put(('usage-settings', usage_var.get()))

    usage_toggle.configure(command=save_usage_from_ui)

    btn = tk.Button(root, text='一鍵注入', bg='#3b82f6', fg='white',
                    activebackground='#2f6fd0', activeforeground='white',
                    disabledforeground='#5a5f66',
                    relief='flat', cursor='hand2', bd=0, font=(FONT, 12, 'bold'),
                    state='disabled',                 # 找到路徑之前不准按
                    command=lambda: worker.cmd.put('inject'))
    btn.pack(pady=12, ipadx=28, ipady=8)

    logbox = tk.Text(root, width=1, height=6, bg='#0f1114', fg='#7d848d', relief='flat',
                     font=('Consolas', 8), wrap='word', state='disabled')
    logbox.pack(fill='both', expand=True, padx=14, pady=(0, 12))

    def put(line):
        logbox.configure(state='normal')
        logbox.insert('end', str(line) + '\n')
        logbox.see('end')
        logbox.configure(state='disabled')

    ui = {'path_state': P_SEARCH, 'run_state': 'off', 'usage_saved': True}

    def refresh_button():
        allowed = ui['path_state'] in P_OK and ui['run_state'] != 'busy'
        btn.configure(state='normal' if allowed else 'disabled',
                      bg='#3b82f6' if allowed else '#232730',
                      text='重新注入' if ui['run_state'] in ('on', 'outdated') else '一鍵注入')

    def pump():
        try:
            while True:
                m = worker.out.get_nowait()
                if m['kind'] == 'path':
                    ui['path_state'] = m['state']
                    pathlbl.configure(text=f'[CODEX路徑:{m["state"]}]',
                                      fg=PATH_COLORS.get(m['state'], '#9aa0a6'))
                    refresh_button()
                elif m['kind'] == 'state':
                    ui['run_state'] = m['state']
                    if ui['usage_saved'] and str(usage_toggle.cget('state')) == 'normal':
                        if m['state'] == 'on' and not m.get('usage_synced', True):
                            usage_status.configure(text='待同步', fg='#e8a33d')
                        elif not usage_var.get():
                            usage_status.configure(text='已关闭', fg='#8a9099')
                        elif m['state'] == 'on':
                            usage_status.configure(text='已开启', fg='#2ecc71')
                        else:
                            usage_status.configure(text='待注入', fg='#e8a33d')
                    if m['state'] == 'on' and str(compact_toggle.cget('state')) == 'normal':
                        if not m.get('compact_synced', True):
                            compact_status.configure(text='已保存，等待窗口同步', fg='#e8a33d')
                        elif compact_status.cget('text') == '已保存，等待窗口同步':
                            mode = '已开启' if enabled_var.get() else '已关闭'
                            compact_status.configure(text=f'{mode}，约每 {worker.compact_settings.threshold} 轮自动压缩',
                                                     fg='#2ecc71')
                    col = COLORS.get(m['state'], COLORS['off'])
                    dot.itemconfig(circle, fill=col)
                    status.configure(text=m.get('msg', ''),
                                     fg='#e8eaed' if m['state'] == 'on' else col)
                    refresh_button()
                    if 'clicks' in m:
                        clicks.configure(text=f'自動點擊 {m["clicks"]} 次')
                    if 'version' in m:
                        versionlbl.configure(text=f'脚本版本：{m["version"]}')
                    for line in m.get('log', []):
                        if line not in pump.seen:
                            pump.seen.add(line)
                            put(line)
                elif m['kind'] == 'log':
                    put(m['line'])
                elif m['kind'] == 'usage-settings':
                    usage_var.set(m['enabled'])
                    usage_toggle.configure(state='normal')
                    ui['usage_saved'] = m['saved']
                    if m['saved']:
                        usage_status.configure(text='已保存', fg='#2ecc71')
                    else:
                        usage_status.configure(text='保存失败', fg='#e74c3c')
                elif m['kind'] == 'compact-settings':
                    enabled_var.set(bool(m.get('enabled')))
                    compact_toggle.configure(state='normal')
                    compact_save.configure(state='normal')
                    if not m.get('toggle_only'):
                        threshold_var.set(str(m.get('threshold', DEFAULT_THRESHOLD)))
                    if m.get('applied'):
                        mode = '已开启' if m.get('enabled') else '已关闭'
                        compact_status.configure(text=f'{mode}，约每 {m.get("threshold")} 轮自动压缩',
                                                 fg='#2ecc71')
                    else:
                        compact_status.configure(text=m.get('error', '设置应用失败'), fg='#e74c3c')
        except queue.Empty:
            pass
        ui['poll_timer'] = root.after(POLL_MS, pump)

    def close_after_save():
        # 勾选后立即关闭窗口也要等到本地写入完成，避免后台线程随进程退出。
        if worker.is_alive() and any(str(control.cget('state')) == 'disabled'
                                     for control in (compact_toggle, usage_toggle)):
            root.after(100, close_after_save)
            return
        root.after_cancel(ui['poll_timer'])
        worker.cmd.put('quit')
        root.destroy()

    root.protocol('WM_DELETE_WINDOW', close_after_save)
    pump.seen = set()
    ui['poll_timer'] = root.after(POLL_MS, pump)
    ui.update({'status': status, 'btn': btn, 'clicks': clicks,
               'path': pathlbl, 'version': versionlbl, 'pump': pump, 'put': put,
               'usage_enabled': usage_var, 'usage_toggle': usage_toggle, 'usage_status': usage_status,
               'compact_toggle': compact_toggle, 'compact_enabled': enabled_var, 'compact_threshold': threshold_var,
               'compact_status': compact_status, 'compact_save': compact_save})
    return ui


def selftest():
    import tkinter as tk
    assert os.path.exists(os.path.join(res_dir(), 'codex-retry-hook.js')), '少了 hook js'
    assert len(hook_src()) > 500, 'hook js 太短，可能是空檔'
    assert CompactSettings().threshold == DEFAULT_THRESHOLD
    assert CompactSettings().enabled is True
    assert parse_threshold('1') == 1
    assert parse_threshold('99') == 99
    for invalid in ('0', '100'):
        try:
            parse_threshold(invalid)
        except ValueError:
            pass
        else:
            raise AssertionError(f'非法压缩轮次未被拒绝：{invalid}')
    expected = hook_version(hook_src())
    w = Worker()
    try:
        root = tk.Tk()
        root.withdraw()
    except Exception as e:
        print(f'跳過視窗測試（沒有顯示裝置）: {e}')
        return
    ui = build(root, w)

    def feed(*msgs):
        for m in msgs:
            w.out.put(m)
        root.after_cancel(ui['poll_timer'])
        ui['pump']()
        root.update()

    # 開場：路徑搜尋中，按鈕必須是停用的
    assert ui['path'].cget('text') == f'[CODEX路徑:{P_SEARCH}]', ui['path'].cget('text')
    assert str(ui['btn'].cget('state')) == 'disabled', '搜尋中就不該能按'

    # 未安裝 -> 一律不准注入，即使執行狀態看起來正常
    feed({'kind': 'path', 'state': P_MISSING},
         {'kind': 'state', 'state': 'off', 'msg': '未注入'})
    assert ui['path'].cget('text') == f'[CODEX路徑:{P_MISSING}]'
    assert str(ui['btn'].cget('state')) == 'disabled', '未安裝就不該能按'

    # 已找到 -> 解鎖
    feed({'kind': 'path', 'state': P_FOUND})
    assert str(ui['btn'].cget('state')) == 'normal', '找到路徑就該解鎖'
    assert ui['btn'].cget('text') == '一鍵注入'
    feed({'kind': 'state', 'state': 'outdated', 'msg': '检测到旧脚本，请重新注入', 'version': '无版本标记'})
    assert ui['btn'].cget('text') == '重新注入'
    assert str(ui['btn'].cget('state')) == 'normal'
    assert '无版本标记' in ui['version'].cget('text')

    # 處理中 -> 暫時鎖住
    feed({'kind': 'state', 'state': 'busy', 'msg': '注入中…'})
    assert str(ui['btn'].cget('state')) == 'disabled', '處理中不該能按'

    # 已注入 -> 綠燈、計數、按鈕變重新注入
    feed({'kind': 'path', 'state': P_INJECTED},
         {'kind': 'state', 'state': 'on', 'msg': '運作中（2 個視窗）', 'clicks': 7, 'version': expected})
    assert ui['path'].cget('text') == f'[CODEX路徑:{P_INJECTED}]'
    assert ui['status'].cget('text') == '運作中（2 個視窗）'
    assert '7' in ui['clicks'].cget('text')
    assert ui['btn'].cget('text') == '重新注入'
    assert str(ui['btn'].cget('state')) == 'normal'
    assert expected in ui['version'].cget('text')

    # 单击立即入队，保存失败恢复原值；自检只模拟消息，不改用户设置。
    previous_compact = w.compact_settings
    ui['compact_threshold'].set('编辑中')
    ui['compact_toggle'].invoke()
    assert w.cmd.get_nowait() == ('compact-settings', not previous_compact.enabled, None)
    feed({'kind': 'compact-settings', 'enabled': not previous_compact.enabled,
          'threshold': previous_compact.threshold, 'applied': True, 'toggle_only': True})
    assert ui['compact_threshold'].get() == '编辑中'
    ui['compact_toggle'].invoke()
    assert w.cmd.get_nowait() == ('compact-settings', previous_compact.enabled, None)
    feed({'kind': 'compact-settings', 'enabled': not previous_compact.enabled,
          'threshold': previous_compact.threshold, 'applied': False})
    assert ui['compact_enabled'].get() is not previous_compact.enabled
    assert ui['compact_threshold'].get() == str(previous_compact.threshold)
    previous = w.usage_bar_enabled
    ui['usage_toggle'].invoke()
    assert w.cmd.get_nowait() == ('usage-settings', not previous)
    feed({'kind': 'usage-settings', 'enabled': previous, 'saved': False})
    assert ui['usage_enabled'].get() is previous
    assert ui['usage_status'].cget('text') == '保存失败'
    ui['usage_toggle'].invoke()
    assert w.cmd.get_nowait() == ('usage-settings', not previous)
    feed({'kind': 'usage-settings', 'enabled': not previous, 'saved': True},
         {'kind': 'state', 'state': 'on', 'usage_synced': True})
    assert ui['usage_status'].cget('text') == ('已关闭' if previous else '已开启')

    # 副標題已移除
    kids = [c for c in root.winfo_children() if isinstance(c, tk.Label)]
    texts = [c.cget('text') for c in kids]
    assert not any('不用你等' in t for t in texts), f'副標題還在: {texts}'

    root.destroy()
    print('ok  (路径四态 / 未找到禁止注入 / 忙碌锁定 / 计数 / 两个开关即时保存与失败恢复)')


def main():
    import tkinter as tk
    w = Worker()
    if '--attach-existing' in sys.argv:
        w.cmd.put('attach-existing')
    w.start()
    root = tk.Tk()
    build(root, w)
    root.mainloop()


if __name__ == '__main__':
    selftest() if '--selftest' in sys.argv else main()
