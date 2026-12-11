/* Research Tree — local files, three ways:
 * - Desktop app (Tauri): native open/save dialogs, reads and writes the file.
 * - Chrome and Edge: the File System Access API writes back to the file you
 *   opened, and the file is remembered across reloads.
 * - Other browsers: Open reads a file you pick, Save downloads a copy.
 * A "file" is {name, handle, lastModified}; handle is a FileSystemFileHandle,
 * a path string (desktop), or null (no way to write back).
 *
 * Saving is safe: the new version is written next to the old one, checked,
 * and only then replaces it, so a failed save never leaves half a file. */
(function (RT) {
  'use strict';

  const T = window.__TAURI__ && window.__TAURI__.dialog && window.__TAURI__.fs ? window.__TAURI__ : null;
  const hasFS = !T && typeof window.showOpenFilePicker === 'function' && typeof window.showSaveFilePicker === 'function';
  const canWriteBack = !!T || hasFS;
  const TYPES = [{ description: 'Research plan', accept: { 'application/json': ['.json'], 'text/html': ['.html', '.htm'] } }];
  const SAVE_TYPES = [{ description: 'Research plan', accept: { 'application/json': ['.json'] } }];
  const FILTERS = [{ name: 'Research plan', extensions: ['json', 'html', 'htm'] }];
  const aborted = (e) => e && e.name === 'AbortError';
  const baseName = (p) => String(p).split(/[\\/]/).pop();
  const LAST_PATH = 'research-tree:last-path';

  /* A shared page (.html) holds a copy of the plan; it is never written back:
   * saving it asks for a new .research.json file. */
  const isPage = (name) => /\.html?$/i.test(name || '');
  const planName = (name) => (isPage(name) ? name.replace(/\.html?$/i, '.research.json') : name);

  /* ---------- remembering the open file ---------- */
  async function remember(file) {
    // local addition: a server plan is remembered by name; any other file forgets it
    if (RT.server) RT.server.remember(file && file.handle && file.handle.server ? file.handle.name : null);
    if (file && file.handle && file.handle.server) return;
    if (T) { try { if (file && file.handle) localStorage.setItem(LAST_PATH, file.handle); else localStorage.removeItem(LAST_PATH); } catch (e) { /* ignore */ } return; }
    if (!hasFS) return;
    if (file && file.handle) await RT.store.put('files', 'current', file.handle);
    else await RT.store.del('files', 'current');
  }

  async function recall() {
    const srv = RT.server && RT.server.available && RT.server.remembered();
    if (srv) return { name: srv + '.research.json', handle: { server: true, name: srv } };
    if (T) { try { const p = localStorage.getItem(LAST_PATH); return p ? { name: baseName(p), handle: p } : null; } catch (e) { return null; } }
    if (!hasFS) return null;
    const h = await RT.store.get('files', 'current');
    return h && h.kind === 'file' ? { name: h.name, handle: h } : null;
  }

  /* Asks for write access when the browser needs it (only during a click). */
  async function permitted(handle, ask) {
    if (T || handle.server || typeof handle.queryPermission !== 'function') return true;
    const o = { mode: 'readwrite' };
    try {
      if ((await handle.queryPermission(o)) === 'granted') return true;
      return ask ? (await handle.requestPermission(o)) === 'granted' : false;
    } catch (e) { return false; }
  }

  /* When the file was last changed on disk; null if unknown, 'missing' if gone. */
  async function lastModified(file, ask) {
    if (!file || !file.handle) return null;
    if (file.handle.server) return RT.server.version(file.handle.name);
    try {
      if (T) {
        if (!(await T.fs.exists(file.handle))) return 'missing';
        const s = await T.fs.stat(file.handle);
        return s.mtime ? new Date(s.mtime).getTime() : null;
      }
      if (!(await permitted(file.handle, ask))) return null;
      return (await file.handle.getFile()).lastModified;
    } catch (e) {
      return e && e.name === 'NotFoundError' ? 'missing' : null;
    }
  }

  async function read(file) {
    if (file.handle && file.handle.server) return (await RT.server.get(file.handle.name)).text;
    if (T) return T.fs.readTextFile(file.handle);
    return (await file.handle.getFile()).text();
  }

  /* ---------- open ---------- */
  /* Returns {text, file} or null. Pages (.html) come back without a handle. */
  function opened(text, name, handle, lastMod) {
    if (isPage(name)) return { text, file: { name: planName(name), handle: null, lastModified: null }, page: true };
    return { text, file: { name, handle, lastModified: lastMod }, page: false };
  }

  async function openFile() {
    if (T) {
      const p = await T.dialog.open({ multiple: false, directory: false, filters: FILTERS });
      if (!p) return null;
      const path = typeof p === 'string' ? p : p.path;
      const text = await T.fs.readTextFile(path);
      return opened(text, baseName(path), path, await lastModified({ handle: path }));
    }
    if (hasFS) {
      let handles;
      try { handles = await window.showOpenFilePicker({ types: TYPES, multiple: false }); }
      catch (e) { if (aborted(e)) return null; throw e; }
      const f = await handles[0].getFile();
      return opened(await f.text(), f.name, handles[0], f.lastModified);
    }
    return new Promise((resolve) => {
      const input = document.getElementById('fileInput');
      input.value = '';
      input.onchange = async () => {
        const f = input.files && input.files[0];
        resolve(f ? opened(await f.text(), f.name, null, null) : null);
      };
      input.click();
    });
  }

  /* A file dropped on the window. Chrome and Edge also give a handle, so the
   * dropped file can be saved back to. */
  function fromDrop(dt) {
    // everything is taken from the drop event right away: it is gone after the event
    const item = dt.items && [...dt.items].find((i) => i.kind === 'file');
    const file = dt.files && dt.files[0];
    const asHandle = hasFS && item && typeof item.getAsFileSystemHandle === 'function' ? item.getAsFileSystemHandle() : null;
    return (async () => {
      let handle = null;
      try { const h = asHandle && await asHandle; if (h && h.kind === 'file') handle = h; } catch (e) { handle = null; }
      const f = handle ? await handle.getFile() : file;
      if (!f) return null;
      return opened(await f.text(), f.name, handle, handle ? f.lastModified : null);
    })();
  }

  /* ---------- save ---------- */
  async function writeTo(file, text) {
    if (file.handle && file.handle.server) {
      // the server refuses the save if the plan changed since version file.lastModified
      file.lastModified = await RT.server.put(file.handle.name, text, file.lastModified);
      return file;
    }
    if (T) {
      // write beside, read back, then replace: the old file stays whole until the new one is complete
      const tmp = file.handle + '.saving';
      await T.fs.writeTextFile(tmp, text);
      const back = await T.fs.readTextFile(tmp);
      if (back !== text) {
        try { await T.fs.remove(tmp); } catch (e) { /* ignore */ }
        throw new Error('the new version could not be written completely (is the disk full?)');
      }
      await T.fs.rename(tmp, file.handle);
    } else {
      if (!(await permitted(file.handle, true))) throw new Error('permission to write the file was refused');
      // the browser writes to a temporary copy and swaps it in on close()
      const w = await file.handle.createWritable();
      try { await w.write(text); await w.close(); }
      catch (e) { try { await w.abort(); } catch (x) { /* already closed */ } throw e; }
      const back = await (await file.handle.getFile()).text();
      if (back !== text) throw new Error('the saved file does not match the plan (is the disk full?)');
    }
    file.lastModified = await lastModified(file);
    if (file.lastModified === 'missing') file.lastModified = null;
    return file;
  }

  /* Writes to the current file, or asks where. Returns the file, or null.
   * A file that was moved or deleted throws an error named 'FileGone'. */
  async function save(text, file, suggestedName) {
    if (file && file.handle) {
      try { return await writeTo(file, text); }
      catch (e) {
        if (e && (e.name === 'NotFoundError' || e.name === 'NotReadableError')) { const g = new Error('the file was moved or deleted'); g.name = 'FileGone'; throw g; }
        throw e;
      }
    }
    return saveAs(text, (file && file.name) || suggestedName);
  }

  async function saveAs(text, suggestedName) {
    const name = planName(suggestedName || 'research-plan.research.json');
    if (T) {
      const p = await T.dialog.save({ defaultPath: name, filters: [{ name: 'Research plan', extensions: ['json'] }] });
      if (!p) return null;
      return writeTo({ name: baseName(p), handle: p }, text);
    }
    if (hasFS) {
      let handle;
      try { handle = await window.showSaveFilePicker({ suggestedName: name, types: SAVE_TYPES }); }
      catch (e) { if (aborted(e)) return null; throw e; }
      return writeTo({ name: handle.name, handle }, text);
    }
    download(name, text, 'application/json');
    return { name, handle: null, lastModified: null };
  }

  /* Hands the user a file: text, or a Blob (images). */
  async function download(name, data, type) {
    if (T) {
      const ext = name.split('.').pop();
      const p = await T.dialog.save({ defaultPath: name, filters: [{ name: ext.toUpperCase(), extensions: [ext] }] });
      if (!p) return false;
      if (typeof data === 'string') await T.fs.writeTextFile(p, data);
      else await T.fs.writeFile(p, new Uint8Array(await data.arrayBuffer()));
      return true;
    }
    const blob = typeof data === 'string' ? new Blob([data], { type: type + ';charset=utf-8' }) : data;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    return true;
  }

  /* A file name from a title: plain letters, digits and dashes, so it travels
   * well by email, chat, shared drives and every operating system. */
  function slug(s) {
    return (s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'research-plan';
  }

  RT.files = {
    desktop: !!T, hasFS, canWriteBack,
    openFile, fromDrop, save, saveAs, read, download, slug,
    remember, recall, permitted, lastModified, isPage,
  };
})(window.RT);
