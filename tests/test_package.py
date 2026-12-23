"""验证主脚本组合和发布包中两份脚本资源的完整性。"""
import hashlib
import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from codex_hook import load_hook_source


ROOT = Path(__file__).resolve().parent.parent
MAIN = 'codex-retry-hook.js'
USAGE = 'codex-usage-bar.js'
MARKER = '/* USAGE_BAR_MODULE */'


class HookSourceTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.source = Path(folder.name) / MAIN
        self.usage = Path(folder.name) / USAGE
        self.source.write_text(f'const HOOK_VERSION = "test";\n{MARKER}\n', encoding='utf-8')
        self.usage.write_text('const label = "用量";\n', encoding='utf-8')

    def test_loads_sibling_module_at_single_marker(self):
        self.assertEqual(load_hook_source(str(self.source)),
                         'const HOOK_VERSION = "test";\nconst label = "用量";\n\n')
        for source in ('', MARKER * 2):
            with self.subTest(source=source), self.assertRaisesRegex(ValueError, 'USAGE_BAR_MODULE'):
                self.source.write_text(source, encoding='utf-8')
                load_hook_source(self.source)

    def test_missing_or_empty_usage_module_stops_assembly(self):
        self.usage.unlink()
        with self.assertRaises(FileNotFoundError):
            load_hook_source(self.source)
        self.usage.write_text('  \n', encoding='utf-8')
        with self.assertRaisesRegex(ValueError, USAGE):
            load_hook_source(self.source)

    @unittest.skipUnless(importlib.util.find_spec('PyInstaller'), '未安装打包工具 PyInstaller')
    def test_verify_both_resources_and_reject_stale_or_misplaced_modules(self):
        spec = importlib.util.spec_from_file_location('verify_package', ROOT / 'tools' / 'verify-package.py')
        verifier = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(verifier)
        executable = self.source.with_suffix('.exe')
        executable.write_bytes(b'fake exe')
        main = self.source.read_bytes()
        usage = self.usage.read_text(encoding='utf-8').encode('utf-8')
        with patch.object(verifier, 'CArchiveReader') as reader:
            archive = reader.return_value
            archive.toc = {MAIN: main, USAGE: usage.replace(b'\n', b'\r\n')}
            archive.extract.side_effect = lambda name: archive.toc[name]
            result = verifier.verify_package(executable, self.source)
            self.assertTrue(result['sourceMatches'])
            self.assertEqual(result['usageBarSha256'], hashlib.sha256(usage).hexdigest())
            for resources in ({}, {USAGE: b'old'}, {f'sub/{USAGE}': usage},
                              {USAGE: usage, f'sub/{USAGE}': usage}):
                archive.toc = {MAIN: main, **resources}
                with self.subTest(names=list(archive.toc)), self.assertRaisesRegex(ValueError, USAGE):
                    verifier.verify_package(executable, self.source)
