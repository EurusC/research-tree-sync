/* Research Tree — the app: state, undo, drafts, saving, views, shortcuts.
 *
 * Saving, in order of safety nets:
 * 1. The file (.research.json) is the real copy. Save writes it safely
 *    (files.js), and Autosave does so two seconds after each change when the
 *    app can write back to the file (desktop app, Chrome, Edge).
 * 2. Before overwriting, the app checks that nobody changed the file since
 *    (a co-author, a sync folder). If so it asks, and Autosave pauses.
 * 3. A draft of the open plan is kept on this computer after every change,
 *    and restored on the next start if it was not saved.
 * 4. Versions opened and saved are kept on this computer (History → Saved
 *    versions), to recover from a bad save or a damaged file. */
(function (RT) {
  'use strict';

  const M = RT.model;
  const LEGACY_DRAFT = 'research-tree:draft:v1';
  const AUTOSAVE_KEY = 'research-tree:autosave';
  const MODE_KEY = 'research-tree:mode';   // simple or full, for this computer: not in the plan
  RT.mode = { simple: (() => { try { return localStorage.getItem(MODE_KEY) === 'simple'; } catch (e) { return false; } })() };
  const HISTORY = 200;
  const AUTOSAVE_DELAY = 2000, AUTO_BACKUP_EVERY = 10 * 60 * 1000;
  const SERVER_POLL = 4000;   // local addition: how often an open server plan checks for a newer version

  const S = {
    plan: null,
    sel: null,                                          // null, a research question, node or event id
    clip: null,                                         // the last copied hypotheses (when the clipboard can't be read)
    file: { name: null, handle: null, lastModified: null },
    saved: '',                                          // snapshot at the last save/open
    past: [], present: '', future: [],                  // undo history (JSON snapshots)
    view: 'tree',
    reveal: null,                                       // node to scroll into view after the next render
    fitNext: false,
    seenOutside: null,                                  // outside change already reported
    saving: false,
    lastSavedAt: null,
    autosavePaused: null,                               // why, when paused
    needsPermission: false,                             // Chrome/Edge after a reload: Save asks again
  };
  const storedAssets = new Set(); // plots already kept on this computer with the draft
  let typingTimer = null, renderQueued = false, autosaveTimer = null, lastAutoBackup = 0, draftWarned = false;
  let autosaveOn = (() => { try { return localStorage.getItem(AUTOSAVE_KEY) !== 'off'; } catch (e) { return true; } })();

  const $ = (id) => document.getElementById(id);
  const num = (v) => (typeof v === 'number' ? v : null);

  /* ---------- state & history ---------- */
  const snap = () => JSON.stringify(S.plan);
  const isDirty = () => snap() !== S.saved;

  function commit() {
    clearTimeout(typingTimer); typingTimer = null;
    const now = snap();
    if (now === S.present) return;
    S.past.push(S.present);
    if (S.past.length > HISTORY) S.past.shift();
    S.present = now; S.future = [];
    persistDraft();
    scheduleAutosave();
    chrome();
  }

  /* Every edit goes through here. Typing is grouped into one undo step. */
  function change(opts) {
    queueRender();
    chrome();
    if (opts && opts.typing) { clearTimeout(typingTimer); typingTimer = setTimeout(commit, 500); }
    else commit();
  }

  /* The draft: kept in the app's storage on this computer after every change. */
  function persistDraft() {
    // plots are kept apart, once each, so the draft itself stays small
    for (const id of M.assetIds(S.plan)) {
      if (storedAssets.has(id) || !M.asset(id)) continue;
      storedAssets.add(id);
      RT.store.put('kv', 'asset:' + id, M.asset(id));
    }
    const d = { plan: S.present, name: S.file.name, lastModified: num(S.file.lastModified), saved: S.present === S.saved, at: Date.now(),
      server: serverName() };
    RT.store.put('kv', 'draft', d).then((ok) => {
      if (ok) { try { localStorage.removeItem(LEGACY_DRAFT); } catch (e) { /* ignore */ } return; }
      try { localStorage.setItem(LEGACY_DRAFT, JSON.stringify(d)); }
      catch (e) {
        if (draftWarned) return;
        draftWarned = true;
        toast('This browser is not keeping a draft of your work (its storage is off or full). Save to a file often.', 9000);
      }
    });
  }

  async function readDraft() {
    const d = await RT.store.get('kv', 'draft');
    if (d && d.plan) return d;
    try { return JSON.parse(localStorage.getItem(LEGACY_DRAFT) || 'null'); } catch (e) { return null; }
  }

  /* The draft's plan, with its plots put back from where they are kept apart. */
  async function draftPlan(draft) {
    const raw = JSON.parse(draft.plan);
    raw.assets = {};
    for (const n of Object.values(raw.nodes || {})) for (const ev of n.evidence || []) {
      if (ev && ev.image && !raw.assets[ev.image]) {
        const v = await RT.store.get('kv', 'asset:' + ev.image);
        if (v) { raw.assets[ev.image] = v; storedAssets.add(ev.image); }
      }
    }
    return M.normalize(raw);
  }

  function restore() {
    S.plan = JSON.parse(S.present);
    if (S.sel && !S.plan.nodes[S.sel] && !M.question(S.plan, S.sel) && !M.eventOf(S.plan, S.sel)) S.sel = null;
    persistDraft();
    scheduleAutosave();
    RT.panel.render();
    queueRender();
    chrome();
  }
  function undo() { commit(); if (!S.past.length) return; S.future.push(S.present); S.present = S.past.pop(); restore(); }
  function redo() { commit(); if (!S.future.length) return; S.past.push(S.present); S.present = S.future.pop(); restore(); }

  function load(plan, file, opts) {
    opts = opts || {};
    S.plan = plan;
    S.file = Object.assign({ name: null, handle: null, lastModified: null }, file || {});
    S.file.lastModified = num(S.file.lastModified);
    S.present = snap(); S.past = []; S.future = [];
    S.saved = opts.dirty ? '' : S.present;
    if (opts.soft) { if (S.sel && !plan.nodes[S.sel] && !M.question(plan, S.sel) && !M.eventOf(plan, S.sel)) S.sel = null; }   // live update from the server
    else { S.sel = null; S.fitNext = true; }
    S.seenOutside = null;
    S.autosavePaused = null; S.needsPermission = false; S.lastSavedAt = null;
    S.lastSyncAt = serverName() ? Date.now() : null;
    if (RT.server && RT.server.available) RT.server.showInAddress(serverName());
    persistDraft();
    if (!opts.keepRemembered) RT.files.remember(S.file);
    RT.panel.render();
    queueRender();
    chrome();
  }

  /* ---------- rendering ---------- */
  function queueRender() {
    if (renderQueued) return;
    renderQueued = true;
    let done = false;
    const run = () => {
      if (done) return;
      done = true;
      renderQueued = false;
      if (S.view === 'tree') {
        RT.tree.render();
        if (S.fitNext) { S.fitNext = false; RT.tree.fit(); }
        if (S.reveal) { RT.tree.ensureVisible(S.reveal); S.reveal = null; }
      }
      if (S.view === 'calendar') RT.calendar.render();
      if (S.view === 'story') RT.story.render();
      if (S.view === 'history') RT.history.render();
      $('emptyHint').hidden = Object.keys(S.plan.nodes).length > 0 || S.plan.questions.length > 1 || !!S.plan.questions[0].text.trim();
    };
    requestAnimationFrame(run);
    setTimeout(run, 60); // animation frames pause in background tabs
  }

  function saveState() {
    const dirty = isDirty();
    const time = (t) => new Date(t).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    if (S.saving) return { text: 'Saving…', cls: 'saving' };
    if (!dirty && serverName()) return { text: '☁ Synced ' + time(Math.max(S.lastSavedAt || 0, S.lastSyncAt || 0)), cls: 'ok', title: 'The latest version on the server. Changes made elsewhere appear here within a few seconds.' };
    if (!dirty) return S.lastSavedAt ? { text: 'Saved ' + time(S.lastSavedAt), cls: 'ok' } : { text: '', cls: '' };
    if (S.autosavePaused) return { text: '● Autosave paused', cls: 'warn', title: `Autosave paused: ${S.autosavePaused}. Press Save.` };
    if (S.file.handle && autosaveOn && S.needsPermission) return { text: '● Unsaved: press Save', cls: 'warn', title: 'After a reload the browser asks once more before writing to the file.' };
    if (S.file.handle && autosaveOn) return { text: '● Saving soon', cls: 'pending' };
    return { text: '● Unsaved', cls: 'warn', title: S.file.handle ? 'Press Save' : 'Not saved to a file yet: press Save' };
  }

  function chrome() {
    const title = S.plan.title.trim() || 'Untitled research plan';
    const st = saveState();
    $('docTitle').textContent = title;
    $('fileName').textContent = serverName() ? '☁ ' + serverName() : S.file.name || 'not saved to a file yet';
    const el = $('saveState');
    el.textContent = st.text; el.className = 'save-state ' + st.cls; el.title = st.title || '';
    $('autosaveWrap').hidden = !RT.files.canWriteBack;
    $('autosave').checked = autosaveOn;
    document.title = (isDirty() ? '• ' : '') + title + ' — Research Tree';
    $('btnUndo').disabled = !S.past.length && !typingTimer;
    $('btnRedo').disabled = !S.future.length;
  }

  let toastTimer = null;
  function toast(msg, ms, action) {
    const t = $('toast');
    t.textContent = msg;
    if (action) {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = action.label;
      b.onclick = () => { t.hidden = true; action.run(); };
      t.appendChild(b);
    }
    const x = document.createElement('button');
    x.type = 'button'; x.className = 'icon'; x.textContent = '✕'; x.setAttribute('aria-label', 'Dismiss');
    x.onclick = () => { t.hidden = true; };
    t.appendChild(x);
    t.hidden = false;
    clearTimeout(toastTimer);
    if (ms !== 0) toastTimer = setTimeout(() => { t.hidden = true; }, ms || (action ? 15000 : 3200)); // 0: stays until dismissed
  }

  async function copy(text, msg) {
    try { await navigator.clipboard.writeText(text); toast(msg); }
    catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text; document.body.appendChild(ta); ta.select();
      const ok = document.execCommand('copy'); ta.remove();
      toast(ok ? msg : 'Copy failed. Use a download button instead.');
    }
  }

  /* ---------- editing actions ---------- */
  function select(id, reveal) {
    S.sel = id;
    RT.panel.render();
    if (reveal && id) S.reveal = id;
    queueRender();
  }

  function addHypothesis(parentId, branch, rq) {
    if (parentId && S.plan.nodes[parentId]) S.plan.nodes[parentId].collapsed = false;
    const n = M.addHypothesis(S.plan, parentId, branch, rq || (M.question(S.plan, S.sel) ? S.sel : null));
    S.sel = n.id; S.reveal = n.id;
    change();
    RT.panel.render();
    RT.panel.focusFirst();
  }

  /* A research question studied in parallel, with its own tree. */
  function addQuestion() {
    const q = M.addQuestion(S.plan);
    S.sel = q.id; S.reveal = q.id;
    change();
    RT.panel.render();
    const box = document.getElementById('f-q-' + q.id);
    if (box) { box.scrollIntoView({ block: 'center' }); box.focus(); }
  }

  function deleteNode(id) {
    const n = S.plan.nodes[id];
    if (!n) return;
    const parent = n.parentId;
    M.removeNode(S.plan, id);
    S.sel = parent && S.plan.nodes[parent] ? parent : null;
    change();
    RT.panel.render();
    toast('Deleted. ⌘Z to undo.');
  }

  /* Off the calendar: the dates go, the hypothesis or event stays. */
  function unschedule(id) {
    if (!M.clearDates(S.plan, id)) return;
    const n = S.plan.nodes[id];
    change();
    RT.panel.render();
    toast(`${n ? M.index(S.plan).tag(id) : 'The event'} is off the calendar; ${n ? 'the hypothesis stays in the tree' : 'it is kept, without dates'}. ⌘Z to undo.`);
  }

  /* A hypothesis's conclusion as a box of its own in the tree, between it and
   * its follow-ups. The text stays the hypothesis's conclusion. */
  function conclusionBox(id, on) {
    const n = S.plan.nodes[id];
    if (!n || n.conclusionBox === on) return;
    n.conclusionBox = on;
    change();
    if (on) editConclusion(id);
    else { if (S.sel === id) RT.panel.render(); toast(`Box removed. The conclusion stays with ${M.index(S.plan).tag(id)}.`); }
  }

  /* Select a hypothesis and put the cursor in its conclusion. */
  /* A hypothesis at the end of a branch becomes a final conclusion (the
   * pathway ends there with an answer to the question), or back. */
  function setFinal(id, on) {
    const n = S.plan.nodes[id];
    if (!n) return;
    if (on && M.whyNotFinal(S.plan, id)) { toast('It cannot be a final conclusion: ' + M.whyNotFinal(S.plan, id) + '.'); return; }
    if (!M.setFinal(S.plan, id, on)) return;
    S.reveal = id;
    change();
    RT.panel.render();
    if (on) { RT.panel.focusConclusion(); toast('Now a final conclusion: this pathway ends here. Write the answer it gives.'); }
    else toast('Back to a hypothesis, with its test and result as they were.');
  }

  function editConclusion(id) {
    if (!S.plan.nodes[id]) return;
    select(id);
    RT.panel.focusConclusion();
  }

  /* ---------- copy and paste ---------- */
  const clipName = (c) => {
    const n = Object.keys(c.nodes).length;
    return c.question ? `the research question and its ${n} hypothes${n === 1 ? 'is' : 'es'}` : `${n} hypothes${n === 1 ? 'is' : 'es'}`;
  };

  /* Copy (or cut) a hypothesis with what follows it, or a research question
   * with its tree. Returns the clip's text for the clipboard. */
  function clip(mode, id, clipboardEvent) {
    const c = M.copyClip(S.plan, id);
    if (!c) return null;
    const text = JSON.stringify(c);
    S.clip = c;
    if (clipboardEvent) clipboardEvent.clipboardData.setData('text/plain', text);
    else if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).catch(() => { /* S.clip is enough here */ });
    const what = M.question(S.plan, id) ? M.rqLabel(S.plan, id) : M.index(S.plan).tag(id);
    if (mode === 'cut' && S.plan.nodes[id]) {
      M.removeNode(S.plan, id);
      S.sel = null;
      change();
      RT.panel.render();
      toast(`Cut ${what} (${clipName(c)}). Select where it goes and press ⌘V.`);
    } else toast(`Copied ${what} (${clipName(c)}). Select where it goes and press ⌘V.`);
    return text;
  }

  async function readClipboard() {
    try {
      if (navigator.clipboard && navigator.clipboard.readText) { const c = M.readClip(await navigator.clipboard.readText()); if (c) return c; }
    } catch (e) { /* not allowed: use the last copy */ }
    return S.clip;
  }

  /* Paste where the selection says: under a hypothesis (on a branch picked
   * in a menu), under a research question, or as a new question. */
  async function paste(anchor, c) {
    c = c || await readClipboard();
    if (!c) { toast('Nothing to paste: copy a hypothesis or a research question first (⌘C).'); return; }
    const plan = S.plan, idx = M.index(plan);
    let target = null;
    if (plan.nodes[S.sel] && plan.nodes[S.sel].final) { toast('Nothing follows a final conclusion: select a hypothesis or a research question to paste into.'); return; }
    if (plan.nodes[S.sel]) {
      const card = anchor || document.querySelector(`.card[data-id="${S.sel}"]`);
      const b = await RT.ui.menu(card, `Paste ${clipName(c)} after ${idx.tag(S.sel)}`,
        M.OUTCOMES.map((o) => ({ value: o, html: `<span class="b-${o}" style="color:var(--b)">${M.ICON[o]}</span> If ${o}` })));
      if (!b) return;
      target = { parentId: S.sel, branch: b };
    } else if (M.question(plan, S.sel)) target = { rq: S.sel };
    else if (M.eventOf(plan, S.sel)) { toast('Select a hypothesis or a research question to paste into.'); return; }
    else {
      const items = [{ value: 'new', html: '+ As a new research question' }].concat(plan.questions.map((q) => ({ value: q.id, html: `Under ${M.rqLabel(plan, q.id)}${q.text.trim() ? ' — ' + RT.util.esc(q.text.trim().slice(0, 40)) : ''}` })));
      const v = await RT.ui.menu(anchor || $('canvas'), `Paste ${clipName(c)}`, items);
      if (!v) return;
      target = v === 'new' ? { newQuestion: true } : { rq: v };
    }
    const r = M.pasteClip(plan, JSON.parse(JSON.stringify(c)), target);
    if (!r) { toast('Could not paste there.'); return; }
    const first = r.question ? r.question.id : r.tops[0];
    S.sel = first || S.sel; S.reveal = first;
    change();
    RT.panel.render();
    toast(`Pasted ${clipName(c)}. ⌘Z to undo.`);
  }

  function toggleCollapse(id) {
    const n = S.plan.nodes[id];
    if (!n) return;
    n.collapsed = !n.collapsed;
    if (n.collapsed && S.sel && M.descendants(S.plan, id).includes(S.sel)) select(id);
    change();
  }

  /* ---------- files ---------- */
  const suggested = () => RT.files.slug(S.plan.title) + '.research.json';

  function backup(text, reason) {
    if (reason === 'autosaved') {
      if (Date.now() - lastAutoBackup < AUTO_BACKUP_EVERY) return;
      lastAutoBackup = Date.now();
    }
    RT.store.addBackup(S.file.name || suggested(), text, reason);
  }

  async function discardOK() {
    commit();
    if (!isDirty()) return true;
    if (S.file.handle && !S.autosavePaused && await save(false)) return true;
    return RT.ui.confirm('This plan has changes that are not saved to a file. Discard them?', { title: 'Unsaved changes', okLabel: 'Discard', danger: true });
  }

  async function newPlan() {
    if (!(await discardOK())) return;
    load(M.newPlan());
    select(S.plan.questions[0].id);
    RT.panel.focusFirst();
  }

  /* Pick one of the example plans (RT.examples) and open it. */
  async function openExample() {
    const ex = RT.examples.length > 1
      ? await RT.ui.menu($('btnExample'), 'Open an example plan', RT.examples.map((e) => ({ value: e, cls: 'ex-item',
        html: `<b>${RT.util.esc(e.title)}</b><span class="hint">${RT.util.esc(e.blurb)}</span>` })))
      : RT.examples[0];
    if (!ex || !(await discardOK())) return;
    load(ex.make());
    toast(`Example “${ex.title}” opened. Save it under a new name to keep your changes.`);
  }

  /* `pending` gives {text, file, page} or null: from the Open dialog or a drop. */
  async function openFrom(pending) {
    if (!(await discardOK())) return;
    let r;
    try { r = await pending(); } catch (e) { toast('Could not open the file: ' + e.message, 6000); return; }
    if (!r) return;
    let plan;
    try { plan = M.parseText(r.text); }
    catch (e) { toast(`Could not open ${r.file.name}: ${e.message}. Versions saved earlier on this computer are in History.`, 10000); return; }
    load(plan, r.file);
    backup(M.serialize(plan), 'opened');
    if (r.page) toast('Opened the plan from a shared page. Save makes it a plan file you can keep editing.', 7000);
    else toast('Opened ' + r.file.name + (r.file.handle ? '' : '. Save will make a new file.'));
  }

  const open = () => openFrom(() => RT.files.openFile());

  /* The file was changed by someone else (a co-author, a sync folder). */
  async function reloadFromDisk() {
    if (serverName()) {
      if (isDirty() && !(await RT.ui.confirm('Reloading replaces your changes with the version on the server. Your version stays in History → Saved versions.', { title: 'Reload from the server', okLabel: 'Reload', danger: true }))) return;
      if (isDirty()) backup(M.serialize(S.plan), 'replaced');
      if (await pullServer(true)) toast('Reloaded ' + serverName() + ' from the server');
      return;
    }
    if (isDirty() && !(await RT.ui.confirm('Reloading replaces your changes with the version on disk. Your version stays in History → Saved versions.', { title: 'Reload the file', okLabel: 'Reload', danger: true }))) return;
    try {
      if (isDirty()) backup(M.serialize(S.plan), 'replaced');
      const text = await RT.files.read(S.file);
      const plan = M.parseText(text);
      const lm = await RT.files.lastModified(S.file, true);
      load(plan, Object.assign({}, S.file, { lastModified: lm }), { keepRemembered: true });
      backup(M.serialize(plan), 'opened');
      toast('Reloaded ' + S.file.name);
    } catch (e) { toast('Could not reload: ' + e.message, 6000); }
  }

  /* ---------- plans on the server (local addition) ---------- */
  function changedWhere() {
    return serverName() ? `${serverName()} was changed on the server (in another browser or by Claude)` : `${S.file.name} was changed outside Research Tree, maybe by a co-author`;
  }
  function serverName() { return S.file && S.file.handle && S.file.handle.server ? S.file.handle.name : null; }

  /* Loads the server's latest version of the open server plan. `loud`: a
   * full reload (new undo history, fit to window); otherwise a live update
   * that keeps the selection and the view. */
  let pulling = false;
  async function pullServer(loud) {
    const name = serverName();
    if (!name || pulling) return false;
    pulling = true;
    try {
      const r = await RT.server.get(name);
      if (serverName() !== name || (!loud && (isDirty() || typingTimer || S.saving))) return false;   // things moved on meanwhile
      const plan = M.parseText(r.text);
      load(plan, Object.assign({}, S.file, { lastModified: r.version }), { keepRemembered: true, soft: !loud });
      return true;
    } catch (e) {
      if (loud) toast('Could not load from the server: ' + e.message, 6000);
      return false;
    } finally { pulling = false; }
  }

  async function openServer(name) {
    if (!(await discardOK())) return;
    try {
      const r = await RT.server.get(name);
      const plan = M.parseText(r.text);
      load(plan, { name: name + '.research.json', handle: { server: true, name }, lastModified: r.version });
      backup(M.serialize(plan), 'opened');
      toast('Opened ' + name + ' from the server.');
    } catch (e) { toast(`Could not open ${name} from the server: ${e.message}`, 8000); }
  }

  /* Puts the open plan on the server under a new name; it is the open file from then on. */
  async function uploadToServer(name) {
    commit();
    S.plan.updatedAt = new Date().toISOString();
    const text = M.serialize(S.plan);
    try {
      const version = await RT.server.put(name, text, null);
      S.present = snap();
      S.file = { name: name + '.research.json', handle: { server: true, name }, lastModified: version };
      S.saved = S.present; S.lastSavedAt = Date.now(); S.autosavePaused = null; S.seenOutside = null;
      RT.files.remember(S.file);
      RT.server.showInAddress(name);
      persistDraft();
      backup(text, 'saved');
      chrome();
      toast(`Saved to the server as ${name}. Opening this address now shows it, on any computer.`, 7000);
      return true;
    } catch (e) { toast('Could not save to the server: ' + e.message, 8000); return false; }
  }

  function serverDialog() {
    RT.server.dialog({ current: serverName, open: openServer, upload: uploadToServer, title: () => S.plan.title });
  }

  async function checkOutside() {
    if (!S.file.handle || S.saving) return;
    const lm = await RT.files.lastModified(S.file, false);
    if (lm === 'missing') {
      if (S.seenOutside === 'missing') return;
      S.seenOutside = 'missing';
      pauseAutosave('the file was moved or deleted');
      toast(`${S.file.name} was moved or deleted. Your work is safe here; Save will ask where to put it.`, 0, { label: 'Save as…', run: () => save(true) });
      return;
    }
    if (typeof lm !== 'number' || S.file.lastModified == null || lm <= S.file.lastModified || lm === S.seenOutside) return;
    if (serverName() && !isDirty() && !typingTimer) {   // local addition: live update from the server
      const a = document.activeElement;
      if (a && a.closest && a.closest('#panel') && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) return;   // not while a field has the focus
      await pullServer(false);
      return;
    }
    S.seenOutside = lm;
    pauseAutosave('the file was changed outside Research Tree');
    toast(`${changedWhere()}.${isDirty() ? ' Autosave is paused so neither version is lost.' : ''}`, 0, { label: 'Reload theirs', run: reloadFromDisk });
  }

  function pauseAutosave(why) { S.autosavePaused = why; clearTimeout(autosaveTimer); chrome(); }

  function scheduleAutosave() {
    clearTimeout(autosaveTimer);
    if (!autosaveOn || !S.file.handle || S.autosavePaused) return;
    autosaveTimer = setTimeout(autosave, AUTOSAVE_DELAY);
  }

  async function autosave() {
    if (!autosaveOn || !S.file.handle || S.autosavePaused || !isDirty()) return;
    if (S.saving || typingTimer || document.querySelector('dialog[open]')) { scheduleAutosave(); return; }
    if (!(await RT.files.permitted(S.file.handle, false))) { S.needsPermission = true; chrome(); return; }
    await save(false, { auto: true });
  }

  let warnedDownload = false;

  /* Save (as = Save as…). Returns true once the plan is safely in a file. */
  async function save(as, opts) {
    const auto = !!(opts && opts.auto);
    if (S.saving) return false;
    // with a Research Tree server, a plan that is not in a file yet is saved to the server
    if (!as && !auto && !S.file.handle && RT.server && RT.server.available) { serverDialog(); return false; }
    commit();
    S.saving = true;
    chrome();
    try {
      if (!as && S.file.handle) {
        const lm = await RT.files.lastModified(S.file, !auto);
        if (lm === 'missing') {
          if (auto) { pauseAutosave('the file was moved or deleted'); return false; }
          toast(`${S.file.name} was moved or deleted. Choose where to save the plan.`, 6000);
          as = true;
        } else if (typeof lm === 'number' && S.file.lastModified != null && lm > S.file.lastModified) {
          if (auto) { S.seenOutside = lm; pauseAutosave('the file was changed outside Research Tree'); toast(`${changedWhere()}. Autosave is paused so their version is not overwritten.`, 0, { label: 'Reload theirs', run: reloadFromDisk }); return false; }
          const replace = await RT.ui.confirm(`${S.file.name} was changed outside Research Tree since you opened it, maybe by a co-author. Saving now replaces their version. To keep both, cancel, use Save as… for yours, then open theirs.`, { title: 'The file changed on disk', okLabel: 'Replace their version', danger: true });
          if (!replace) return false;
        }
      }
      S.plan.updatedAt = new Date().toISOString();
      const written = snap();
      S.present = written;               // the date is not an undo step
      const text = M.serialize(S.plan);
      let f;
      try { f = as ? await RT.files.saveAs(text, S.file.name || suggested()) : await RT.files.save(text, S.file, suggested()); }
      catch (e) {
        if (e && e.name === 'FileGone' && !auto) {
          toast(`${S.file.name} was moved or deleted. Choose where to save the plan.`, 6000);
          try { f = await RT.files.saveAs(text, S.file.name || suggested()); } catch (e2) { e = e2; f = undefined; }
        }
        if (f === undefined) {
          if (auto) pauseAutosave(e.message);
          toast(`Could not save: ${e.message}. Your work is still here and kept as a draft.`, 0, { label: 'Save as…', run: () => save(true) });
          return false;
        }
      }
      if (!f) return false;           // cancelled
      S.file = f;
      S.file.lastModified = num(f.lastModified);
      S.saved = written;
      S.lastSavedAt = Date.now();
      S.autosavePaused = null; S.needsPermission = false; S.seenOutside = null;
      persistDraft();
      RT.files.remember(f);
      backup(text, auto ? 'autosaved' : 'saved');
      if (!auto) {
        if (f.handle) toast('Saved to ' + f.name);
        else if (!warnedDownload) { warnedDownload = true; toast(`Downloaded ${f.name}. This browser cannot write back to the same file, so each save is a new download. Chrome, Edge and the desktop app can.`, 8000); }
        else toast('Downloaded ' + f.name);
      }
      if (isDirty()) scheduleAutosave(); // edits made while saving
      return true;
    } finally {
      S.saving = false;
      chrome();
    }
  }

  /* One web page anyone can open; Research Tree can open it back. */
  async function sharePage() {
    commit();
    const name = RT.files.slug(S.plan.title) + '.html';
    try {
      if (await RT.files.download(name, RT.share.page(S.plan), 'text/html')) {
        toast(`Saved ${name}. Send it to anyone: it opens in any web browser, and Research Tree can open it to edit or comment.`, 9000);
      }
    } catch (e) { toast('Could not make the page: ' + e.message, 6000); }
  }

  /* A version kept on this computer (History → Saved versions). */
  async function openBackup(id, meta) {
    if (!(await discardOK())) return;
    const text = await RT.store.backupText(id);
    let plan;
    try { plan = M.parseText(text); } catch (e) { toast('That version could not be read.', 5000); return; }
    load(plan, { name: null, handle: null, lastModified: null }, { dirty: true });
    setView('tree');
    toast(`Opened the version of ${meta.name} from ${RT.util.date(meta.at, true)} as an unsaved copy. Use Save as… to keep it.`, 9000);
  }

  async function downloadBackup(id, meta) {
    const text = await RT.store.backupText(id);
    if (!text) { toast('That version could not be read.'); return; }
    const stamp = meta.at.slice(0, 16).replace(/[:T]/g, '-');
    await RT.files.download(meta.name.replace(/(\.research)?\.json$/i, '') + '-' + stamp + '.research.json', text, 'application/json');
  }

  /* ---------- views ---------- */
  function setView(v) {
    S.view = v;
    for (const [view, tab] of [['tree', 'tabTree'], ['calendar', 'tabCalendar'], ['story', 'tabStory'], ['history', 'tabHistory']]) {
      $(view + 'View').hidden = v !== view;
      $(tab).classList.toggle('on', v === view);
      $(tab).setAttribute('aria-selected', v === view);
    }
    $('panel').hidden = $('panelResize').hidden = v !== 'tree' && v !== 'calendar'; // the side panel edits in both
    RT.panel.render();   // the calendar's panel cannot delete hypotheses
    queueRender();
  }

  /* Simple shows the questions, hypotheses, tests and results only; Full
   * shows everything. Only the view changes: no data is dropped. */
  function setMode(simple) {
    RT.mode.simple = simple;
    try { localStorage.setItem(MODE_KEY, simple ? 'simple' : 'full'); } catch (e) { /* this session only */ }
    modeButtons();
    if (simple && S.sel && M.eventOf(S.plan, S.sel)) S.sel = null;
    if (simple && (S.view === 'calendar' || S.view === 'history')) setView('tree');
    else { RT.panel.render(); queueRender(); }
  }

  function modeButtons() {
    const simple = RT.mode.simple;
    document.documentElement.classList.toggle('simple', simple);
    for (const [id, on] of [['modeSimple', simple], ['modeFull', !simple]]) { $(id).classList.toggle('on', on); $(id).setAttribute('aria-checked', on); }
    $('tabCalendar').hidden = $('tabHistory').hidden = simple;
  }

  function showInTree(id) { setView('tree'); select(id, true); }

  async function exportImage(kind) {
    const name = RT.files.slug(S.plan.title) + '-tree.' + kind;
    try {
      const data = kind === 'svg' ? RT.exporter.svg(S.plan) : kind === 'pptx' ? RT.pptx.slide(S.plan) : await RT.exporter.png(S.plan);
      const type = { svg: 'image/svg+xml', png: 'image/png', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' }[kind];
      if (await RT.files.download(name, data, type)) toast('Exported ' + name);
    } catch (e) { toast('Could not export the image: ' + e.message, 6000); }
  }

  /* The calendar as shown: this month, or the whole timeline. */
  async function exportCalendar(kind) {
    const v = RT.calexport.view();
    const name = RT.files.slug(S.plan.title) + (v.view === 'month' ? '-calendar-' + v.month.slice(0, 7) : '-timeline') + '.' + kind;
    try {
      const data = kind === 'svg' ? RT.calexport.svg(S.plan) : kind === 'pptx' ? RT.calexport.pptx(S.plan) : await RT.calexport.png(S.plan);
      const type = { svg: 'image/svg+xml', png: 'image/png', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' }[kind];
      if (await RT.files.download(name, data, type)) toast('Exported ' + name);
    } catch (e) { toast('Could not export the calendar: ' + e.message, 6000); }
  }

  /* ---------- start ---------- */
  async function start() {
    const handlers = {
      getPlan: () => S.plan,
      getSelection: () => S.sel,
      getView: () => S.view,
      unschedule,
      change, select, addHypothesis, addQuestion, deleteNode, toggleCollapse, conclusionBox, editConclusion, setFinal, clip, paste, openExample, showInTree, toast, copy,
      resized: () => queueRender(),
      openBackup, downloadBackup, currentFileName: () => S.file.name,
    };
    RT.tree.init(handlers);
    RT.panel.init(handlers);
    RT.story.init(handlers);
    RT.history.init(handlers);
    RT.calendar.init(handlers);
    modeButtons();

    $('btnNew').onclick = newPlan;
    $('btnServer').onclick = serverDialog;
    $('btnOpen').onclick = open;
    $('btnSave').onclick = () => save(false);
    $('btnSaveAs').onclick = () => save(true);
    $('btnShare').onclick = sharePage;
    $('btnExample').onclick = openExample;
    $('btnUndo').onclick = undo;
    $('btnRedo').onclick = redo;
    $('tabTree').onclick = () => setView('tree');
    $('modeSimple').onclick = () => { if (!RT.mode.simple) { setMode(true); toast('Simple view: the research questions and hypotheses, with their status and outcome. Nothing is deleted; Full brings the rest back.'); } };
    $('modeFull').onclick = () => { if (RT.mode.simple) setMode(false); };
    $('tabCalendar').onclick = () => setView('calendar');
    $('tabStory').onclick = () => setView('story');
    $('tabHistory').onclick = () => setView('history');
    $('btnCopyMd').onclick = () => copy(RT.story.markdown(S.plan), 'Research story copied as Markdown.');
    $('btnDownloadMd').onclick = () => RT.files.download(RT.files.slug(S.plan.title) + '-story.md', RT.story.markdown(S.plan), 'text/markdown');
    $('btnPrint').onclick = () => { RT.story.render(); window.print(); };
    $('btnSvg').onclick = () => exportImage('svg');
    $('btnPng').onclick = () => exportImage('png');
    $('btnPptx').onclick = () => exportImage('pptx');
    for (const k of ['svg', 'png', 'pptx']) $('cal' + k[0].toUpperCase() + k.slice(1)).onclick = () => exportCalendar(k);
    $('autosave').onchange = (e) => {
      autosaveOn = e.target.checked;
      try { localStorage.setItem(AUTOSAVE_KEY, autosaveOn ? 'on' : 'off'); } catch (x) { /* this session only */ }
      if (autosaveOn) { S.autosavePaused = null; scheduleAutosave(); } else clearTimeout(autosaveTimer);
      chrome();
    };

    const typing = (t) => t && (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT' || t.tagName === 'SELECT');
    document.addEventListener('keydown', (e) => {
      if (document.querySelector('dialog[open]')) return;
      const mod = e.metaKey || e.ctrlKey, k = e.key.toLowerCase();
      if (mod && k === 's') { e.preventDefault(); save(e.shiftKey); }
      else if (mod && k === 'o') { e.preventDefault(); open(); }
      else if (mod && k === 'z' && !typing(e.target)) { e.preventDefault(); if (e.shiftKey) redo(); else undo(); }
      else if (mod && k === 'y' && !typing(e.target)) { e.preventDefault(); redo(); }
      else if (e.key === 'Escape' && !typing(e.target)) select(null);
      // In the calendar, Delete only takes the selected item off the calendar.
      else if ((e.key === 'Delete' || e.key === 'Backspace') && !mod && S.view === 'calendar' && S.sel && !typing(e.target)) { e.preventDefault(); unschedule(S.sel); }
    });

    // ⌘C ⌘X ⌘V on the selected card (not while typing, nor over selected text)
    const clipOk = (e) => !document.querySelector('dialog[open]') && !typing(e.target) && (S.view === 'tree' || S.view === 'calendar')
      && (!window.getSelection || window.getSelection().isCollapsed);
    for (const kind of ['copy', 'cut']) {
      document.addEventListener(kind, (e) => {
        if (!clipOk(e) || !S.sel || (!S.plan.nodes[S.sel] && !M.question(S.plan, S.sel))) return;
        if (kind === 'cut' && (!S.plan.nodes[S.sel] || S.view !== 'tree')) return;   // no removing hypotheses from the calendar
        e.preventDefault();
        clip(kind, S.sel, e);
      });
    }
    document.addEventListener('paste', (e) => {
      if (e.defaultPrevented || !clipOk(e)) return;
      const c = M.readClip(e.clipboardData && e.clipboardData.getData('text/plain')) || S.clip;
      if (!c) return;
      e.preventDefault();
      paste(null, c);
    });

    // Drop a plan file or a shared page on the window to open it.
    const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
    document.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); document.body.classList.add('dropping'); } });
    document.addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dropping'); });
    document.addEventListener('drop', (e) => {
      document.body.classList.remove('dropping');
      if (!hasFiles(e)) return;
      e.preventDefault();
      const pending = RT.files.fromDrop(e.dataTransfer);
      openFrom(() => pending);
    });

    // Leaving: keep the draft current, and save if Autosave can.
    const flush = () => { if (!S.plan) return; commit(); if (isDirty()) autosave(); }; // (no plan yet while starting up)
    document.addEventListener('visibilitychange', () => { if (document.hidden) flush(); else checkOutside(); });
    window.addEventListener('pagehide', flush);
    window.addEventListener('beforeunload', (e) => {
      commit();
      if (isDirty() && !RT.files.desktop) { e.preventDefault(); e.returnValue = ''; }
    });
    window.addEventListener('resize', () => queueRender());
    window.addEventListener('focus', checkOutside);
    setInterval(() => { if (serverName() && !document.hidden) checkOutside(); }, SERVER_POLL);   // local addition

    if (RT.files.desktop) {
      document.documentElement.classList.add('desktop');
      // Closing the window: save first when possible, otherwise ask.
      try {
        const win = window.__TAURI__.window.getCurrentWindow();
        win.onCloseRequested(async (e) => {
          commit();
          if (!isDirty()) return;
          e.preventDefault();
          if (S.file.handle && !S.autosavePaused && await save(false)) { await win.destroy(); return; }
          if (await RT.ui.confirm('This plan has changes that are not saved to a file. Close anyway? They are kept as a draft and come back when you open Research Tree again.', { title: 'Unsaved changes', okLabel: 'Close', danger: true })) await win.destroy();
        });
      } catch (e) { /* older runtime: closing works without the check */ }
    }

    // Pick up where the last session left off.
    const draft = await readDraft();

    // local addition: on the hosted site, open the plan from the server
    if (await RT.server.probe()) {
      $('btnServer').hidden = false;
      let plans = [];
      try { plans = await RT.server.list(); } catch (e) { /* treated as none */ }
      const has = (n) => n && plans.some((p) => p.name === n);
      const want = RT.server.requested(), mem = RT.server.remembered();
      const name = has(want) ? want : has(mem) ? mem : !want && plans.length ? plans[0].name : null;
      if (want && !has(want)) toast(`There is no plan named ${want} on the server.`, 8000);
      if (name) {
        const file = { name: name + '.research.json', handle: { server: true, name }, lastModified: null };
        if (draft && draft.plan && !draft.saved && draft.server === name) {
          // unsaved edits to this server plan: keep them; saving checks the server version first
          try {
            load(await draftPlan(draft), Object.assign(file, { lastModified: draft.lastModified || null }), { dirty: true });
            toast('Restored your unsaved changes to ' + name + '.');
            scheduleAutosave();
            return;
          } catch (e) { /* fall through to the server version */ }
        }
        if (draft && draft.plan && !draft.saved) RT.store.addBackup(draft.name || 'Untitled', draft.plan, 'replaced');
        try {
          const r = await RT.server.get(name);
          load(M.parseText(r.text), Object.assign(file, { lastModified: r.version }));
          if (draft && draft.plan && !draft.saved && draft.server !== name) toast('Your unsaved work from last time is in History → Saved versions.', 8000);
          return;
        } catch (e) { toast(`Could not open ${name} from the server: ${e.message}`, 8000); }
      }
    }

    if (draft && draft.plan) {
      try {
        const remembered = await RT.files.recall();
        const file = { name: draft.name || null, handle: null, lastModified: draft.lastModified || null };
        if (remembered && remembered.name === draft.name) file.handle = remembered.handle;
        load(await draftPlan(draft), file, { dirty: !draft.saved, keepRemembered: true });
        if (!draft.saved) {
          toast('Restored your unsaved work from last time.');
          scheduleAutosave();
        }
        return;
      } catch (e) { /* fall through to a new plan */ }
    }
    load(M.newPlan());
  }

  start();
})(window.RT);
