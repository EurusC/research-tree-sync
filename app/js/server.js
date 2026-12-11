/* Research Tree — plans kept on the server (local addition, not in upstream).
 * When the page is served together with the sync API (server/server.py at
 * ./api/), plans can live on the server: opening the address shows the
 * latest version, Autosave writes back to it, and changes made elsewhere
 * (another browser, the MCP server) are picked up within a few seconds.
 *
 * A server plan is a "file" whose handle is {server: true, name}; its
 * lastModified is the server's version number, so the app's existing checks
 * (changed outside, Autosave pause, Reload) work unchanged. Every save sends
 * the version it started from; the server refuses it if the plan changed in
 * between. */
(function (RT) {
  'use strict';

  const API = new URL('api/', location.href).href;
  const KEY = 'research-tree:server-plan';
  const TIMEOUT = 8000;
  let available = false;

  const url = (name, tail) => API + 'plans/' + encodeURIComponent(name) + (tail || '');
  const isServer = (file) => !!(file && file.handle && file.handle.server);

  async function req(u, opts) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT);
    try { return await fetch(u, Object.assign({ cache: 'no-store', credentials: 'same-origin', signal: ctl.signal }, opts)); }
    finally { clearTimeout(timer); }
  }

  async function errorOf(res) {
    let msg = res.status + ' ' + res.statusText;
    try { const j = await res.json(); if (j && j.error) msg = j.error; } catch (e) { /* not JSON */ }
    const e = new Error(msg);
    e.status = res.status;
    if (res.status === 412) e.name = 'Conflict';
    return e;
  }

  /* Is the sync API there? Only over http(s), never from file://. */
  async function probe() {
    if (!/^https?:$/.test(location.protocol)) return false;
    try {
      const r = await req(API + 'plans');
      available = r.ok && Array.isArray(await r.json());
    } catch (e) { available = false; }
    if (available) RT.files.canWriteBack = true;
    return available;
  }

  async function list() {
    const r = await req(API + 'plans');
    if (!r.ok) throw await errorOf(r);
    return r.json();
  }

  /* The plan text and its version, read together. */
  async function get(name) {
    const r = await req(url(name));
    if (!r.ok) throw await errorOf(r);
    return { text: await r.text(), version: Number(r.headers.get('X-RT-Version')) };
  }

  /* The current version; 'missing' if the plan was removed; null if unknown. */
  async function version(name) {
    try {
      const r = await req(url(name, '/meta'));
      if (r.status === 404) return 'missing';
      if (!r.ok) return null;
      return Number((await r.json()).version);
    } catch (e) { return null; }
  }

  /* Saves over version `from`, or creates the plan when `from` is null. Returns the new version. */
  async function put(name, text, from) {
    const headers = { 'Content-Type': 'application/json' };
    if (from == null) headers['If-None-Match'] = '*'; else headers['If-Match'] = `"${from}"`;
    const r = await req(url(name), { method: 'PUT', headers, body: text });
    if (!r.ok) throw await errorOf(r);
    return Number((await r.json()).version);
  }

  /* ---------- which plan ---------- */
  function requested() {
    const p = new URLSearchParams(location.search).get('plan');
    return p ? p.trim() : null;
  }
  function remembered() { try { return localStorage.getItem(KEY); } catch (e) { return null; } }
  function remember(name) { try { if (name) localStorage.setItem(KEY, name); else localStorage.removeItem(KEY); } catch (e) { /* ignore */ } }

  /* Keeps ?plan=<name> in the address bar, so the address can be bookmarked or sent. */
  function showInAddress(name) {
    const u = new URL(location.href);
    if (name) u.searchParams.set('plan', name); else u.searchParams.delete('plan');
    if (u.href !== location.href) history.replaceState(null, '', u.href);
  }

  const NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N}\-_ .()]{0,79}$/u;
  const validName = (s) => NAME_RE.test(s) && !/[. ]$/.test(s);

  /* ---------- the Server dialog ---------- */
  const esc = (s) => RT.util.esc(s == null ? '' : s);
  const when = (iso) => (iso ? RT.util.date(iso, true) : '');
  const size = (b) => (b >= 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB');

  /* h: {current() → server name or null, open(name), upload(name) → Promise<bool>, title() → plan title} */
  async function dialog(h) {
    let plans;
    try { plans = await list(); } catch (e) { RT.ui.confirm('The server could not be reached: ' + e.message, { title: 'Server', okLabel: 'OK' }); return; }
    const cur = h.current();
    const d = document.createElement('dialog');
    d.className = 'modal server-dialog';
    d.innerHTML = `<h3 class="m-title">Plans on the server</h3>
      <p class="m-msg">Everyone who opens this address sees the latest version. Changes from other browsers and from Claude appear within a few seconds.</p>
      <ul class="srv-list">${plans.length ? plans.map((p) => `<li${p.name === cur ? ' class="on"' : ''}>
          <button type="button" data-open="${esc(p.name)}"><b>${esc(p.name)}</b><span>${esc(p.title)}</span>
          <i>v${p.version} · ${esc(when(p.updatedAt))} · ${size(p.size)}</i></button></li>`).join('') : '<li class="none">No plans on the server yet.</li>'}</ul>
      ${cur ? `<p class="hint">This plan is on the server as <b>${esc(cur)}</b>.</p>` : `<div class="srv-up"><label>Put this plan on the server as
        <input type="text" class="m-input" placeholder="a short name, e.g. od" value="${esc(RT.files.slug(h.title()).slice(0, 40))}"></label>
        <button type="button" class="primary" data-up>Save to server</button></div>`}
      <div class="m-actions"><button type="button" data-close>Close</button></div>`;
    const close = () => { if (d.open) d.close(); d.remove(); };
    d.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
    d.addEventListener('click', async (e) => {
      const o = e.target.closest('[data-open]');
      if (o) { close(); h.open(o.dataset.open); return; }
      if (e.target.closest('[data-close]')) { close(); return; }
      if (e.target.closest('[data-up]')) {
        const input = d.querySelector('.srv-up input'), name = input.value.trim();
        if (!validName(name)) { input.focus(); input.setCustomValidity('Letters, digits, - _ . ( ) and spaces; up to 80 characters.'); input.reportValidity(); return; }
        if (plans.some((p) => p.name === name)) { input.setCustomValidity('A plan with this name is already on the server.'); input.reportValidity(); return; }
        if (await h.upload(name)) close();
      }
    });
    d.addEventListener('input', (e) => { if (e.target.setCustomValidity) e.target.setCustomValidity(''); });
    document.body.appendChild(d);
    d.showModal();
  }

  RT.server = {
    get available() { return available; },
    probe, list, get, version, put, isServer,
    requested, remembered, remember, showInAddress, validName, dialog,
  };
})(window.RT);
