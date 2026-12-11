/* Research Tree — data model.
 * A plan is one JSON object: one or more research questions (`questions`,
 * studied in parallel), and hypotheses stored flat in `nodes`. A first-level
 * hypothesis names its question in `rq`. Each hypothesis has one main parent (`parentId` + `branch`, the
 * parent's outcome that leads to it), which places it in the tree and gives it
 * its ID, and may have more parents in `links` (the graph case: two lines of
 * inquiry meeting on the same hypothesis). IDs shown to the user (H1.2, T1.2,
 * C1.2) are computed from the main parents, never stored.
 */
window.RT = window.RT || {};
(function (RT) {
  'use strict';

  const FORMAT = 'research-tree';
  const VERSION = 5;
  const FONTS = ['serif', 'sans', 'rounded', 'mono'];
  /* The tree's font: a CSS stack for the screen, SVG and PNG, and one font
   * that PowerPoint and Keynote have on macOS and Windows. */
  const FONT_STACK = {
    serif: { label: 'Serif', css: '"Iowan Old Style", "Palatino Linotype", Palatino, "Book Antiqua", Georgia, serif', office: 'Georgia' },
    sans: { label: 'Sans serif', css: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif', office: 'Calibri' },
    rounded: { label: 'Rounded', css: 'ui-rounded, "SF Pro Rounded", "Arial Rounded MT Bold", Nunito, "Varela Round", system-ui, sans-serif', office: 'Arial Rounded MT Bold' },
    mono: { label: 'Monospace', css: 'ui-monospace, "SF Mono", Menlo, Consolas, "DejaVu Sans Mono", monospace', office: 'Consolas' },
  };
  const fontOf = (plan) => FONT_STACK[plan && plan.font] || FONT_STACK.serif;
  /* Which way the tree grows, from the research question to its follow-ups. */
  const DIRECTIONS = ['lr', 'tb', 'rl', 'bt'];
  const DIRECTION_LABEL = { lr: '→ Left to right', tb: '↓ Top to bottom', rl: '← Right to left', bt: '↑ Bottom to top' };
  const directionOf = (plan) => (plan && DIRECTIONS.includes(plan.direction) ? plan.direction : 'lr');
  const OUTCOMES = ['supported', 'refuted', 'inconclusive'];
  const SLOT = { supported: 1, refuted: 2, inconclusive: 3 };
  const OUTCOME_LABEL = { supported: 'Supported', refuted: 'Refuted', inconclusive: 'Inconclusive' };
  const STATUSES = ['planned', 'running', 'done', 'abandoned'];
  const STATUS_LABEL = { planned: 'Planned', running: 'Running', done: 'Done', abandoned: 'Abandoned' };
  const ICON = { supported: '✓', refuted: '✗', inconclusive: '?' };
  /* Other things on the plan's calendar. */
  const EVENT_KINDS = ['task', 'writing', 'presentation', 'meeting', 'deadline', 'other'];
  const EVENT_LABEL = { task: 'Task', writing: 'Writing', presentation: 'Presentation', meeting: 'Meeting', deadline: 'Deadline', other: 'Other' };
  /* What a requirement asks of a hypothesis: its test done (any outcome), or
   * a given outcome. Of an event: that it is done. */
  const NEEDS = ['done', 'supported', 'refuted'];
  const NEED_LABEL = { done: 'test done', supported: 'supported', refuted: 'refuted' };
  const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
  const day = (v) => (typeof v === 'string' && DAY_RE.test(v) && !isNaN(new Date(v + 'T00:00:00Z')) ? v : '');

  const now = () => new Date().toISOString();
  const str = (v) => (typeof v === 'string' ? v : '');
  const rid = (p) => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const clone = (v) => JSON.parse(JSON.stringify(v));

  function emptyTest() {
    return { method: '', prediction: '', supportedIf: '', refutedIf: '', estimate: '', start: '', end: '', lockedAt: null, amendments: [] };
  }

  function newPlan() {
    const t = now();
    return {
      format: FORMAT, version: VERSION,
      title: 'Untitled research plan', questions: [{ id: 'q1', text: '' }], context: '', font: 'serif', direction: 'lr',
      createdAt: t, updatedAt: t, seq: 0,
      comments: [], snapshots: [], events: [], nodes: {},
    };
  }

  function makeNode(id, parentId, branch, seq) {
    return {
      id, parentId, branch, rq: null, seq, links: [], requires: [],
      hypothesis: '', confidence: null, test: emptyTest(), milestone: false,
      status: 'planned', outcome: null,
      conclusion: '', concludedAt: null,
      evidence: [], notes: '', comments: [], collapsed: false, conclusionBox: false, final: false, createdAt: now(),
    };
  }

  /* A follow-up (parentId + branch), or a first-level hypothesis of question `rq`. */
  function addHypothesis(plan, parentId, branch, rq) {
    if (parentId && !plan.nodes[parentId]) throw new Error('Unknown parent ' + parentId);
    if (parentId && !OUTCOMES.includes(branch)) throw new Error('A follow-up needs an outcome branch');
    if (parentId && plan.nodes[parentId].final) throw new Error('A final conclusion has no follow-ups');
    const seq = ++plan.seq;
    const id = 'h' + seq + '-' + Math.random().toString(36).slice(2, 6);
    const n = makeNode(id, parentId || null, parentId ? branch : null, seq);
    if (!parentId) n.rq = question(plan, rq) ? rq : plan.questions[0].id;
    plan.nodes[id] = n;
    return n;
  }

  /* ---------- research questions ---------- */
  const question = (plan, id) => (plan.questions || []).find((q) => q.id === id) || null;

  /* The question a hypothesis belongs to (through its main parents). */
  function rqOf(plan, n) {
    let c = n;
    for (let i = 0; c && c.parentId && plan.nodes[c.parentId] && i < 10000; i++) c = plan.nodes[c.parentId];
    return c && question(plan, c.rq) ? c.rq : plan.questions[0].id;
  }

  function addQuestion(plan) {
    const q = { id: rid('q'), text: '' };
    plan.questions.push(q);
    return q;
  }

  /* Removes a question and its hypotheses. Returns how many were deleted. */
  function removeQuestion(plan, id) {
    if (plan.questions.length < 2 || !question(plan, id)) return 0;
    let count = 0;
    for (const n of Object.values(plan.nodes)) if (!n.parentId && n.rq === id && plan.nodes[n.id]) count += removeNode(plan, n.id);
    plan.questions = plan.questions.filter((q) => q.id !== id);
    return count;
  }

  /* "RQ" with one question, "RQ1", "RQ2"… with several. */
  function rqLabel(plan, id) {
    if (plan.questions.length < 2) return 'RQ';
    return 'RQ' + (plan.questions.findIndex((q) => q.id === id) + 1);
  }

  /* ---------- graph ---------- */

  /* Every parent of a node: the main one first, then the links. */
  function parentsOf(plan, n) {
    const out = [];
    if (n.parentId && plan.nodes[n.parentId]) out.push({ from: n.parentId, branch: n.branch, primary: true });
    for (const l of n.links || []) if (plan.nodes[l.from]) out.push({ from: l.from, branch: l.branch, primary: false });
    return out;
  }

  /* id → [{to, branch, primary}] over main parents and links. */
  function edgesOut(plan) {
    const m = new Map();
    for (const n of Object.values(plan.nodes)) {
      for (const p of parentsOf(plan, n)) {
        if (!m.has(p.from)) m.set(p.from, []);
        m.get(p.from).push({ to: n.id, branch: p.branch, primary: p.primary });
      }
    }
    return m;
  }

  /* Everything that follows from a node, through main parents and links. */
  function reachable(plan, id) {
    const out = edgesOut(plan), seen = new Set(), stack = [id];
    while (stack.length) {
      for (const e of out.get(stack.pop()) || []) if (!seen.has(e.to)) { seen.add(e.to); stack.push(e.to); }
    }
    return seen;
  }

  /* Main-parent descendants only: what moves, hides and numbers with a node. */
  function descendants(plan, id) {
    const kids = {};
    for (const n of Object.values(plan.nodes)) if (n.parentId) (kids[n.parentId] = kids[n.parentId] || []).push(n.id);
    const out = [], stack = [...(kids[id] || [])];
    while (stack.length) { const k = stack.pop(); out.push(k); stack.push(...(kids[k] || [])); }
    return out;
  }

  function canLink(plan, n, fromId, branch) {
    if (!plan.nodes[fromId] || plan.nodes[fromId].final || fromId === n.id || !OUTCOMES.includes(branch)) return false;
    if (reachable(plan, n.id).has(fromId)) return false;                 // would make a loop
    return !parentsOf(plan, n).some((p) => p.from === fromId && p.branch === branch);
  }

  function addLink(plan, n, fromId, branch) {
    if (!canLink(plan, n, fromId, branch)) return false;
    n.links.push({ from: fromId, branch });
    return true;
  }

  /* Moves a follow-up to another outcome branch of the same parent. */
  function setBranch(plan, id, branch) {
    const n = plan.nodes[id];
    if (!n || !n.parentId || !OUTCOMES.includes(branch) || n.branch === branch) return false;
    n.branch = branch;
    n.links = n.links.filter((l) => !(l.from === n.parentId && l.branch === branch)); // now the main parent
    return true;
  }

  /* ---------- requirements: what must happen before a hypothesis (or an
   * event) can go ahead: another hypothesis's test done, or that hypothesis
   * supported or refuted, or an event done. [{id, need}] ---------- */
  const eventOf = (plan, id) => (plan.events || []).find((e) => e.id === id) || null;
  const holder = (plan, id) => plan.nodes[id] || eventOf(plan, id);

  /* 'met', 'waiting', 'failed' (it went the other way, or was abandoned) or 'missing'. */
  function reqState(plan, r) {
    const n = plan.nodes[r.id];
    if (n) {
      if (r.need === 'done') return n.outcome ? 'met' : n.status === 'abandoned' ? 'failed' : 'waiting';
      if (n.outcome === r.need) return 'met';
      return n.outcome || n.status === 'abandoned' ? 'failed' : 'waiting';
    }
    const e = eventOf(plan, r.id);
    return e ? (e.done ? 'met' : 'waiting') : 'missing';
  }

  /* The worst state of a holder's requirements, or null when it has none. */
  function reqSummary(plan, h) {
    const st = (h.requires || []).map((r) => reqState(plan, r)).filter((x) => x !== 'missing');
    if (!st.length) return null;
    return st.includes('failed') ? 'failed' : st.includes('waiting') ? 'waiting' : 'met';
  }

  /* No requirement on itself, on what follows from it, or in a circle. */
  function canRequire(plan, holderId, targetId, need) {
    const h = holder(plan, holderId), t = holder(plan, targetId);
    if (!h || !t || holderId === targetId || t.final) return false;   // a final conclusion is not something to wait on
    if (plan.nodes[targetId] ? !NEEDS.includes(need) : need !== 'done') return false;
    if (plan.nodes[holderId] && reachable(plan, holderId).has(targetId)) return false;
    if ((h.requires || []).some((r) => r.id === targetId)) return false;
    const seen = new Set(), stack = [targetId]; // does the target already wait on the holder?
    while (stack.length) {
      const k = stack.pop();
      if (k === holderId) return false;
      if (seen.has(k)) continue;
      seen.add(k);
      const x = holder(plan, k);
      if (x) for (const r of x.requires || []) stack.push(r.id);
    }
    return true;
  }

  function addRequirement(plan, holderId, targetId, need) {
    if (!canRequire(plan, holderId, targetId, need)) return false;
    holder(plan, holderId).requires.push({ id: targetId, need });
    return true;
  }

  function dropRequirementsOn(plan, ids) {
    const gone = (r) => ids.has(r.id);
    for (const n of Object.values(plan.nodes)) n.requires = n.requires.filter((r) => !gone(r));
    for (const e of plan.events) e.requires = e.requires.filter((r) => !gone(r));
  }

  /* ---------- events: tasks, writing, talks… on the plan's calendar ---------- */
  function makeEvent(id) {
    return { id, kind: 'task', title: '', start: '', end: '', done: false, milestone: false, notes: '', requires: [] };
  }

  function addEvent(plan, o) {
    const e = Object.assign(makeEvent(rid('e')), o || {});
    plan.events.push(e);
    return e;
  }

  function removeEvent(plan, id) {
    plan.events = plan.events.filter((e) => e.id !== id);
    dropRequirementsOn(plan, new Set([id]));
  }

  /* ---------- final conclusions ----------
   * A hypothesis at the end of a branch can become a final conclusion: the
   * pathway ends there with an answer to the research question. It keeps its
   * place in the tree (parent and branch) and its text is `conclusion`; its
   * hypothesis, test and result are kept, hidden, for turning it back. It has
   * no follow-ups, no test and no dates, and nothing can wait on it. */
  const FINAL_ICON = '■';
  const FINAL_LABEL = { path: 'Reached', pending: 'Pending', off: 'Not reached' };   // pending: reached if the results on the way lead here
  /* Why a hypothesis cannot become a final conclusion, or '' if it can. */
  function whyNotFinal(plan, id) {
    const n = plan.nodes[id];
    if (!n || n.final) return 'not a hypothesis';
    if (descendants(plan, id).length) return 'it has follow-ups: a final conclusion ends the pathway';
    if (Object.values(plan.nodes).some((k) => k.links.some((l) => l.from === id))) return 'another hypothesis follows from it';
    if (Object.values(plan.nodes).some((k) => k.requires.some((r) => r.id === id)) || (plan.events || []).some((e) => e.requires.some((r) => r.id === id))) return 'another hypothesis or an event requires it (remove that requirement first)';
    return '';
  }
  /* Turns a hypothesis into a final conclusion (its conclusion, or else its
   * hypothesis, becomes the text) or back. Returns false when it cannot. */
  function setFinal(plan, id, on) {
    const n = plan.nodes[id];
    if (!n) return false;
    if (on) {
      if (whyNotFinal(plan, id)) return false;
      n.final = true; n.conclusionBox = false; n.collapsed = false;
      if (!n.conclusion.trim()) n.conclusion = n.hypothesis;
      return true;
    }
    if (!n.final) return false;
    n.final = false;
    if (n.conclusion === n.hypothesis) n.conclusion = '';   // it was only the hypothesis, copied
    return true;
  }
  const finals = (plan, idx) => idx.order.map((id) => plan.nodes[id]).filter((n) => n.final);

  /* What a question's tree has found so far, for the recap at its end: the
   * hypotheses with a result, in tree order, and how many are tested out of
   * those not abandoned; and the final conclusions the results have reached
   * (`answers`). */
  function recap(plan, rqId, idx) {
    idx = idx || index(plan);
    const all = idx.order.filter((id) => idx.rq[id] === rqId).map((id) => plan.nodes[id]);
    const ns = all.filter((n) => !n.final), memo = {};
    const found = ns.filter((n) => n.outcome);
    const answers = all.filter((n) => n.final && pathState(plan, n, memo) === 'path');
    return { total: ns.filter((n) => n.status !== 'abandoned').length, tested: found.length, found, answers };
  }

  /* Takes a hypothesis's test or an event off the calendar: its dates go,
   * the hypothesis or event stays. Returns false if it had no dates. */
  function clearDates(plan, id) {
    const n = plan.nodes[id], t = n ? n.test : eventOf(plan, id);
    if (!t || (!t.start && !t.end)) return false;
    t.start = ''; t.end = '';
    return true;
  }

  /* The dates a hypothesis or event covers on the calendar: [start, end]
   * (days, YYYY-MM-DD), or null. One date alone is a one-day item. */
  function span(item) {
    const t = item.test || item;
    const a = t.start || t.end, b = t.end || t.start;
    if (!a) return null;
    return a <= b ? [a, b] : [b, a];
  }

  /* ---------- images (plots attached as evidence) ----------
   * Kept outside the plan, by id, so the undo history does not copy them
   * at every step; written into the file by serialize(). */
  const ASSETS = new Map();
  function putAsset(dataUrl) {
    for (const [id, v] of ASSETS) if (v === dataUrl) return id;
    const id = rid('img');
    ASSETS.set(id, dataUrl);
    return id;
  }
  const asset = (id) => ASSETS.get(id) || null;
  function assetIds(plan) {
    const ids = new Set();
    const scan = (nodes) => { for (const n of Object.values(nodes || {})) for (const e of n.evidence || []) if (e.image) ids.add(e.image); };
    scan(plan.nodes);
    for (const sn of plan.snapshots || []) scan(sn.data && sn.data.nodes);
    return ids;
  }
  const isImage = (v) => typeof v === 'string' && /^data:image\/(png|jpe?g|gif|webp|svg\+xml)[;,]/i.test(v);

  /* ---------- copy and paste ----------
   * A clip: a hypothesis with everything below it, or a research question
   * with its whole tree. Pasted as new hypotheses, with new ids. */
  const CLIP = 'research-tree-clip';
  function copyClip(plan, id) {
    const q = question(plan, id);
    const roots = q ? Object.values(plan.nodes).filter((n) => !n.parentId && n.rq === id).map((n) => n.id)
      : plan.nodes[id] ? [id] : [];
    if (!q && !roots.length) return null;
    const nodes = {}, images = {};
    for (const r of roots) for (const k of [r, ...descendants(plan, r)]) {
      const c = clone(plan.nodes[k]);
      delete c.comments;
      nodes[k] = c;
      for (const e of c.evidence) if (e.image && asset(e.image)) images[e.image] = asset(e.image);
    }
    return { format: CLIP, version: VERSION, question: q ? { text: q.text } : null, roots, nodes, assets: images };
  }

  function readClip(text) {
    try {
      const c = typeof text === 'string' ? JSON.parse(text) : text;
      return c && c.format === CLIP && c.nodes && Array.isArray(c.roots) ? c : null;
    } catch (e) { return null; }
  }

  /* Pastes a clip as follow-ups of `parentId` on `branch`, or as first-level
   * hypotheses of question `rq`, or (newQuestion) as a new research question.
   * Links and requirements inside the clip follow the copies; those to
   * hypotheses outside it are kept when they exist in this plan. Returns the
   * new top ids and the new question, if any. */
  function pasteClip(plan, clip, target) {
    let rq = target.rq, newQ = null;
    if (target.newQuestion) { newQ = addQuestion(plan); newQ.text = clip.question ? clip.question.text : ''; rq = newQ.id; }
    if (target.parentId && (!plan.nodes[target.parentId] || plan.nodes[target.parentId].final || !OUTCOMES.includes(target.branch))) return null;
    for (const [id, v] of Object.entries(clip.assets || {})) if (isImage(v) && !ASSETS.has(id)) ASSETS.set(id, v);
    const src = normNodes(clip.nodes, now(), plan.questions).nodes;
    const map = {};
    Object.values(src).sort((a, b) => a.seq - b.seq).forEach((n) => {
      const seq = ++plan.seq;
      map[n.id] = 'h' + seq + '-' + Math.random().toString(36).slice(2, 6);
    });
    const tops = [];
    for (const n of Object.values(src).sort((a, b) => a.seq - b.seq)) {
      const c = clone(n);
      c.id = map[n.id];
      c.seq = Number(c.id.slice(1).split('-')[0]);
      c.createdAt = now(); c.comments = []; c.collapsed = false;
      if (clip.roots.includes(n.id) || !map[n.parentId]) {
        c.parentId = target.parentId || null; c.branch = target.parentId ? target.branch : null;
        c.rq = target.parentId ? null : (question(plan, rq) ? rq : plan.questions[0].id);
        tops.push(c.id);
      } else c.parentId = map[n.parentId];
      const keep = (id) => map[id] || (plan.nodes[id] || eventOf(plan, id) ? id : null);
      c.links = c.links.map((l) => ({ from: keep(l.from), branch: l.branch })).filter((l) => l.from && l.from !== c.id);
      c.requires = c.requires.map((r) => ({ id: keep(r.id), need: r.need })).filter((r) => r.id && r.id !== c.id);
      plan.nodes[c.id] = c;
    }
    // whatever a link or requirement made impossible (a loop) goes
    for (const id of Object.values(map)) {
      const c = plan.nodes[id];
      c.links = c.links.filter((l) => !reachable(plan, id).has(l.from));
      const reqs = c.requires; c.requires = [];
      for (const r of reqs) if (canRequire(plan, id, r.id, r.need)) c.requires.push(r);
    }
    return { tops, question: newQ };
  }

  /* Deletes a node and its main-parent subtree. A hypothesis in that subtree
   * that is also linked from outside it survives: the link becomes its main
   * parent. Returns how many hypotheses were deleted. */
  function removeNode(plan, id) {
    const doomed = new Set([id, ...descendants(plan, id)]);
    for (let changed = true; changed;) {
      changed = false;
      for (const k of doomed) {
        if (k === id) continue;
        const n = plan.nodes[k];
        const i = n.links.findIndex((l) => plan.nodes[l.from] && !doomed.has(l.from));
        if (i < 0) continue;
        const l = n.links.splice(i, 1)[0];
        n.parentId = l.from; n.branch = l.branch;
        doomed.delete(k);
        for (const d of descendants(plan, k)) doomed.delete(d);
        changed = true;
        break;
      }
    }
    for (const k of doomed) delete plan.nodes[k];
    for (const n of Object.values(plan.nodes)) n.links = n.links.filter((l) => plan.nodes[l.from]);
    dropRequirementsOn(plan, doomed);
    return doomed.size;
  }

  /* Children sorted by outcome slot, then creation order; labels by path:
   * H1 → H1.1 (if supported), H1.2 (if refuted), H1.3 (if inconclusive);
   * two follow-ups on the same outcome get letters: H1.2a, H1.2b.
   * Each research question is numbered from H1; the hypotheses of the second
   * question and after carry its number: Q2·H1.1. `label` is the number
   * (1.2a), `tag(id, 'H'|'T'|'C')` the full label (Q2·H1.2a).
   * `order` lists the ids depth first, for sorting lists the way the tree reads. */
  function index(plan) {
    const kids = new Map();
    const roots = [];
    for (const n of Object.values(plan.nodes)) {
      if (n.parentId && plan.nodes[n.parentId]) { if (!kids.has(n.parentId)) kids.set(n.parentId, []); kids.get(n.parentId).push(n); }
      else roots.push(n);
    }
    const qs = plan.questions && plan.questions.length ? plan.questions : [{ id: null }];
    const qpos = (n) => Math.max(0, qs.findIndex((q) => q.id === n.rq));
    roots.sort((a, b) => (qpos(a) - qpos(b)) || (a.seq - b.seq));
    for (const arr of kids.values()) arr.sort((a, b) => (SLOT[a.branch] - SLOT[b.branch]) || (a.seq - b.seq));
    const label = {}, depth = {}, order = [], pre = {}, rq = {};
    let prefix = '', qid = null;
    const assign = (n, num, d) => {
      label[n.id] = num; depth[n.id] = d; order.push(n.id); pre[n.id] = prefix; rq[n.id] = qid;
      const arr = kids.get(n.id) || [];
      const count = {}, seen = {};
      arr.forEach((k) => { count[k.branch] = (count[k.branch] || 0) + 1; });
      arr.forEach((k) => {
        const i = seen[k.branch] = (seen[k.branch] || 0) + 1;
        const letter = count[k.branch] > 1 ? String.fromCharCode(96 + i) : '';
        assign(k, num + '.' + SLOT[k.branch] + letter, d + 1);
      });
    };
    const byQ = new Map(qs.map((q) => [q.id, []]));
    for (const r of roots) byQ.get(qs[qpos(r)].id).push(r);
    qs.forEach((q, qi) => {
      prefix = qi ? `Q${qi + 1}·` : ''; qid = q.id;
      byQ.get(q.id).forEach((r, i) => assign(r, String(i + 1), 1));
    });
    const pos = {};
    order.forEach((id, i) => { pos[id] = i; });
    const tag = (id, letter) => (label[id] == null ? '?' : pre[id] + (letter || 'H') + label[id]);
    return { roots, rootsOf: (q) => byQ.get(q) || [], children: (id) => kids.get(id) || [], label, tag, rq, depth, order, pos };
  }

  /* 'path': the results lead here. 'pending': a parent is not tested yet.
   * 'off': every way here went the other way or was abandoned. With several
   * parents, the best of them counts. Pass the same `memo` for a whole render. */
  const RANK = { off: 0, pending: 1, path: 2 };
  function pathState(plan, n, memo) {
    memo = memo || {};
    if (memo[n.id]) return memo[n.id];
    memo[n.id] = 'off';
    const ps = parentsOf(plan, n);
    if (!ps.length) return (memo[n.id] = 'path');
    let best = 'off';
    for (const r of ps) {
      const p = plan.nodes[r.from];
      let s;
      if (p.status === 'abandoned') s = 'off';
      else {
        const up = pathState(plan, p, memo);
        if (up === 'off') s = 'off';
        else if (!p.outcome) s = 'pending';
        else if (p.outcome !== r.branch) s = 'off';
        else s = up;
      }
      if (RANK[s] > RANK[best]) best = s;
    }
    return (memo[n.id] = best);
  }

  /* The colour key of a node. */
  function visual(n) {
    if (n.status === 'abandoned') return 'abandoned';
    if (n.outcome) return n.outcome;
    if (n.status === 'running' || n.status === 'done') return 'running';
    return 'planned';
  }

  function badge(n) {
    if (n.status === 'abandoned') return 'Abandoned';
    if (n.outcome) return OUTCOME_LABEL[n.outcome];
    if (n.status === 'done') return 'Needs outcome';
    return STATUS_LABEL[n.status];
  }

  function setStatus(n, s) {
    if (!STATUSES.includes(s)) return;
    n.status = s;
    if (s !== 'done') { n.outcome = null; n.concludedAt = null; }
  }

  function setOutcome(n, o) {
    if (n.outcome === o) { n.outcome = null; n.concludedAt = null; return; }
    if (!OUTCOMES.includes(o)) return;
    n.outcome = o; n.status = 'done'; n.concludedAt = now();
  }

  function lock(n) { n.test.lockedAt = now(); }

  function amend(n, reason) {
    const t = n.test;
    t.amendments.push({
      at: now(), reason,
      previous: { method: t.method, prediction: t.prediction, supportedIf: t.supportedIf, refutedIf: t.refutedIf, estimate: t.estimate, confidence: n.confidence, lockedAt: t.lockedAt },
    });
    t.lockedAt = null;
  }

  function stats(plan) {
    const s = { total: 0, planned: 0, running: 0, supported: 0, refuted: 0, inconclusive: 0, abandoned: 0, tested: 0 };
    for (const n of Object.values(plan.nodes)) { if (n.final) { s.finals = (s.finals || 0) + 1; continue; } s.total++; s[visual(n)]++; if (n.outcome) s.tested++; }
    return s;
  }

  /* ---------- comments ---------- */
  function addComment(list, author, text) {
    const c = { id: rid('c'), author, at: now(), text, resolved: false };
    list.push(c);
    return c;
  }

  /* Open comments across the plan, in tree order: [{node|null, comment}]. */
  function openComments(plan) {
    const idx = index(plan), out = [];
    for (const c of plan.comments) if (!c.resolved) out.push({ node: null, comment: c });
    for (const id of idx.order) for (const c of plan.nodes[id].comments) if (!c.resolved) out.push({ node: plan.nodes[id], comment: c });
    return out;
  }

  /* ---------- snapshots: the plan as it was, to compare with now ---------- */
  function takeSnapshot(plan, name) {
    const nodes = {};
    for (const n of Object.values(plan.nodes)) {
      const c = clone(n);
      delete c.comments; delete c.collapsed; delete c.conclusionBox;
      nodes[n.id] = c;
    }
    const s = { id: rid('s'), name, at: now(), data: { title: plan.title, questions: clone(plan.questions), context: plan.context, nodes } };
    plan.snapshots.push(s);
    return s;
  }

  const COMPARED = [
    ['hypothesis', 'Hypothesis'], ['confidence', 'Confidence'],
    ['test.method', 'Method'], ['test.prediction', 'Prediction'],
    ['test.supportedIf', 'Supported if'], ['test.refutedIf', 'Refuted if'], ['test.estimate', 'Estimate'],
    ['test.start', 'Planned start'], ['test.end', 'Planned end'],
    ['conclusion', 'Conclusion'], ['final', 'Final conclusion'],
  ];
  const field = (n, path) => { const [a, b] = path.split('.'); const v = b ? n[a] && n[a][b] : n[a]; return v == null ? '' : v; };

  function compare(plan, snap) {
    const old = snap.data;
    const cur = index(plan), was = index({ nodes: old.nodes, questions: old.questions });
    const added = [], removed = [], changed = [], results = [], moved = [];
    for (const id of cur.order) {
      const n = plan.nodes[id], o = old.nodes[id];
      if (!o) { added.push(n); continue; }
      const fields = COMPARED
        .filter(([f]) => String(field(o, f)) !== String(field(n, f)))
        .map(([f, label]) => ({ f, label, before: field(o, f), after: field(n, f) }));
      if (fields.length) changed.push({ n, o, fields });
      if (visual(o) !== visual(n)) results.push({ n, o, before: visual(o), after: visual(n) });
      if (o.parentId !== n.parentId || o.branch !== n.branch || (!n.parentId && o.rq !== n.rq)) moved.push({ n, o });
    }
    for (const id of was.order) if (!plan.nodes[id]) removed.push(old.nodes[id]);
    const meta = ['title', 'context']
      .filter((k) => (old[k] || '') !== (plan[k] || ''))
      .map((k) => ({ f: k, before: old[k] || '', after: plan[k] || '' }));
    // research questions, matched by id
    const oldQ = old.questions || [];
    const qname = (list, id) => (list.length < 2 ? 'research question' : 'research question ' + (list.findIndex((q) => q.id === id) + 1));
    for (const q of plan.questions) {
      const o = oldQ.find((x) => x.id === q.id);
      if (!o) meta.push({ f: qname(plan.questions, q.id) + ' (added)', before: '', after: q.text });
      else if (o.text !== q.text) meta.push({ f: qname(plan.questions, q.id), before: o.text, after: q.text });
    }
    for (const o of oldQ) if (!question(plan, o.id)) meta.push({ f: qname(oldQ, o.id) + ' (removed)', before: o.text, after: '' });
    const where = (ix, list, n) => (n.parentId ? `${ix.tag(n.parentId)} if ${n.branch}` : (list.length < 2 ? 'the research question' : 'RQ' + (Math.max(0, list.findIndex((q) => q.id === n.rq)) + 1)));
    return {
      snap, added, removed, changed, results, moved, meta, label: cur.label, oldLabel: was.label, tag: cur.tag, oldTag: was.tag,
      whereNow: (n) => where(cur, plan.questions, n), whereWas: (n) => where(was, oldQ, n),
    };
  }

  /* ---------- reading files ---------- */
  function normComments(list) {
    return Array.isArray(list) ? list.filter((c) => c && typeof c.text === 'string').map((c) => ({
      id: typeof c.id === 'string' ? c.id : rid('c'), author: str(c.author) || 'Someone',
      at: typeof c.at === 'string' ? c.at : now(), text: c.text, resolved: !!c.resolved,
    })) : [];
  }

  function normNode(id, r, fallbackDate) {
    const n = makeNode(id, r.parentId || null, OUTCOMES.includes(r.branch) ? r.branch : null, Number(r.seq) || 0);
    n.rq = typeof r.rq === 'string' ? r.rq : null;
    n.hypothesis = str(r.hypothesis);
    const c = Number(r.confidence);
    n.confidence = r.confidence == null || r.confidence === '' || isNaN(c) ? null : Math.max(0, Math.min(100, Math.round(c)));
    const t = Object.assign(emptyTest(), r.test && typeof r.test === 'object' ? r.test : {});
    for (const k of ['method', 'prediction', 'supportedIf', 'refutedIf', 'estimate']) t[k] = str(t[k]);
    t.start = day(t.start); t.end = day(t.end);
    t.lockedAt = typeof t.lockedAt === 'string' ? t.lockedAt : null;
    if (!Array.isArray(t.amendments)) t.amendments = [];
    n.test = t;
    n.status = STATUSES.includes(r.status) ? r.status : 'planned';
    n.outcome = OUTCOMES.includes(r.outcome) ? r.outcome : null;
    if (n.outcome) n.status = 'done';
    n.conclusion = str(r.conclusion);
    n.concludedAt = typeof r.concludedAt === 'string' ? r.concludedAt : null;
    n.evidence = Array.isArray(r.evidence) ? r.evidence.map((e) => {
      const item = { label: str(e && e.label), url: str(e && e.url), image: e && typeof e.image === 'string' && e.image ? e.image : null };
      // sync build: images pasted in 0.4.0+local builds were stored as a data URL in `url`; keep them as plots
      if (!item.image && isImage(item.url)) { item.image = putAsset(item.url); item.url = ''; }
      return item;
    }) : [];
    n.milestone = !!r.milestone;
    n.requires = normReqs(r.requires);
    n.notes = str(r.notes);
    n.comments = normComments(r.comments);
    n.collapsed = !!r.collapsed;
    n.conclusionBox = !!r.conclusionBox; // the conclusion drawn as its own box between this and its follow-ups
    n.final = !!r.final;                 // a final conclusion: the pathway ends here
    if (n.final) n.conclusionBox = false;
    n.createdAt = typeof r.createdAt === 'string' ? r.createdAt : fallbackDate;
    n.links = Array.isArray(r.links)
      ? r.links.filter((l) => l && typeof l.from === 'string' && OUTCOMES.includes(l.branch)).map((l) => ({ from: l.from, branch: l.branch }))
      : [];
    return n;
  }

  const normReqs = (list) => (Array.isArray(list) ? list : [])
    .filter((x) => x && typeof x.id === 'string' && NEEDS.includes(x.need))
    .map((x) => ({ id: x.id, need: x.need }));

  function normEvents(list) {
    const seen = new Set();
    return (Array.isArray(list) ? list : []).filter((e) => e && typeof e === 'object').map((r) => {
      let id = typeof r.id === 'string' && r.id ? r.id : rid('e');
      if (seen.has(id)) id = rid('e');
      seen.add(id);
      const e = makeEvent(id);
      e.kind = EVENT_KINDS.includes(r.kind) ? r.kind : 'other';
      e.title = str(r.title); e.notes = str(r.notes);
      e.start = day(r.start); e.end = day(r.end);
      e.done = !!r.done; e.milestone = !!r.milestone;
      e.requires = normReqs(r.requires);
      return e;
    });
  }

  /* Requirements that point nowhere, at themselves, or in a circle go. */
  function repairReqs(plan) {
    for (const h of [...Object.values(plan.nodes), ...plan.events]) {
      const keep = h.requires; h.requires = [];
      for (const r of keep) {
        const need = plan.nodes[r.id] ? r.need : 'done';
        if (canRequire(plan, h.id, r.id, need)) h.requires.push({ id: r.id, need });
      }
    }
  }

  /* Questions from a file: `questions` (version 3) or `question` (1 and 2). */
  function normQuestions(raw) {
    const seen = new Set(), out = [];
    const list = Array.isArray(raw.questions) ? raw.questions : [{ id: 'q1', text: str(raw.question) }];
    for (const q of list) {
      if (!q || typeof q !== 'object') continue;
      let id = typeof q.id === 'string' && q.id ? q.id : rid('q');
      if (seen.has(id)) id = rid('q');
      seen.add(id);
      out.push({ id, text: str(q.text) });
    }
    return out.length ? out : [{ id: 'q1', text: '' }];
  }

  /* Fills what is missing and repairs broken parents, loops and links.
   * First-level hypotheses with no known question go to the first one. */
  function normNodes(src, fallbackDate, questions) {
    const nodes = {};
    let maxSeq = 0;
    for (const id of Object.keys(src && typeof src === 'object' ? src : {})) {
      nodes[id] = normNode(id, src[id] || {}, fallbackDate);
      maxSeq = Math.max(maxSeq, nodes[id].seq);
    }
    const all = Object.values(nodes);
    for (const n of all) {
      if (n.parentId && !nodes[n.parentId]) n.parentId = null;
      if (!n.parentId) n.branch = null;
      else if (!n.branch) n.branch = 'supported';
      if (!n.seq) n.seq = ++maxSeq;
    }
    for (const n of all) { // loops through main parents
      const seen = new Set([n.id]);
      for (let c = n; c.parentId; c = nodes[c.parentId]) {
        if (seen.has(c.parentId)) { c.parentId = null; c.branch = null; break; }
        seen.add(c.parentId);
      }
    }
    const qids = (questions || []).map((q) => q.id);
    for (const n of all) {
      if (n.parentId) n.rq = null;
      else if (!qids.includes(n.rq)) n.rq = qids[0] || null;
    }
    const view = { nodes };
    for (const n of all) {
      const keep = n.links;
      n.links = [];
      for (const l of keep) {
        if (!nodes[l.from] || l.from === n.id) continue;
        if (l.from === n.parentId && l.branch === n.branch) continue;
        if (n.links.some((x) => x.from === l.from && x.branch === l.branch)) continue;
        n.links.push(l);
        if (reachable(view, n.id).has(l.from)) n.links.pop(); // would make a loop
      }
    }
    return { nodes, maxSeq };
  }

  function normalize(raw) {
    if (!raw || typeof raw !== 'object') throw new Error('this is not a research plan file');
    if (raw.format !== FORMAT) throw new Error('this file is not a Research Tree plan');
    if (Number(raw.version) > VERSION) throw new Error('this plan was saved by a newer version of Research Tree');
    const p = newPlan();
    for (const k of ['title', 'context', 'createdAt', 'updatedAt']) if (typeof raw[k] === 'string') p[k] = raw[k];
    p.questions = normQuestions(raw);
    p.font = FONTS.includes(raw.font) ? raw.font : 'serif';
    p.direction = DIRECTIONS.includes(raw.direction) ? raw.direction : 'lr';
    const { nodes, maxSeq } = normNodes(raw.nodes, p.createdAt, p.questions);
    p.nodes = nodes;
    p.events = normEvents(raw.events);
    repairReqs(p);
    if (raw.assets && typeof raw.assets === 'object') for (const [id, v] of Object.entries(raw.assets)) if (isImage(v)) ASSETS.set(id, v);
    p.seq = Math.max(maxSeq, Number(raw.seq) || 0);
    p.comments = normComments(raw.comments);
    p.snapshots = Array.isArray(raw.snapshots) ? raw.snapshots.filter((s) => s && s.data).map((s) => {
      const d = s.data;
      const questions = normQuestions(d);
      if (!Array.isArray(d.questions)) questions[0].id = p.questions[0].id; // older files: the one question is the first one now
      const nodes = normNodes(d.nodes, p.createdAt, questions).nodes;
      for (const n of Object.values(nodes)) { delete n.comments; delete n.collapsed; delete n.conclusionBox; } // as takeSnapshot stores them
      return {
        id: typeof s.id === 'string' ? s.id : rid('s'), name: str(s.name) || 'Snapshot', at: typeof s.at === 'string' ? s.at : p.createdAt,
        data: { title: str(d.title), questions, context: str(d.context), nodes },
      };
    }) : [];
    return p;
  }

  /* The file text: indented JSON, hypotheses in creation order, so two
   * versions of a plan compare line by line (git, diff tools). */
  function serialize(plan) {
    const nodes = {};
    Object.values(plan.nodes).sort((a, b) => a.seq - b.seq).forEach((n) => { nodes[n.id] = n; });
    const assets = {};
    for (const id of assetIds(plan)) if (asset(id)) assets[id] = asset(id);
    return JSON.stringify(Object.assign({}, plan, { nodes }, Object.keys(assets).length ? { assets } : {}), null, 2) + '\n';
  }

  /* A shared page carries the plan in <script type="application/json"
   * id="research-tree-plan">, with "<" escaped so the page cannot be broken. */
  const PAGE_RE = /<script[^>]*\bid=["']research-tree-plan["'][^>]*>([\s\S]*?)<\/script>/i;
  function pagePayload(plan) { return serialize(plan).replace(/</g, '\\u003c'); }

  /* Reads a plan from file text: a .research.json file or a shared page. */
  function parseText(text) {
    text = String(text || '').replace(/^﻿/, '');
    if (/^\s*</.test(text)) {
      const m = text.match(PAGE_RE);
      if (!m) throw new Error('this page does not contain a Research Tree plan');
      text = m[1];
    }
    let raw;
    try { raw = JSON.parse(text); } catch (e) { throw new Error('the file is damaged or is not a plan (it is not valid JSON)'); }
    return normalize(raw);
  }

  /* Small helpers shared by the views. */
  const util = {
    esc: (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    clamp: (v, a, b) => Math.max(a, Math.min(b, v)),
    /* "Sep 12 – 26, 2026" (in the reader's language) from two days (YYYY-MM-DD). */
    dayRange(sp) {
      const [a, b] = sp, d = (x) => new Date(x + 'T00:00:00Z');
      const f = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
      if (a === b) return f.format(d(a));
      return f.formatRange ? f.formatRange(d(a), d(b)) : `${f.format(d(a))} – ${f.format(d(b))}`;
    },
    date(iso, withTime) {
      if (!iso) return '';
      const d = new Date(iso);
      if (isNaN(d)) return '';
      const o = { year: 'numeric', month: 'short', day: 'numeric' };
      if (withTime) { o.hour = '2-digit'; o.minute = '2-digit'; }
      return d.toLocaleString(undefined, o);
    },
  };

  RT.util = util;
  RT.model = {
    FORMAT, VERSION, FONTS, FONT_STACK, fontOf, DIRECTIONS, DIRECTION_LABEL, directionOf, OUTCOMES, SLOT, OUTCOME_LABEL, STATUSES, STATUS_LABEL, ICON,
    question, rqOf, addQuestion, removeQuestion, rqLabel,
    newPlan, addHypothesis, removeNode, descendants, index, pathState, visual, badge,
    parentsOf, edgesOut, reachable, canLink, addLink, setBranch,
    EVENT_KINDS, EVENT_LABEL, NEEDS, NEED_LABEL, day, eventOf, holder, reqState, reqSummary, canRequire, addRequirement,
    addEvent, removeEvent, clearDates, recap, FINAL_ICON, FINAL_LABEL, whyNotFinal, setFinal, finals, span, putAsset, asset, assetIds, isImage, CLIP, copyClip, readClip, pasteClip,
    setStatus, setOutcome, lock, amend, stats,
    addComment, openComments, takeSnapshot, compare,
    normalize, serialize, parseText, pagePayload,
  };
})(window.RT);
