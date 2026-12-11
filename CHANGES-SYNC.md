# Changes in this build

This is a modified version of Research Tree
(https://github.com/Andersyes/Research-plan-maker), based on upstream v0.6.1
(commit 1d1d29f374a7fb2dfcd39f8f94372d00a8b6592f). It is licensed under
GPL-3.0-or-later, the same as upstream (see LICENSE).

## 0.6.1+sync.1

**Plans kept by a small server on your own computer (or your own VPS)**
- `server/server.py` stores plans and serves the app. It uses the Python
  standard library only. Every save increments the plan's version. A save
  has to name the version it started from, and the server refuses it (412)
  if the plan changed in the meantime. Replaced versions are kept under
  `history/<name>/`, the newest 200 per plan.
- The server has no login. It listens on 127.0.0.1 and accepts only
  requests addressed to this computer (Host header localhost, 127.0.0.1 or
  [::1]), so a web page cannot reach the plans by DNS rebinding.
- In the app (`app/js/server.js`, plus hooks in `files.js` and `app.js`):
  - When the page is served with the API, opening the address loads a plan
    from the server: `?plan=<name>`, else the last plan opened in this
    browser, else the most recently updated plan.
  - Autosave writes back to the server.
  - The app checks for a newer version every 4 seconds and on focus. A plan
    without unsaved edits updates in place and keeps the selection and the
    view. A plan with unsaved edits pauses Autosave and offers "Reload
    theirs".
  - The "☁ Server" button lists the plans and puts the open plan on the
    server under a name. Save on a plan that is in no file yet opens it.
  - Opened from file://, the app works exactly as upstream.
- `rt.py` starts everything, opens the browser, and optionally runs the
  server on a VPS reached through an SSH tunnel (`setup-vps`, `stop-vps`).

**Older plans with pasted images**
- `app/js/model.js`: evidence whose `url` holds an image (as saved by the
  earlier 0.4.0+local builds) is turned into a plot (`image` + `assets`)
  when the plan is opened.

**MCP server** (`mcp/`)
- Lets Claude Code read and edit the same plans through the server. Uses a
  copy of `app/js/model.js`, so plans are read and written as the app does.
