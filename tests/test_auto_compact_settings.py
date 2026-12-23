import tempfile
import unittest
from pathlib import Path

from auto_compact_settings import (CompactSettings, DEFAULT_THRESHOLD, load_settings,
                                   parse_threshold, save_settings)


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


if __name__ == '__main__':
    unittest.main()
