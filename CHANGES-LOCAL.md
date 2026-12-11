# Local changes to Research Tree

Historical notes for the 0.4.0 local branch. For the current group release, see [CHANGES-SYNC.md](CHANGES-SYNC.md).

This is a modified copy of Research Tree
(https://github.com/Andersyes/Research-plan-maker), based on upstream commit
e371a8193be15a198064ad46c2c6e3f072d71220 (v0.4.0). It is licensed under
GPL-3.0-or-later, the same as upstream (see LICENSE). The changes live on the
`local` branch. Run `git diff e371a81 local` to see them.

## 0.4.0+local.2 (2026-12-08)

**Plans synced with the server**
- `server/server.py` is a small sync server, written with the Python
  standard library only. It stores plans and serves them at
  `<prefix>/api/plans`. Every save increments the plan's version. A save has
  to name the version it started from, and the server refuses it with 412
  if the plan changed in the meantime. The server keeps the replaced
  versions under `history/<name>/`, up to the newest 200 per plan.
- In the app (`app/js/server.js`, plus hooks in `files.js` and `app.js`),
  when the page is served with the API, opening the address loads a plan
  from the server. The order is `?plan=<name>`, then the last plan opened
  in this browser, then the most recently updated plan. Autosave writes
  back to the server. The app checks for a newer version every 4 seconds
  and on focus. A plan without unsaved edits updates in place and keeps
  the selection and the view. A plan with unsaved edits pauses Autosave
  and offers "Reload theirs", as it does for files changed on disk.
- The "☁ Server" button lists the plans on the server and can put the open
  plan there under a name.
- `deploy/` holds the systemd unit and the nginx snippet, with basic auth
  over the whole path.
- Without the API (for example, opened from file://), the app works as
  before.

## 0.4.0+local.1 (2026-12-06)

**Images as evidence**
- Paste an image (Ctrl+V / ⌘V) while a hypothesis is selected to add it to
  that hypothesis's evidence. You can also drop image files onto the page, or
  use "+ Add an image".
- If the focus is in a text field and the clipboard also holds text, the
  paste stays an ordinary text paste. Excel and Word put a picture of the
  copied cells on the clipboard next to the text.
- Images are scaled so the long side is at most 1920 px and re-encoded as
  WebP. If the original is already smaller, it is kept as is. Animated GIFs
  are kept as is.
- Each image is stored inside the plan as a data URL in the evidence item's
  `url` field. The file format does not change, so upstream Research Tree
  keeps these items when it opens the file and shows them as text.
- The evidence panel shows a thumbnail; clicking it opens the image full size
  in a new tab. Research story shows the images. The Markdown export writes
  them as `![label](data:…)`. The shared page includes them.
- The undo history is also capped at 60 million characters in total, because
  plans with images are large. The cap of 200 steps still applies.

**Fix: dragging the tree selected text**
- Panning the tree by dragging used to select the text in the legend
  (Planned, Running, Supported…), the level labels and the empty-branch
  hints. The canvas is now `user-select: none`, and any existing selection is
  cleared when a pan starts.

Files changed: `app/js/images.js` (new), `app/js/panel.js`, `app/js/app.js`,
`app/js/story.js`, `app/js/share.js`, `app/js/tree.js`, `app/css/style.css`,
`app/index.html`, `package.json`.
