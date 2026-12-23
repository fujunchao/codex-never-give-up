#!/usr/bin/env python
"""核对 PyInstaller EXE 内的主脚本和用量条模块，并输出发布文件的 SHA-256。"""
import argparse
import hashlib
import json
import pathlib
import sys

from PyInstaller.archive.readers import CArchiveReader

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from codex_hook import USAGE_MODULE_NAME, hook_version, load_hook_source


def normalize_source(data):
    # Git 的 Windows checkout 可能转换行尾；只忽略 CRLF/LF 差异。
    return data.decode('utf-8').replace('\r\n', '\n')


def embedded_source(archive, filename):
    # GUI 只从解包目录根部加载资源，放进子目录或重复打包都会造成歧义。
    names = [name for name in archive.toc
             if pathlib.PurePosixPath(name.replace('\\', '/')).name == filename]
    if names != [filename]:
        raise ValueError(f'EXE 根目录中必须有且只有一份 {filename}，实际位置为 {names}')
    return normalize_source(archive.extract(filename))


def verify_package(executable, source):
    archive = CArchiveReader(str(executable))
    expected_version = hook_version(load_hook_source(source))
    expected = normalize_source(source.read_bytes())
    embedded = embedded_source(archive, 'codex-retry-hook.js')
    actual_version = hook_version(embedded)
    if actual_version != expected_version:
        raise ValueError(f'EXE 脚本版本不一致：预期 {expected_version}，实际 {actual_version}')
    if embedded != expected:
        raise ValueError('EXE 脚本版本相同，但完整源码与仓库不一致，需要重新打包')
    usage = embedded_source(archive, USAGE_MODULE_NAME)
    if usage != normalize_source(source.with_name(USAGE_MODULE_NAME).read_bytes()):
        raise ValueError(f'EXE 内嵌的 {USAGE_MODULE_NAME} 与仓库不一致，需要重新打包')
    checksum = hashlib.sha256()
    with executable.open('rb') as file:
        for block in iter(lambda: file.read(1024 * 1024), b''):
            checksum.update(block)
    return {
        'executable': str(executable.resolve()),
        'bytes': executable.stat().st_size,
        'sha256': checksum.hexdigest(),
        'hookVersion': actual_version,
        'hookSha256': hashlib.sha256(embedded.encode('utf-8')).hexdigest(),
        'usageBarSha256': hashlib.sha256(usage.encode('utf-8')).hexdigest(),
        'sourceMatches': True,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('executable', type=pathlib.Path)
    parser.add_argument('--source', type=pathlib.Path, default=ROOT / 'codex-retry-hook.js')
    parser.add_argument('--sha256-file', type=pathlib.Path, help='另存可随 EXE 发布的校验文件')
    args = parser.parse_args()
    try:
        result = verify_package(args.executable, args.source)
        if args.sha256_file:
            args.sha256_file.write_text(
                f"{result['sha256']}  {args.executable.name}\n", encoding='utf-8')
    except Exception as error:
        print(f'打包校验失败：{error}', file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == '__main__':
    sys.exit(main())
