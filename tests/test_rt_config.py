"""rt.py reads research-tree.ini as people actually write it: with a BOM
(Notepad, Windows PowerShell) and with comments after a value.

    python tests/test_rt_config.py
"""
import importlib.util
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("rt", ROOT / "rt.py")
rt = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rt)


class Config(unittest.TestCase):
    def read(self, text, encoding="utf-8"):
        with tempfile.TemporaryDirectory() as d:
            ini = Path(d) / "research-tree.ini"
            ini.write_text(text, encoding=encoding)
            old, rt.INI = rt.INI, ini
            try:
                return rt.settings()
            finally:
                rt.INI = old

    def test_defaults_without_file(self):
        old, rt.INI = rt.INI, Path(tempfile.gettempdir()) / "no-such-research-tree.ini"
        try:
            cfg = rt.settings()
        finally:
            rt.INI = old
        self.assertEqual(cfg["port"], 8797)
        self.assertEqual(cfg["vps"], "")
        self.assertEqual(cfg["data"], Path.home() / "ResearchTree")

    def test_bom_and_inline_comments(self):
        cfg = self.read("; settings\n[research-tree]\ndata = C:\\plans   ; where\nport = 8798 ; other\nvps = me@host # mine\n",
                        encoding="utf-8-sig")
        self.assertEqual(cfg["data"], (ROOT / "C:\\plans").resolve())
        self.assertEqual(cfg["port"], 8798)
        self.assertEqual(cfg["vps"], "me@host")

    def test_example_file_reads(self):
        cfg = self.read((ROOT / "research-tree.example.ini").read_text(encoding="utf-8"))
        self.assertEqual((cfg["port"], cfg["vps"], cfg["vps_port"]), (8797, "", 8797))

    def test_relative_folder_with_percent(self):
        cfg = self.read("[research-tree]\ndata = 100% local plans\n")
        self.assertEqual(cfg["data"], ROOT / "100% local plans")

    def test_changed_settings_never_open_an_occupied_instance(self):
        with patch.object(rt, "answers", return_value=True), patch.object(rt.webbrowser, "open") as browser:
            with self.assertRaises(SystemExit):
                rt.start({"port": 8797, "vps": "other-server"})
            browser.assert_not_called()


if __name__ == "__main__":
    unittest.main(verbosity=2)
