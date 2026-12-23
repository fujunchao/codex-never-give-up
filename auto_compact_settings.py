"""按轮次自动压缩的本地设置。"""
import json
import os
import re
from dataclasses import dataclass
from pathlib import Path
from tempfile import NamedTemporaryFile

MIN_THRESHOLD = 1
MAX_THRESHOLD = 99
DEFAULT_THRESHOLD = 95


@dataclass(frozen=True)
class CompactSettings:
    enabled: bool = False
    threshold: int = DEFAULT_THRESHOLD

    def __post_init__(self):
        if type(self.enabled) is not bool:
            raise ValueError('自动压缩开关必须是布尔值')
        if type(self.threshold) is not int or not MIN_THRESHOLD <= self.threshold <= MAX_THRESHOLD:
            raise ValueError(f'压缩阈值必须是 {MIN_THRESHOLD}–{MAX_THRESHOLD} 的整数')


def settings_path():
    base = Path(os.environ.get('LOCALAPPDATA') or Path.home())
    return base / 'codex-never-give-up' / 'settings.json'


def parse_threshold(text):
    value = str(text).strip()
    if re.fullmatch(r'[0-9]{1,2}', value) and MIN_THRESHOLD <= int(value) <= MAX_THRESHOLD:
        return int(value)
    raise ValueError(f'请输入 {MIN_THRESHOLD}–{MAX_THRESHOLD} 的整数')


def load_settings(path):
    try:
        with Path(path).open(encoding='utf-8') as file:
            data = json.load(file)
    except FileNotFoundError:
        return CompactSettings()
    if not isinstance(data, dict):
        raise ValueError('自动压缩设置格式无效')
    return CompactSettings(data.get('auto_compact_enabled', False),
                           data.get('auto_compact_threshold', DEFAULT_THRESHOLD))


def save_settings(path, settings):
    if not isinstance(settings, CompactSettings):
        raise TypeError('settings 必须是 CompactSettings')
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temp_path = None
    try:
        with NamedTemporaryFile(mode='w', encoding='utf-8', dir=path.parent, delete=False) as file:
            temp_path = Path(file.name)
            json.dump({'auto_compact_enabled': settings.enabled,
                       'auto_compact_threshold': settings.threshold}, file, indent=2)
            file.write('\n')
        os.replace(temp_path, path)
    finally:
        if temp_path:
            temp_path.unlink(missing_ok=True)


def selftest():
    import tempfile
    assert CompactSettings() == CompactSettings(False, DEFAULT_THRESHOLD)
    assert parse_threshold('1') == 1
    assert parse_threshold('99') == 99
    for invalid in ('', '0', '100', '-1', '1.5', 'abc'):
        try:
            parse_threshold(invalid)
        except ValueError:
            pass
        else:
            raise AssertionError(f'无效阈值未被拒绝：{invalid!r}')
    for invalid in (0, 100, True, '95'):
        try:
            CompactSettings(False, invalid)
        except ValueError:
            pass
        else:
            raise AssertionError(f'无效设置未被拒绝：{invalid!r}')
    with tempfile.TemporaryDirectory() as directory:
        path = Path(directory) / 'settings.json'
        assert load_settings(path) == CompactSettings()
        expected = CompactSettings(True, 99)
        save_settings(path, expected)
        assert load_settings(path) == expected
    print('ok  (自动压缩设置默认值 / 1–99 边界 / 非法值 / 持久化)')


if __name__ == '__main__':
    selftest()
