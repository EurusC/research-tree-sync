# Research Tree 部署说明（组内版）

Research Tree 用一棵"假设树"组织研究：研究问题 → 假设 → 检验（预测、判据，可锁定）→ 结果 → 下一步假设。
这个包在上游 Research Tree 0.6.1 的基础上加了一个本机同步服务：计划保存在你自己的电脑（或你自己的 VPS）上，
浏览器打开就是最新版本，Claude Code 也可以通过 MCP 读写同一份计划。

不需要任何 API key，也不需要账号。

## 需要什么

| 用途 | 需要 |
| --- | --- |
| 使用 Research Tree（必需） | Python 3.7 或更高；Chrome 或 Edge |
| 让 Claude Code 读写计划（可选） | Node.js 20 或更高（含 npm）；已安装并登录的 Claude Code |
| 多台电脑共用计划（可选） | 一台能 `ssh` 登录的 Linux VPS，上面有 `python3` |

Windows、macOS、Linux 都可以。

## 1. 启动

解压到任意文件夹，然后：

- **Windows**：双击 `start.cmd`。
- **macOS / Linux**：在解压目录打开终端，运行 `sh start.sh`（或 `python3 rt.py`）。下文的 `python` 命令在这些系统上请写成 `python3`，在 Windows 上也可写成 `py -3`。

浏览器会自动打开 `http://127.0.0.1:8797/research-tree/`。使用期间保持那个窗口开着；关掉窗口或按 Ctrl+C 即停止。

第一次使用：写下标题和研究问题，点 **Save**，给计划起个短名字（例如 `od`），点 **Save to server**。
之后每次改动约 2 秒后自动保存。**☁ Server** 按钮列出所有计划，可在它们之间切换。

计划默认保存在用户目录下的 `ResearchTree` 文件夹：

```
ResearchTree/
  plans/<名字>.research.json      当前版本
  history/<名字>/                 每次保存前的旧版本（每个计划保留最近 200 个）
```

备份这个文件夹即可备份全部计划。`.research.json` 也可以用上游的 Research Tree 直接打开。

## 2. 设置（可选）

把 `research-tree.example.ini` 复制为 `research-tree.ini`，按需修改：

```ini
[research-tree]
data =            ; 计划存放位置，留空 = 用户目录下的 ResearchTree
port = 8797       ; 端口被占用时改成别的，例如 8798
vps =             ; 可选，见第 4 节
vps_port = 8797
```

## 3. 让 Claude Code 使用（可选）

```
python rt.py mcp
```

它会在 `mcp/` 里安装依赖（需要联网访问 npm），并把 MCP 服务 `research-tree` 注册到 Claude Code（用户级）。
之后在 Claude Code 里可以说"读一下 od 计划，哪些假设可以做了""把这次实验结果记到 H1.2 上，附上这张图"。
用之前要先启动 Research Tree（第 1 节），MCP 读写的就是浏览器里那份计划，浏览器几秒内显示 Claude 的改动。

如果已经注册过同名的 MCP，加 `--replace` 覆盖：`python rt.py mcp --replace`。

## 4. 用自己的 VPS 在多台电脑间共用计划（可选）

在 `research-tree.ini` 里填上 VPS（就是你平时 `ssh` 后面写的那部分），然后运行一次：

```
python rt.py setup-vps
```

它会把应用和同步服务复制到 VPS 的 `~/research-tree/` 并启动服务。安装了 crontab 且 cron 服务运行时，才能开机自启；部署命令会显示是否写入了自启项。
服务在 VPS 上只监听 127.0.0.1，外网访问不到；你的电脑通过 SSH 隧道连接它，所以不需要域名、证书或密码。

之后照常双击 `start.cmd`（或运行 `python rt.py`）：它会自动建立 SSH 隧道并打开浏览器。
只需在一台电脑上运行一次 `setup-vps`。其余电脑解压同一个包，在配置中填写同一 VPS 账号、地址和服务端口，然后启动即可。MCP 也走这条隧道。

- 前提：`ssh 你的VPS` 能直接登录（推荐用密钥；用密码时启动窗口里会提示输入）。
- 计划在 VPS 的 `~/research-tree/data` 里。
- 停止 VPS 上的服务并取消自启：`python rt.py stop-vps`（计划保留）。
- 更新到新版本：解压新包后再运行一次 `python rt.py setup-vps`。

## 常用命令

```
python rt.py            启动并打开浏览器
python rt.py status     查看设置、计划位置、是否在运行
python rt.py mcp        注册 MCP 到 Claude Code
python rt.py setup-vps  把服务装到 VPS
python rt.py stop-vps   停止 VPS 上的服务
python tests/test_release.py   自检（只用临时文件夹，不碰你的计划；装了 MCP 依赖后也测 MCP）
python tests/test_rt_config.py 检查设置文件的读取
```

## 常见问题

- **"Port 8797 is used by another program"**：在 `research-tree.ini` 里改 `port`。
- **更换数据目录或 VPS**：先关闭旧的启动窗口，再按新配置启动。需要同时打开两个实例时，为它们设置不同的本机 `port`。
- **Windows 提示找不到 Python**：从 python.org 安装，安装时勾选 "Add python.exe to PATH"。
- **浏览器显示 "This site can't be reached"**：启动窗口被关掉了，重新运行 `start.cmd`。
- **安全**：同步服务没有登录，只接受本机（127.0.0.1）的访问。不要把它改成监听 0.0.0.0 或直接暴露到公网。

## 许可

Research Tree 由 Anderson Da Silva 开发（https://github.com/Andersyes/Research-plan-maker），GPL-3.0-or-later。
本包是修改版，同样以 GPL-3.0-or-later 发布，改动见 `CHANGES-SYNC.md`，全部源码就在包内。
