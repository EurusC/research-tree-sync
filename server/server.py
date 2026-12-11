"""Research Tree sync server: stores plans so every browser and the MCP server
see the same, latest version.

HTTP API under <prefix>/api (prefix default /research-tree):

    GET  /api/plans                  list: [{name, title, version, updatedAt, size}]
    GET  /api/plans/<name>           the plan file; headers ETag and X-RT-Version
    GET  /api/plans/<name>/meta      {name, title, version, updatedAt, size}
    PUT  /api/plans/<name>           save; needs If-Match: "<version>" (the version
                                     the edit started from) or If-None-Match: *
                                     (create). 412 with the current meta when the
                                     plan changed in between. Returns the new meta.
    GET  /api/plans/<name>/versions  earlier versions kept on the server

Every save increments the version and keeps the replaced file under
history/<name>/<version>.research.json (the newest HISTORY_KEEP per plan).

There is no login. The server is meant to listen on 127.0.0.1 only: on your
own computer, or on a VPS reached through an SSH tunnel (rt.py does both).
Requests must name this computer in their Host header (localhost, 127.0.0.1
or [::1]), so a web page cannot reach the plans by DNS rebinding. Put a
reverse proxy with authentication in front before listening anywhere else.

Only the Python standard library is used (Python 3.7 or later). --static
serves the app files under <prefix>/ as well.
"""
import argparse
import json
import webbrowser
import mimetypes
import os
import re
import shutil
import threading
import time
import unicodedata
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

MAX_BODY = 50 * 1024 * 1024
HISTORY_KEEP = 200
PLAN_EXT = ".research.json"
NAME_EXTRA = set("-_ .()")

LOCK = threading.RLock()   # one writer at a time; readers see a version and its text together


def valid_name(name):
    """Plan names: letters (any script), digits, and - _ . ( ) space; 1–80 chars."""
    name = unicodedata.normalize("NFC", name)
    if not 1 <= len(name) <= 80 or name != name.strip() or name.startswith(".") or name.endswith("."):
        return None
    if any(not (c.isalnum() or c in NAME_EXTRA) for c in name):
        return None
    return name


class Store:
    def __init__(self, root):
        self.root = Path(root)
        self.plans = self.root / "plans"
        self.history = self.root / "history"
        self.plans.mkdir(parents=True, exist_ok=True)
        self.history.mkdir(parents=True, exist_ok=True)

    def path(self, name):
        return self.plans / (name + PLAN_EXT)

    def meta_path(self, name):
        return self.plans / (name + ".meta.json")

    def meta(self, name):
        p = self.path(name)
        if not p.exists():
            return None
        try:
            m = json.loads(self.meta_path(name).read_text("utf-8"))
        except (OSError, ValueError):
            m = {"version": 1, "updatedAt": None}
        title = ""
        try:
            title = json.loads(p.read_text("utf-8")).get("title", "")
        except (OSError, ValueError):
            pass
        return {"name": name, "title": title, "version": int(m.get("version", 1)),
                "updatedAt": m.get("updatedAt"), "size": p.stat().st_size}

    def list(self):
        with LOCK:
            return self._list()

    def _list(self):
        out = []
        for p in sorted(self.plans.glob("*" + PLAN_EXT)):
            m = self.meta(p.name[: -len(PLAN_EXT)])
            if m:
                out.append(m)
        out.sort(key=lambda m: m["updatedAt"] or "", reverse=True)
        return out

    def read_with_meta(self, name):
        """(meta, body) of the same version, or (None, None)."""
        with LOCK:
            meta = self.meta(name)
            return (meta, self.path(name).read_bytes()) if meta else (None, None)

    def write(self, name, body, if_match, create_only):
        """Returns (status, meta). status: 'ok', 'conflict', 'exists'."""
        with LOCK:
            cur = self.meta(name)
            if create_only and cur:
                return "exists", cur
            if not create_only and (cur is None or cur["version"] != if_match):
                return "conflict", cur
            version = (cur["version"] + 1) if cur else 1
            if cur:
                # keep a copy of the version being replaced; the plan file itself never goes away
                hist = self.history / name
                hist.mkdir(exist_ok=True)
                shutil.copyfile(self.path(name), hist / f"{cur['version']:06d}{PLAN_EXT}")
                old = sorted(hist.glob("*" + PLAN_EXT))
                for f in old[:-HISTORY_KEEP]:
                    f.unlink()
            tmp = self.path(name).with_suffix(".saving")
            tmp.write_bytes(body)
            os.replace(tmp, self.path(name))
            now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            mtmp = self.meta_path(name).with_suffix(".saving")
            mtmp.write_text(json.dumps({"version": version, "updatedAt": now}), "utf-8")
            os.replace(mtmp, self.meta_path(name))
            return "ok", self.meta(name)

    def versions(self, name):
        hist = self.history / name
        out = []
        for f in sorted(hist.glob("*" + PLAN_EXT), reverse=True) if hist.exists() else []:
            out.append({"version": int(f.name[:6]), "savedOver": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(f.stat().st_mtime)), "size": f.stat().st_size})
        return out


def check_plan(body):
    """The body must be a Research Tree plan (JSON object with format research-tree)."""
    try:
        data = json.loads(body.decode("utf-8-sig"))
    except (UnicodeDecodeError, ValueError):
        return "the body is not valid JSON"
    if not isinstance(data, dict) or data.get("format") != "research-tree":
        return "the body is not a Research Tree plan"
    return None


LOCAL_HOSTS = {"localhost", "127.0.0.1", "[::1]", "::1"}


def host_allowed(header, extra):
    """The Host header names this computer, or a host given with --allow-host."""
    host = (header or "").strip().lower()
    if host.startswith("["):
        host = host[: host.find("]") + 1]
    else:
        host = host.rsplit(":", 1)[0] if host.count(":") == 1 else host
    return host in LOCAL_HOSTS or host in extra


def make_handler(store, prefix, static_dir, allowed_hosts=(), quiet=False):
    api = prefix.rstrip("/") + "/api/"
    plan_re = re.compile(r"^plans/([^/]+)(/meta|/versions)?$")
    extra = {h.lower() for h in allowed_hosts}

    class Handler(BaseHTTPRequestHandler):
        server_version = "ResearchTreeSync/1"

        def log_message(self, fmt, *args):  # one line per request, no bodies
            if not quiet:
                print("%s %s" % (self.address_string(), fmt % args), flush=True)

        def parse_request(self):
            if not super().parse_request():
                return False
            if not host_allowed(self.headers.get("Host"), extra):
                self.send_error(421, "Unknown host")
                return False
            return True

        def send_json(self, status, obj, headers=None):
            body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            for k, v in (headers or {}).items():
                self.send_header(k, v)
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)

        def error(self, status, message):
            self.send_json(status, {"error": message})

        def route(self):
            path = unquote(urlsplit(self.path).path)
            if not path.startswith(api):
                return None, None, path
            rest = path[len(api):]
            if rest in ("plans", "plans/"):
                return "list", None, None
            m = plan_re.match(rest)
            if not m:
                return "bad", None, None
            name = valid_name(m.group(1))
            if not name:
                return "badname", None, None
            return {None: "plan", "/meta": "meta", "/versions": "versions"}[m.group(2)], name, None

        def do_GET(self):
            kind, name, other = self.route()
            if kind is None:
                return self.serve_static(other)
            if kind == "list":
                return self.send_json(200, store.list())
            if kind in ("bad", "badname"):
                return self.error(404 if kind == "bad" else 400, "unknown path" if kind == "bad" else "bad plan name")
            if kind == "plan":
                meta, body = store.read_with_meta(name)
            else:
                with LOCK:
                    meta, body = store.meta(name), None
            if not meta:
                return self.error(404, "no such plan")
            if kind == "meta":
                return self.send_json(200, meta)
            if kind == "versions":
                return self.send_json(200, store.versions(name))
            etag = '"%d"' % meta["version"]
            if self.headers.get("If-None-Match") == etag:
                self.send_response(304)
                self.send_header("ETag", etag)
                self.end_headers()
                return
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("ETag", etag)
            self.send_header("X-RT-Version", str(meta["version"]))
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_PUT(self):
            kind, name, _ = self.route()
            if kind != "plan":
                return self.error(400 if kind == "badname" else 405, "bad plan name" if kind == "badname" else "PUT only on a plan")
            try:
                length = int(self.headers.get("Content-Length", ""))
            except ValueError:
                return self.error(411, "Content-Length needed")
            if length > MAX_BODY:
                return self.error(413, "plan larger than 50 MB")
            body = self.rfile.read(length)
            problem = check_plan(body)
            if problem:
                return self.error(400, problem)
            create = self.headers.get("If-None-Match") == "*"
            m = re.fullmatch(r'"?(\d+)"?', (self.headers.get("If-Match") or "").strip())
            if not create and not m:
                return self.error(428, 'If-Match: "<version>" or If-None-Match: * needed')
            try:
                status, meta = store.write(name, body, int(m.group(1)) if m else None, create)
            except OSError as e:
                return self.error(500, "could not save: %s" % e)
            if status == "exists":
                return self.send_json(412, {"error": "a plan with this name exists", "current": meta})
            if status == "conflict":
                return self.send_json(412 if meta else 404, {"error": "the plan changed on the server" if meta else "no such plan", "current": meta})
            self.send_json(200, meta, {"ETag": '"%d"' % meta["version"]})

        def serve_static(self, path):
            if not static_dir:
                return self.error(404, "not found")
            base = prefix.rstrip("/") + "/"
            if path in ("/", prefix.rstrip("/")):
                self.send_response(301)
                self.send_header("Location", base)
                self.end_headers()
                return
            if not path.startswith(base):
                return self.error(404, "not found")
            rel = path[len(base):] or "index.html"
            f = (Path(static_dir) / rel).resolve()
            if Path(static_dir).resolve() not in f.parents or not f.is_file():
                return self.error(404, "not found")
            body = f.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", mimetypes.guess_type(f.name)[0] or "application/octet-stream")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    return Handler


def main():
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--data", required=True, help="folder for plans and history")
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8797)
    ap.add_argument("--prefix", default="/research-tree")
    ap.add_argument("--static", help="also serve the app files from this folder")
    ap.add_argument("--allow-host", action="append", default=[], metavar="NAME",
                    help="also accept requests for this host name (behind your own reverse proxy)")
    ap.add_argument("--open", action="store_true", help="open the app in the browser once the server runs")
    ap.add_argument("--quiet", action="store_true", help="do not log each request")
    args = ap.parse_args()
    store = Store(args.data)
    ThreadingHTTPServer.request_queue_size = 64
    ThreadingHTTPServer.daemon_threads = True
    handler = make_handler(store, args.prefix, args.static, args.allow_host, args.quiet)
    try:
        httpd = ThreadingHTTPServer((args.host, args.port), handler)
    except OSError as e:
        raise SystemExit(f"Could not listen on {args.host}:{args.port}: {e}. Is Research Tree already running, "
                         f"or is the port taken? Choose another port.")
    shown = "127.0.0.1" if args.host in ("127.0.0.1", "0.0.0.0", "") else args.host
    app_url = f"http://{shown}:{args.port}{args.prefix.rstrip('/')}/"
    print(f"Research Tree sync on {app_url}api/  data={Path(args.data).resolve()}", flush=True)
    if args.static:
        print(f"Open {app_url} in Chrome or Edge. Stop with Ctrl+C.", flush=True)
        if args.open:
            threading.Timer(0.5, webbrowser.open, (app_url,)).start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("Stopped.", flush=True)


if __name__ == "__main__":
    main()
