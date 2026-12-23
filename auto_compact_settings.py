"""自动压缩与 API 用量统计条共用的本地设置。"""
import json
import os
import re
from dataclasses import dataclass
from pathlib import Path
from tempfile import NamedTemporaryFile

MIN_THRESHOLD = 1
MAX_THRESHOLD = 99
DEFAULT_THRESHOLD = 95
DEFAULT_USAGE_BAR_ENABLED = True


@dataclass(frozen=True)
class CompactSettings:
    enabled: bool = True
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


def _read_document(path):
    try:
        with Path(path).open(encoding='utf-8-sig') as file:
            data = json.load(file)
    except FileNotFoundError:
        return {}
    if not isinstance(data, dict):
        raise ValueError('设置文件必须是 JSON 对象')
    return data


def load_settings(path):
    data = _read_document(path)
    return CompactSettings(data.get('auto_compact_enabled', CompactSettings.enabled),
                           data.get('auto_compact_threshold', DEFAULT_THRESHOLD))


def save_settings(path, settings):
    if not isinstance(settings, CompactSettings):
        raise TypeError('settings 必须是 CompactSettings')
    _update_document(path, auto_compact_enabled=settings.enabled,
                     auto_compact_threshold=settings.threshold)


def load_usage_bar_enabled(path):
    enabled = _read_document(path).get('api_usage_bar_enabled', DEFAULT_USAGE_BAR_ENABLED)
    if type(enabled) is not bool:
        raise ValueError('API 用量统计条开关必须是布尔值')
    return enabled


def save_usage_bar_enabled(path, enabled):
    if type(enabled) is not bool:
        raise ValueError('API 用量统计条开关必须是布尔值')
    _update_document(path, api_usage_bar_enabled=enabled)


def ensure_settings(path):
    """注入成功后补齐缺失字段，使独立插件也能识别默认开启的统计条。"""
    data = _read_document(path)
    defaults = {'auto_compact_enabled': CompactSettings.enabled,
                'auto_compact_threshold': DEFAULT_THRESHOLD,
                'api_usage_bar_enabled': DEFAULT_USAGE_BAR_ENABLED}
    missing = {key: value for key, value in defaults.items() if key not in data}
    if missing:
        _write_document(path, {**data, **missing})


def _update_document(path, **changes):
    # 仅合并本次保存的字段，保留其他功能的设置，也不主动写入未配置的开关。
    data = _read_document(path)
    data.update(changes)
    _write_document(path, data)


def _write_document(path, data):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temp_path = None
    try:
        with NamedTemporaryFile(mode='w', encoding='utf-8', dir=path.parent, delete=False) as file:
            temp_path = Path(file.name)
            json.dump(data, file, indent=2, ensure_ascii=False)
            file.write('\n')
        os.replace(temp_path, path)
    finally:
        if temp_path:
            temp_path.unlink(missing_ok=True)


def selftest():
    import tempfile
    assert CompactSettings() == CompactSettings(True, DEFAULT_THRESHOLD)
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
        assert load_usage_bar_enabled(path) is True
        expected = CompactSettings(False, 99)
        save_settings(path, expected)
        save_usage_bar_enabled(path, False)
        ensure_settings(path)
        assert load_settings(path) == expected
        assert load_usage_bar_enabled(path) is False
    print('ok  (两个开关默认开启 / 1–99 边界 / 非法值 / 记住关闭状态和阈值)')


if __name__ == '__main__':
    selftest()
