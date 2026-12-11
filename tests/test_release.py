"""Tests for the Research Tree release: the sync server, and (when Node.js and
the MCP packages are installed) the MCP server against it.

    python tests/test_release.py

Everything runs in a temporary folder on a free port; nothing in your home
folder or your plans is touched.
"""
import http.client
import json
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import time
import unittest
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def tiny_png(path):
    """A valid 2x2 PNG."""
    raw = b"".join(b"\x00" + b"\xff\x00\x00" * 2 for _ in range(2))
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    data = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 2, 2, 8, 2, 0, 0, 0)) \
        + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b"")
    path.write_bytes(data)


PLAN = {"format": "research-tree", "version": 3, "title": "T", "questions": [{"id": "q1", "text": "Q?"}],
        "nodes": {}, "comments": [], "snapshots": []}


class Release(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp(prefix="rt-test-"))
        cls.port = free_port()
        cls.proc = subprocess.Popen(
            [sys.executable, str(ROOT / "server" / "server.py"), "--data", str(cls.tmp / "data"),
             "--static", str(ROOT / "app"), "--port", str(cls.port), "--quiet"],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        for _ in range(50):
            try:
                cls.req("GET", "/research-tree/api/plans")
                break
            except OSError:
                time.sleep(0.1)

    @classmethod
    def tearDownClass(cls):
        cls.proc.terminate()
        cls.proc.wait(5)
        cls.proc.stdout.close()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    @classmethod
    def req(cls, method, path, body=None, headers=None, host=None):
        c = http.client.HTTPConnection("127.0.0.1", cls.port, timeout=5)
        h = dict(headers or {})
        if host:
            h["Host"] = host
        c.request(method, path, body=body, headers=h)
        r = c.getresponse()
        out = (r.status, dict(r.getheaders()), r.read())
        c.close()
        return out

    def test_app_is_served(self):
        st, h, _ = self.req("GET", "/")
        self.assertEqual(st, 301)
        self.assertEqual(h["Location"], "/research-tree/")
        st, _, body = self.req("GET", "/research-tree/")
        self.assertEqual(st, 200)
        self.assertIn(b"js/server.js", body)
        st, _, _ = self.req("GET", "/research-tree/js/model.js")
        self.assertEqual(st, 200)
        st, _, _ = self.req("GET", "/research-tree/../server/server.py")
        self.assertEqual(st, 404)

    def test_save_versions_and_conflict(self):
        body = json.dumps(PLAN).encode()
        st, _, _ = self.req("PUT", "/research-tree/api/plans/demo", body, {"If-None-Match": "*"})
        self.assertEqual(st, 200)
        st, _, _ = self.req("PUT", "/research-tree/api/plans/demo", body, {"If-None-Match": "*"})
        self.assertEqual(st, 412, "creating an existing plan is refused")
        st, _, _ = self.req("PUT", "/research-tree/api/plans/demo", body, {"If-Match": '"1"'})
        self.assertEqual(st, 200)
        st, _, _ = self.req("PUT", "/research-tree/api/plans/demo", body, {"If-Match": '"1"'})
        self.assertEqual(st, 412, "a save over an old version is refused")
        st, h, _ = self.req("GET", "/research-tree/api/plans/demo")
        self.assertEqual((st, h["X-RT-Version"]), (200, "2"))
        st, _, v = self.req("GET", "/research-tree/api/plans/demo/versions")
        self.assertEqual([x["version"] for x in json.loads(v)], [1])
        st, _, _ = self.req("PUT", "/research-tree/api/plans/x", b'{"not":"a plan"}', {"If-None-Match": "*"})
        self.assertEqual(st, 400)
        st, _, _ = self.req("PUT", "/research-tree/api/plans/..%2Fescape", body, {"If-None-Match": "*"})
        self.assertIn(st, (400, 405), "a name that leaves the plans folder is refused")
        self.assertFalse(list(self.tmp.rglob("escape*")))

    def test_foreign_host_is_refused(self):
        st, _, _ = self.req("GET", "/research-tree/api/plans", host="evil.example:%d" % self.port)
        self.assertEqual(st, 421)
        for ok in ("localhost:%d" % self.port, "127.0.0.1", "[::1]:%d" % self.port):
            st, _, _ = self.req("GET", "/research-tree/api/plans", host=ok)
            self.assertEqual(st, 200, ok)

    def test_mcp(self):
        node = shutil.which("node")
        mcp = ROOT / "mcp"
        if not node or not (mcp / "node_modules" / "@modelcontextprotocol").exists():
            self.skipTest("Node.js or the MCP packages (npm install in mcp/) are missing")
        tiny_png(self.tmp / "fig.png")
        old = dict(PLAN, nodes={"h1-aaaa": {"id": "h1-aaaa", "parentId": None, "rq": "q1", "seq": 1, "hypothesis": "Old",
                                            "evidence": [{"label": "pasted", "url": "data:image/png;base64,iVBORw0KGgo="}]}})
        self.req("PUT", "/research-tree/api/plans/old", json.dumps(old).encode(), {"If-None-Match": "*"})
        p = subprocess.run([node, str(mcp / "test.mjs"),f"http://127.0.0.1:{self.port}/research-tree/",
                            str(self.tmp)], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=120)
        out = p.stdout.decode("utf-8", "replace")
        self.assertEqual(p.returncode, 0, out)
        st, _, body = self.req("GET", "/research-tree/api/plans/mcp-made")
        saved = json.loads(body)
        self.assertEqual(saved["version"], 5, "the MCP writes the 0.6 format")
        ev = [e for n in saved["nodes"].values() for e in n.get("evidence", [])]
        imgs = [e["image"] for e in ev if e.get("image")]
        self.assertEqual(len(imgs), 1)
        self.assertTrue(saved["assets"][imgs[0]].startswith("data:image/png;base64,"))
        self.assertFalse(any(e["url"].startswith("data:") for e in ev))
        self.assertTrue(list((self.tmp / "export").glob("*-hypotheses.csv")))


if __name__ == "__main__":
    unittest.main(verbosity=2)
