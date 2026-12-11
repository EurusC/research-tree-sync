#!/usr/bin/env python3
"""Research Tree launcher.

    python rt.py               start Research Tree and open it in the browser
    python rt.py setup-vps     put the server on your VPS (needs `vps` in research-tree.ini)
    python rt.py stop-vps      stop the server on your VPS and remove its autostart (plans stay)
    python rt.py mcp           register the MCP server with Claude Code (needs Node.js)
    python rt.py status        show the settings and whether the server answers

Settings come from research-tree.ini next to this file (all optional):
    data      folder for plans on this computer (default: ResearchTree in your home folder)
    port      port on this computer (default 8797)
    vps       an SSH destination such as user@203.0.113.5 or a ~/.ssh/config alias;
              empty means everything stays on this computer
    vps_port  port the server uses on the VPS (default 8797)

Only the Python standard library is used (Python 3.7 or later).
"""
import configparser
import io
import json
import os
import shutil
import socket
import subprocess
import sys
import tarfile
import time
import urllib.request
import webbrowser
from pathlib import Path

HERE = Path(__file__).resolve().parent
INI = HERE / "research-tree.ini"
PREFIX = "/research-tree/"
REMOTE_DIR = "research-tree"          # under the VPS user's home folder


def settings():
    cfg = configparser.ConfigParser(interpolation=None, inline_comment_prefixes=(";", "#"))
    if INI.exists():
        cfg.read(INI, encoding="utf-8-sig")     # Notepad and Windows PowerShell write a BOM
    s = cfg["research-tree"] if cfg.has_section("research-tree") else {}
    get = lambda k, d="": (s.get(k, d) or d).strip()
    data = get("data") or str(Path.home() / "ResearchTree")
    return {
        "data": (HERE / os.path.expandvars(os.path.expanduser(data))).resolve(),
        "port": int(get("port", "8797")),
        "vps": get("vps"),
        "vps_port": int(get("vps_port", "8797")),
    }


def app_url(port):
    return f"http://127.0.0.1:{port}{PREFIX}"


def answers(port, timeout=2.0):
    """True when a Research Tree server answers on this port."""
    try:
        with urllib.request.urlopen(app_url(port) + "api/plans", timeout=timeout) as r:
            return (r.status == 200 and r.headers.get_content_type() == "application/json"
                    and isinstance(json.load(r), list))
    except (OSError, ValueError):
        return False


def port_free(port):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        if os.name != "nt":
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            s.bind(("127.0.0.1", port))
            return True
        except OSError:
            return False


def fail(msg):
    print("\n" + msg, file=sys.stderr)
    sys.exit(1)


def ssh(cfg, command, stdin=None, check=True):
    """Runs a shell command on the VPS. Returns (exit code, output)."""
    if not shutil.which("ssh"):
        fail("ssh was not found. On Windows 10/11 it comes with Windows (Settings → Optional features → OpenSSH Client).")
    p = subprocess.run(["ssh", "-o", "ConnectTimeout=15", cfg["vps"], command], input=stdin,
                       stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    out = p.stdout.decode("utf-8", "replace")
    if check and p.returncode != 0:
        fail(f"This command failed on {cfg['vps']}:\n  {command}\n{out}")
    return p.returncode, out


# ---------------------------------------------------------------- start

def start(cfg):
    port = cfg["port"]
    if answers(port):
        fail(f"A Research Tree instance is already using {app_url(port)}. "
             "Close its launcher before starting with these settings, or choose another local port.")
    if not port_free(port):
        fail(f"Port {port} is used by another program. Set another port in {INI.name}, for example:\n"
             f"  [research-tree]\n  port = 8798")
    if cfg["vps"]:
        return start_tunnel(cfg)
    cfg["data"].mkdir(parents=True, exist_ok=True)
    print(f"Plans are kept in {cfg['data']}")
    cmd = [sys.executable, str(HERE / "server" / "server.py"), "--data", str(cfg["data"]),
           "--static", str(HERE / "app"), "--port", str(port), "--open", "--quiet"]
    try:
        sys.exit(subprocess.call(cmd))
    except KeyboardInterrupt:
        pass


def start_tunnel(cfg):
    port, vps = cfg["port"], cfg["vps"]
    print(f"Connecting to {vps} ... (plans are kept on the VPS)")
    cmd = ["ssh", "-N", "-o", "ExitOnForwardFailure=yes", "-o", "ServerAliveInterval=30",
           "-L", f"127.0.0.1:{port}:127.0.0.1:{cfg['vps_port']}", vps]
    if not shutil.which("ssh"):
        fail("ssh was not found. On Windows 10/11 it comes with Windows (Settings → Optional features → OpenSSH Client).")
    proc = subprocess.Popen(cmd)
    try:
        for _ in range(60):
            if proc.poll() is not None:
                fail(f"The SSH connection to {vps} ended (exit code {proc.returncode}). Check that `ssh {vps}` works.")
            if answers(port, 1.0):
                break
            time.sleep(0.5)
        else:
            proc.terminate()
            fail(f"Connected to {vps}, but no Research Tree server answers there on port {cfg['vps_port']}.\n"
                 f"Run `python rt.py setup-vps` once.")
        print(f"Research Tree: {app_url(port)}  (through {vps}). Keep this window open; stop with Ctrl+C.")
        webbrowser.open(app_url(port))
        proc.wait()
        print("The connection to the VPS ended.")
    except KeyboardInterrupt:
        proc.terminate()
        print("Stopped.")


# ---------------------------------------------------------------- VPS

REMOTE_PROCESS = r"""
stop_current() {{
  [ -f server.pid ] || return 0
  pid=$(cat server.pid)
  case "$pid" in ""|*[!0-9]*) return 0 ;; esac
  [ "$(readlink "/proc/$pid/cwd")" = "$PWD" ] || return 0
  tr '\000' '\n' < "/proc/$pid/cmdline" | grep -Fxq 'server/server.py' || return 0
  kill "$pid" && sleep 1
}}
"""

REMOTE_SCRIPT = REMOTE_PROCESS + r"""
set -e
cd "$HOME/{dir}"
cat > run.sh <<'EOS'
#!/bin/sh
cd "$(dirname "$0")"
echo $$ > server.pid
exec python3 server/server.py --data "$PWD/data" --static "$PWD/app" --host 127.0.0.1 --port {port} --quiet
EOS
chmod +x run.sh
stop_current
nohup ./run.sh > server.log 2>&1 < /dev/null &
started=$!
sleep 1.5
kill -0 "$started" 2>/dev/null || {{ echo NOT_RUNNING; tail -5 server.log; exit 1; }}
python3 -c "import urllib.request as u; print('ANSWERS', u.urlopen('http://127.0.0.1:{port}/research-tree/api/plans', timeout=5).status)" || {{ echo NO_ANSWER; tail -5 server.log; exit 1; }}
if command -v crontab >/dev/null 2>&1; then
  line="@reboot \"$HOME/{dir}/run.sh\" > \"$HOME/{dir}/server.log\" 2>&1 < /dev/null"
  ( crontab -l 2>/dev/null | grep -v "/{dir}/run.sh" ; echo "$line" ) | crontab - && echo AUTOSTART=cron
else
  echo AUTOSTART=none
fi
"""

STOP_SCRIPT = REMOTE_PROCESS + r"""
cd "$HOME/{dir}" 2>/dev/null || {{ echo NOT_INSTALLED; exit 0; }}
stop_current
rm -f server.pid
if command -v crontab >/dev/null 2>&1; then crontab -l 2>/dev/null | grep -v "/{dir}/run.sh" | crontab - ; fi
echo "Plans stay in $HOME/{dir}/data"
"""


def bundle():
    """app/ and server/server.py as a .tar.gz, in memory."""
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        tar.add(HERE / "app", arcname="app")
        tar.add(HERE / "server" / "server.py", arcname="server/server.py")
        tar.add(HERE / "LICENSE", arcname="LICENSE")
    return buf.getvalue()


def setup_vps(cfg):
    if not cfg["vps"]:
        fail(f"No VPS is set. Add it to {INI.name}:\n  [research-tree]\n  vps = user@your-server")
    vps, rport = cfg["vps"], cfg["vps_port"]
    print(f"Checking {vps} ...")
    _, out = ssh(cfg, "python3 -c 'import sys; print(sys.version_info >= (3, 7))'")
    if "True" not in out:
        fail(f"{vps} needs Python 3.7 or later (python3). Found:\n{out}")
    print("Copying the app and the server ...")
    ssh(cfg, f'mkdir -p "$HOME/{REMOTE_DIR}" && tar -xzf - -C "$HOME/{REMOTE_DIR}"', stdin=bundle())
    print("Starting the server ...")
    rc, out = ssh(cfg, REMOTE_SCRIPT.format(dir=REMOTE_DIR, port=rport), check=False)
    if rc and "Address already in use" in out:
        fail(f"Port {rport} on {vps} is used by another program. Choose another port in {INI.name}, e.g.\n"
             f"  vps_port = 8799\nthen run setup-vps again.")
    if rc or "ANSWERS 200" not in out:
        fail("The server did not start on the VPS:\n" + out)
    auto = "it starts again after a reboot" if "AUTOSTART=cron" in out else "it does not start again by itself after a reboot (no crontab); run setup-vps again then"
    print(f"Done. The server runs on {vps}, port {rport}, reachable only through SSH; {auto}.")
    print(f"Plans are kept on the VPS in ~/{REMOTE_DIR}/data. Start Research Tree with `python rt.py`.")


def stop_vps(cfg):
    if not cfg["vps"]:
        fail(f"No VPS is set in {INI.name}.")
    _, out = ssh(cfg, STOP_SCRIPT.format(dir=REMOTE_DIR))
    print(out.strip())


# ---------------------------------------------------------------- MCP

def register_mcp(cfg):
    mcp = HERE / "mcp"
    node, npm, claude = shutil.which("node"), shutil.which("npm"), shutil.which("claude")
    if not node or not npm or int(subprocess.check_output([node, "-p", "process.versions.node.split('.')[0]"])) < 20:
        fail("Node.js 20 or later and npm are needed for the MCP server: https://nodejs.org")
    if not (mcp / "node_modules" / "@modelcontextprotocol" / "sdk" / "package.json").is_file():
        print("Installing the MCP server's packages (npm) ...")
        if subprocess.call([npm, "ci", "--omit=dev", "--no-audit", "--no-fund"], cwd=mcp) != 0:
            fail("npm ci failed.")
    server = str(mcp / "server.mjs")
    env = {"RESEARCH_TREE_SERVER": app_url(cfg["port"]),
           "RESEARCH_TREE_HOME": str(cfg["data"] / "files")}
    if not claude:
        print("Claude Code (claude) was not found. To use another MCP client, give it this server:")
        print(f'  command: node\n  args: ["{server}"]')
        for k, v in env.items():
            print(f"  env {k}={v}")
        return
    if subprocess.call([claude, "mcp", "get", "research-tree"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) == 0 \
            and "--replace" not in sys.argv:
        fail("An MCP server named research-tree is already registered. To replace it: python rt.py mcp --replace")
    if "--replace" in sys.argv:
        subprocess.call([claude, "mcp", "remove", "research-tree", "--scope", "user"])
    cmd = [claude, "mcp", "add", "--scope", "user", "research-tree"]
    for k, v in env.items():
        cmd += ["-e", f"{k}={v}"]
    cmd += ["--", node, server]
    if subprocess.call(cmd) != 0:
        fail("Registering the MCP server failed.")
    print("Registered. Start Research Tree (python rt.py) before asking Claude to use it.")


def status(cfg):
    print(f"settings   {INI if INI.exists() else '(no research-tree.ini; defaults)'}")
    print(f"plans      {'on ' + cfg['vps'] + ' in ~/' + REMOTE_DIR + '/data' if cfg['vps'] else cfg['data']}")
    print(f"address    {app_url(cfg['port'])}")
    print(f"API at this address    {'reachable (check the launcher for the active data location)' if answers(cfg['port']) else 'unreachable'}")


def main():
    if sys.version_info < (3, 7):
        fail("Research Tree needs Python 3.7 or later.")
    sys.stdout.reconfigure(line_buffering=True)
    cfg = settings()
    cmd = next((a for a in sys.argv[1:] if not a.startswith("-")), "start")
    actions = {"start": start, "setup-vps": setup_vps, "stop-vps": stop_vps, "mcp": register_mcp, "status": status}
    if cmd not in actions:
        print(__doc__)
        sys.exit(2)
    actions[cmd](cfg)


if __name__ == "__main__":
    main()
