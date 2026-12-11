"""Builds the distribution zip of this Research Tree build.

    python tools/make_zip.py <output folder>

The zip holds what a user needs: the app, the sync server, the MCP server
(without node_modules), rt.py, the start scripts, tests and documents. The
desktop (Tauri) sources are left out. start.cmd gets
Windows line endings. Fails if a file names a machine-specific path.
"""
import json
import ipaddress
import re
import sys
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TOP = ["rt.py", "start.cmd", "start.sh", "research-tree.example.ini", "INSTALL.md", "CHANGES-SYNC.md", "LICENSE", "README.md"]
PRIVATE = re.compile(rb"[A-Z]:[/\\](?:Users[/\\][^/\\\s]+|RA PART|tools|research|appdata)", re.I)
IP_HOST = re.compile(rb"(?:https?://|ssh\s+|@)(\d{1,3}(?:\.\d{1,3}){3})\b")


def machine_specific(data):
    if PRIVATE.search(data):
        return True
    for host in IP_HOST.findall(data):
        if ipaddress.IPv4Address(host.decode("ascii")).is_global:
            return True
    return False


def files():
    out = [ROOT / f for f in TOP]
    for d in ("app", "examples", "server", "tests", "mcp"):
        out += [p for p in (ROOT / d).rglob("*")
                if p.is_file() and not {"node_modules", "__pycache__"} & set(p.parts)]
    return sorted(set(out))


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    version = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
    name = f"research-tree-{version}"
    out = Path(sys.argv[1]) / f"{name}.zip"
    out.parent.mkdir(parents=True, exist_ok=True)
    found = [str(p.relative_to(ROOT)) for p in files() if machine_specific(p.read_bytes())]
    if found:
        sys.exit("Machine-specific paths in: " + ", ".join(found))
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for p in files():
            data = p.read_bytes()
            if p.name == "start.cmd":
                data = data.replace(b"\r\n", b"\n").replace(b"\n", b"\r\n")
            elif p.name == "start.sh":
                data = data.replace(b"\r\n", b"\n")
            info = zipfile.ZipInfo(f"{name}/{p.relative_to(ROOT).as_posix()}", date_time=(2026, 12, 10, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.create_system = 3  # Unix mode bits apply even when building on Windows.
            info.external_attr = (0o100755 if p.name == "start.sh" else 0o100644) << 16
            z.writestr(info, data)
    print(f"{out}  ({out.stat().st_size // 1024} KB, {len(files())} files)")


if __name__ == "__main__":
    main()
