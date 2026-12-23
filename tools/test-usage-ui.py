#!/usr/bin/env python
"""可选的无头浏览器回归测试。仅运行本地脚本和模拟消息，不连接 Codex 或模型。"""
import argparse
from pathlib import Path
import sys

from playwright.sync_api import Error, expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from codex_hook import load_hook_source


URL = 'https://usage-fixture.invalid/'
BAR = '[data-cngu-usage]'
HTML = """<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<style>
  html {color-scheme:light dark}
  body {margin:20px;color:#302634;background:#fff9fb;font:14px 'Microsoft YaHei UI',sans-serif}
  @media(prefers-color-scheme:dark) {body {background:#19181e;color:#f5edf0}}
  button {cursor:pointer;border:0;background:none;color:inherit;padding:5px}
  .turn-action-controls>span:first-of-type {font-size:12px}
</style>
<main>
  <p>这是一条已经完成的回答。</p>
  <div data-response-update-host="local" data-response-update-thread="alpha"
       data-response-update-turn="t1" data-completed-response-item="item1" data-final-response="true">
    <div class="turn-action-controls" style="display:flex;flex-wrap:wrap;align-items:center;gap:2px">
      <div><button aria-label="复制">复制</button><button aria-label="更多操作">···</button></div>
      <span>15秒</span>
    </div>
  </div>
</main>
<script>
  const initial = document.querySelector('[data-final-response]').cloneNode(true);
  window.redraw = thread => {
    const node = initial.cloneNode(true);
    node.dataset.responseUpdateThread = thread;
    document.querySelector('[data-final-response]').replaceWith(node);
  };
  window.notify = (method, params) => window.dispatchEvent(new MessageEvent('message', {
    data: {type: 'mcp-notification', hostId: 'local', method, params}
  }));
  window.startTurn = (threadId, inputTokens, cachedInputTokens) => {
    notify('turn/started', {threadId, turn: {id: 't1', model: 'gpt-6.3-astra', effort: 'ultra', startedAt: 1000}});
    const last = {inputTokens, outputTokens: 122, cachedInputTokens, cacheWriteInputTokens: 0};
    notify('thread/tokenUsage/updated', {threadId, turnId: 't1', tokenUsage: {last, total: {...last}}});
  };
  window.finishTurn = threadId => notify('turn/completed', {
    threadId, turn: {id: 't1', status: 'completed', durationMs: 15000}
  });
</script></html>"""


def launch(playwright):
    for channel in ('msedge', None, 'chrome'):
        try:
            return playwright.chromium.launch(channel=channel, headless=True)
        except Error:
            if channel == 'chrome':
                raise


def check_layout(page, name, screenshots, *, wide):
    bar = page.locator(BAR)
    expect(bar).to_have_count(1)
    expect(bar).to_be_visible()
    expect(page.locator('.turn-action-controls').locator(BAR)).to_have_count(1)
    copy = page.get_by_role('button', name='复制')
    more = page.get_by_role('button', name='更多操作')
    copy.click(trial=True)
    more.click(trial=True)
    rect = bar.locator('.cngu-pill').bounding_box()
    buttons = more.bounding_box()
    assert rect['x'] >= 0 and rect['x'] + rect['width'] <= page.viewport_size['width'] + 1, (name, rect)
    assert page.evaluate('document.documentElement.scrollWidth <= innerWidth'), f'{name} 出现横向滚动'
    same_row = abs(rect['y'] + rect['height'] / 2 - buttons['y'] - buttons['height'] / 2) < 4
    if wide:
        assert same_row and rect['x'] >= buttons['x'] + buttons['width'], (name, rect, buttons)
    else:
        rows = bar.locator('[data-field]').evaluate_all(
            'fields => fields.map(el => Math.round(el.getBoundingClientRect().top))')
        # 爱心标记会让同排字段的上沿相差一个像素。
        assert len(rows) == 7 and min(rows[4:]) - max(rows[:4]) > 10, rows
        assert all(max(group) - min(group) <= 1 for group in (rows[:4], rows[4:])), rows
        assert bar.locator('[data-field=tokens]').evaluate(
            "el => getComputedStyle(el, '::before').content") == 'none'
    if screenshots:
        page.screenshot(path=screenshots / f'usage-{name}.png', full_page=True)
    print(f'ok  {name}  {round(rect["width"])} × {round(rect["height"])}')


def exercise(page, script, screenshots):
    page.goto(URL)
    page.add_script_tag(content=script)
    bar = page.locator(BAR)
    expect(bar).to_have_count(0)
    assert page.evaluate('window.__codexRetryHook.usageBarStatus().enabled') is True
    page.evaluate("startTurn('alpha', 54607, 40000)")
    expect(bar).to_have_count(0)
    page.evaluate("finishTurn('alpha')")
    check_layout(page, 'light', screenshots, wide=True)
    alpha = bar.text_content()
    assert '6.3' in alpha and '$' in alpha, alpha
    page.emulate_media(color_scheme='dark')
    check_layout(page, 'dark', screenshots, wide=True)
    page.set_viewport_size({'width': 360, 'height': 450})
    check_layout(page, 'narrow', screenshots, wide=False)
    page.set_viewport_size({'width': 510, 'height': 240})
    check_layout(page, 'medium', None, wide=False)
    page.set_viewport_size({'width': 1220, 'height': 240})
    page.emulate_media(color_scheme='light')

    # 模拟滚动复用节点、重复完成通知以及另一个会话中恰好相同的轮次编号。
    for _ in range(3):
        page.evaluate("redraw('alpha')")
        expect(bar).to_have_text(alpha)
    page.evaluate("finishTurn('alpha')")
    expect(bar).to_have_count(1)
    expect(bar).to_have_text(alpha)
    page.evaluate("redraw('beta')")
    expect(bar).to_have_count(0)
    page.evaluate("startTurn('beta', 1000, 0); finishTurn('beta')")
    expect(bar).to_have_count(1)
    expect(bar).not_to_have_text(alpha)
    page.evaluate("redraw('alpha')")
    expect(bar).to_have_text(alpha)
    page.evaluate('window.__codexRetryHook.setUsageBar(false)')
    expect(bar).to_have_count(0)
    page.evaluate("redraw('alpha')")
    expect(bar).to_have_count(0)
    page.evaluate('window.__codexRetryHook.setUsageBar(true)')
    expect(bar).to_have_text(alpha)
    page.evaluate('window.__codexRetryHook.stop()')
    expect(bar).to_have_count(0)
    page.reload()
    page.add_script_tag(content=script)
    assert page.evaluate('window.__codexRetryHook.usageBarStatus().enabled') is True
    page.evaluate('window.__codexRetryHook.setUsageBar(false); window.__codexRetryHook.setAutoCompact(false, 73)')
    page.reload()
    page.add_script_tag(content=script)
    assert page.evaluate('window.__codexRetryHook.usageBarStatus().enabled') is False
    compact = page.evaluate('window.__codexRetryHook.autoCompactStatus()')
    assert compact['enabled'] is False and compact['rounds'] == 73
    print('ok  重绘、去重、跨会话隔离、开关与停止清理')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--screenshots', type=Path, help='可选的亮色、暗色和窄屏截图目录')
    args = parser.parse_args()
    if args.screenshots:
        args.screenshots.mkdir(parents=True, exist_ok=True)
    script = load_hook_source(ROOT / 'codex-retry-hook.js')
    with sync_playwright() as playwright:
        browser = launch(playwright)
        try:
            context = browser.new_context(viewport={'width': 1220, 'height': 240}, color_scheme='light')
            context.route('**/*', lambda route: route.fulfill(content_type='text/html', body=HTML)
                          if route.request.url == URL else route.abort())
            page = context.new_page()
            errors = []
            page.on('pageerror', lambda error: errors.append(str(error)))
            exercise(page, script, args.screenshots)
            assert not errors, errors
        finally:
            browser.close()


if __name__ == '__main__':
    main()
