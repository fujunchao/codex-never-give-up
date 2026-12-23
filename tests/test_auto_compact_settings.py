import json
import tempfile
import unittest
from pathlib import Path

from auto_compact_settings import (CompactSettings, DEFAULT_THRESHOLD, load_settings,
                                   load_usage_bar_enabled, parse_threshold, save_settings,
                                   save_usage_bar_enabled)


class AutoCompactSettingsTests(unittest.TestCase):
    def test_default_and_valid_boundaries(self):
        self.assertEqual(CompactSettings(), CompactSettings(False, DEFAULT_THRESHOLD))
        self.assertEqual(parse_threshold('1'), 1)
        self.assertEqual(parse_threshold('99'), 99)

    def test_invalid_thresholds_are_rejected(self):
        for value in ('', '0', '100', '-1', '1.5', 'abc'):
            with self.assertRaises(ValueError, msg=value):
                parse_threshold(value)

    def test_json_persistence(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'settings.json'
            self.assertEqual(load_settings(path), CompactSettings())
            expected = CompactSettings(True, 99)
            save_settings(path, expected)
            self.assertEqual(load_settings(path), expected)


class UsageBarSettingsTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / 'settings.json'

    def test_default_does_not_opt_in_or_write_key_for_legacy_settings(self):
        self.assertIs(load_usage_bar_enabled(self.path), False)
        self.assertFalse(self.path.exists())
        save_settings(self.path, CompactSettings(True, 82))
        self.assertIs(load_usage_bar_enabled(self.path), False)
        self.assertNotIn('api_usage_bar_enabled', json.loads(self.path.read_text(encoding='utf-8')))

    def test_each_save_preserves_other_settings_and_explicit_off(self):
        self.path.write_text('{"future_option": {"value": 7}}', encoding='utf-8')
        save_usage_bar_enabled(self.path, True)
        expected = CompactSettings(True, 84)
        save_settings(self.path, expected)
        self.assertTrue(load_usage_bar_enabled(self.path))
        save_usage_bar_enabled(self.path, False)
        self.assertEqual(load_settings(self.path), expected)
        doc = json.loads(self.path.read_text(encoding='utf-8'))
        self.assertIs(doc['api_usage_bar_enabled'], False)
        self.assertEqual(doc['future_option'], {'value': 7})

    def test_switch_is_strictly_boolean_and_does_not_affect_compaction(self):
        for invalid in [1, 0, 'true', None, {}]:
            with self.subTest(invalid=invalid):
                doc = {'auto_compact_enabled': True, 'api_usage_bar_enabled': invalid}
                self.path.write_text(json.dumps(doc), encoding='utf-8')
                with self.assertRaises(ValueError):
                    load_usage_bar_enabled(self.path)
                with self.assertRaises(ValueError):
                    save_usage_bar_enabled(self.path, invalid)
                self.assertTrue(load_settings(self.path).enabled)

    def test_corrupt_file_is_preserved(self):
        for corrupt in ('[]', '{"api_usage_bar_enabled":'):
            self.path.write_text(corrupt, encoding='utf-8')
            with self.assertRaises(ValueError):
                save_usage_bar_enabled(self.path, True)
            with self.assertRaises(ValueError):
                save_settings(self.path, CompactSettings())
            self.assertEqual(self.path.read_text(encoding='utf-8'), corrupt)


if __name__ == '__main__':
    unittest.main()
