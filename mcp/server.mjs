#!/usr/bin/env node
/* Research Tree MCP server.
 *
 * Lets an MCP client (Claude Code, Codex) read and edit Research Tree plans,
 * so an agent can see which hypotheses are open, run the experiments they
 * call for, and record the outcome back into the plan. Plans live on the
 * Research Tree server that rt.py starts; local *.research.json files work
 * too, by path.
 *
 * The plan model is the app's own app/js/model.js (Research Tree,
 * github.com/Andersyes/Research-plan-maker, GPL-3.0), copied into vendor/,
 * so plans are read, repaired, numbered and written exactly as the app does
 * it. Local file writes are atomic (temp file + rename); server saves name
 * the version they started from and are redone if a browser saved first.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SERVER = 'http://127.0.0.1:8797/research-tree/';

/* ---------- the upstream model ---------- */
const sandbox = { window: {}, console };
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(HERE, 'vendor', 'model.js'), 'utf8'), sandbox, { filename: 'model.js' });
const M = sandbox.window.RT.model;

const TEST_FIELDS = ['method', 'prediction', 'supportedIf', 'refutedIf', 'estimate'];

/* ---------- files ----------
 * The library: every research is one plan file directly in LIBRARY
 * (LIBRARY/<research>.research.json). Plan files one folder down are found
 * too. A plan is named by its file name without .research.json, by
 * folder/name, or by a path. */
const LIBRARY = path.resolve(process.env.RESEARCH_TREE_HOME || path.join(os.homedir(), 'ResearchTree', 'files'));
const PLAN_EXT = '.research.json';

/* ---------- the sync server ----------
 * By default a plan name means the plan on the Research Tree server started
 * by rt.py (http://127.0.0.1:8797/research-tree/): the same copy every
 * browser shows. RESEARCH_TREE_SERVER points elsewhere; "off" works on local
 * files only. Paths still mean local files. Credentials for a server behind
 * basic auth come from RESEARCH_TREE_AUTH ("user:password") or the JSON file
 * RESEARCH_TREE_AUTH_FILE ({user, password}). */
const SERVER_ENV = (process.env.RESEARCH_TREE_SERVER || '').trim();
const SERVER = /^(off|none|0)$/i.test(SERVER_ENV) ? null : (SERVER_ENV || DEFAULT_SERVER).replace(/\/?$/, '/');
const APP_URL = SERVER || DEFAULT_SERVER;
function authHeader() {
  let pair = process.env.RESEARCH_TREE_AUTH || '';
  if (!pair && process.env.RESEARCH_TREE_AUTH_FILE) {
    const c = JSON.parse(fs.readFileSync(process.env.RESEARCH_TREE_AUTH_FILE, 'utf8'));
    pair = `${c.user}:${c.password}`;
  }
  return pair ? { Authorization: 'Basic ' + Buffer.from(pair).toString('base64') } : {};
}
const planURL = (name, tail) => new URL('api/plans/' + encodeURIComponent(name) + (tail || ''), SERVER).href;

async function api(url, opts) {
  let res;
  try { res = await fetch(url, { ...opts, headers: { ...authHeader(), ...((opts && opts.headers) || {}) }, signal: AbortSignal.timeout(20000) }); }
  catch (e) { throw new Error(`The Research Tree server ${SERVER} could not be reached (${e.cause ? e.cause.message : e.message}). Start it with \`python rt.py\` in the Research Tree folder, and keep that window open.`); }
  if (res.status === 401) throw new Error('The server refused the credentials (401). Check RESEARCH_TREE_AUTH_FILE.');
  return res;
}
async function serverList() {
  const r = await api(new URL('api/plans', SERVER).href);
  if (!r.ok) throw new Error(`Server list failed: ${r.status}`);
  return r.json();
}
async function serverGet(name) {
  const r = await api(planURL(name));
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`Server read failed: ${r.status} ${await r.text()}`);
  return { text: await r.text(), version: Number(r.headers.get('X-RT-Version')) };
}
/* Saves over version `from` (null: create). Returns the new version, or null on a version conflict. */
async function serverPut(name, text, from) {
  const headers = { 'Content-Type': 'application/json', ...(from == null ? { 'If-None-Match': '*' } : { 'If-Match': `"${from}"` }) };
  const r = await api(planURL(name), { method: 'PUT', headers, body: text });
  if (r.status === 412) return null;
  if (!r.ok) throw new Error(`Server save failed: ${r.status} ${await r.text()}`);
  return Number((await r.json()).version);
}

/* The plan the last call used: {kind: 'server', name} or {kind: 'file', abs}. */
let lastTarget = process.env.RESEARCH_TREE_FILE ? { kind: 'file', abs: path.resolve(process.env.RESEARCH_TREE_FILE) } : null;
const label = (t) => (t.kind === 'server' ? `server plan "${t.name}"` : t.abs);

const isPlan = (f) => f.isFile() && f.name.toLowerCase().endsWith(PLAN_EXT);
const stem = (abs) => path.basename(abs).slice(0, -PLAN_EXT.length);

/* Every plan file in the library: [{name, abs}], name = file name without
 * .research.json, prefixed with its folder when it sits in one. */
function libraryPlans() {
  if (!fs.existsSync(LIBRARY)) return [];
  const out = [];
  for (const d of fs.readdirSync(LIBRARY, { withFileTypes: true })) {
    if (isPlan(d)) out.push({ name: stem(d.name), abs: path.join(LIBRARY, d.name) });
    else if (d.isDirectory()) {
      const dir = path.join(LIBRARY, d.name);
      for (const f of fs.readdirSync(dir, { withFileTypes: true })) if (isPlan(f)) out.push({ name: d.name + '/' + stem(f.name), abs: path.join(dir, f.name) });
    }
  }
  return out;
}

const known = () => {
  const list = libraryPlans();
  return list.length ? 'Plans in the library: ' + list.map((p) => p.name).join(', ') + '.' : `The library ${LIBRARY} has no plans yet.`;
};

/* `file` → a target. With a server, names are server plans and paths are local files. */
async function resolveTarget(ref) {
  if (!ref && lastTarget) return lastTarget;
  if (SERVER) {
    const s = ref ? String(ref).trim() : '';
    if (s && (path.isAbsolute(s) || /[\\/]/.test(s) || /\.json$/i.test(s))) return { kind: 'file', abs: resolveFile(s) };
    const plans = await serverList();
    if (!s) {
      if (plans.length === 1) return { kind: 'server', name: plans[0].name };
      throw new Error('Which plan? Pass `file`. Plans on the server: ' + (plans.map((p) => p.name).join(', ') || '(none)') + '.');
    }
    const hit = plans.find((p) => p.name === s) || plans.find((p) => p.name.toLowerCase() === s.toLowerCase());
    if (hit) return { kind: 'server', name: hit.name };
    throw new Error(`No plan "${s}" on the server. Plans there: ${plans.map((p) => p.name).join(', ') || '(none)'}. A local file needs a path.`);
  }
  return { kind: 'file', abs: resolveFile(ref) };
}

function resolveFile(ref) {
  if (!ref) {
    const list = libraryPlans();
    if (list.length === 1) return list[0].abs;
    throw new Error('Which plan? Pass `file` (a plan name from rt_list, or a path). ' + known());
  }
  const s = String(ref).trim().replace(/\\/g, '/');
  if (path.isAbsolute(s)) return path.resolve(s);
  const list = libraryPlans(), low = s.toLowerCase().replace(/\.research\.json$/, '');
  const exact = list.filter((p) => p.name.toLowerCase() === low);
  if (exact.length === 1) return exact[0].abs;
  const inFolder = list.filter((p) => p.name.toLowerCase().startsWith(low + '/') || p.name.toLowerCase().endsWith('/' + low));
  if (inFolder.length === 1) return inFolder[0].abs;
  if (inFolder.length > 1) throw new Error(`"${s}" matches several plans: ` + inFolder.map((p) => p.name).join(', '));
  if (fs.existsSync(path.resolve(s))) return path.resolve(s);
  throw new Error(`No plan "${s}". ` + known());
}

/* ---------- images as evidence ----------
 * Research Tree 0.6 keeps plots apart from the plan: an evidence item names
 * an image by id (`image`), and the file carries the image data under
 * `assets`. Here they are shown by size, returned as images by rt_image, and
 * local image files can be attached the same way. */
const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const isImageURL = (u) => /^data:image\//i.test(u || '');
/* An evidence item's image as a data URL, or null. */
const img = (e) => (e && e.image && M.asset(e.image)) || (e && isImageURL(e.url) ? e.url : null);
const imageBytes = (u) => { const i = String(u).indexOf(','); return i < 0 ? 0 : Math.floor((u.length - i - 1) * 3 / 4); };
const sizeText = (b) => (b >= 1024 * 1024 ? (b / 1024 / 1024).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB');

function imageFromFile(p) {
  const abs = path.resolve(p);
  const type = IMAGE_TYPES[path.extname(abs).toLowerCase()];
  if (!type) throw new Error(`Not a supported image (png, jpg, webp, gif): ${abs}`);
  if (!fs.existsSync(abs)) throw new Error(`Image not found: ${abs}`);
  const size = fs.statSync(abs).size;
  if (size > MAX_IMAGE_BYTES) throw new Error(`Image is ${sizeText(size)}; the limit is ${sizeText(MAX_IMAGE_BYTES)}. Save a smaller version first: ${abs}`);
  return `data:${type};base64,${fs.readFileSync(abs).toString('base64')}`;
}

/* Evidence items from tool arguments: {label?, url?, imagePath?}. */
function evidenceItems(list) {
  return (list || []).map((e) => {
    if (e.imagePath) return { label: e.label || path.basename(e.imagePath).replace(/\.[^.]+$/, ''), url: '', image: M.putAsset(imageFromFile(e.imagePath)) };
    if (!e.label && !e.url) throw new Error('An evidence item needs a label, a url or an imagePath.');
    return { label: e.label || '', url: e.url || '', image: null };
  });
}

/* The plan file text with image data replaced by a short note. */
const withoutImageData = (text) => text.replace(/"data:image\/([\w+.-]+);base64,([A-Za-z0-9+/=]+)"/g,
  (m, t, b64) => `"data:image/${t};base64,<${sizeText(Math.floor(b64.length * 3 / 4))} omitted; view with rt_image>"`);

/* A file name that works on Windows and elsewhere. */
function safeName(s, what) {
  const t = String(s || '').trim();
  if (!t || /[<>:"/\\|?*\x00-\x1f]/.test(t) || /[. ]$/.test(t)) throw new Error(`Bad ${what} "${s}": avoid < > : " / \\ | ? * and a trailing dot or space.`);
  return t;
}

/* Reads a plan. `abs` is a readable name of where it came from (path or server plan). */
async function load(file) {
  const target = await resolveTarget(file);
  let plan, version = null;
  if (target.kind === 'server') {
    const r = await serverGet(target.name);
    if (!r) throw new Error(`No plan "${target.name}" on the server.`);
    plan = M.parseText(r.text); version = r.version;
  } else {
    if (!fs.existsSync(target.abs)) throw new Error(`Plan file not found: ${target.abs}`);
    plan = M.parseText(fs.readFileSync(target.abs, 'utf8'));
  }
  lastTarget = target;
  return { abs: label(target) + (version ? ` v${version}` : ''), plan, target, version };
}

/* Writes a plan. Returns the new server version, null on a server version
 * conflict, or 0 for a local file. */
async function save(target, plan, version) {
  plan.updatedAt = new Date().toISOString();
  const text = M.serialize(plan);
  if (target.kind === 'server') return serverPut(target.name, text, version);
  const tmp = target.abs + '.saving';
  fs.writeFileSync(tmp, text, 'utf8');
  if (fs.readFileSync(tmp, 'utf8') !== text) { fs.rmSync(tmp, { force: true }); throw new Error('The new version could not be written completely.'); }
  fs.renameSync(tmp, target.abs);
  return 0;
}

/* Read, change, write in one step. `fn` returns the reply text. When the
 * server plan changed in between (someone saved in a browser), the change is
 * made again on the newer version. */
async function edit(file, fn) {
  for (let attempt = 1; attempt <= 8; attempt++) {
    const { plan, target, version } = await load(file);
    const out = fn(plan);
    const v = await save(target, plan, version);
    if (v === null) { await new Promise((r) => setTimeout(r, 50 + Math.random() * 250 * attempt)); continue; }   // someone saved first: redo on their version
    lastTarget = target;
    return out + (target.kind === 'server' ? `\n(saved to ${label(target)}, version ${v})` : `\n(saved ${target.abs})`);
  }
  throw new Error('The plan kept changing on the server while saving; nothing was changed. Try again.');
}

/* ---------- references ---------- */
/* A hypothesis by internal id (h3-ab12) or by the label the app shows
 * (H1.2a, T1.2a, C1.2a, Q2·H1.1; "Q2.H1.1" and "Q2-H1.1" also work). */
function normLabel(s) {
  let t = String(s).trim().toUpperCase().replace(/\s+/g, '');
  let pre = '';
  const q = t.match(/^Q(\d+)[·.\-:_]?(?=[HTC])/);
  if (q) { pre = q[1] === '1' ? '' : `Q${q[1]}·`; t = t.slice(q[0].length); }
  t = t.replace(/^[HTC]/, 'H');
  return pre + 'H' + t.slice(1).toLowerCase();   // letters after the first mark same-outcome siblings: H1.2a.1b
}

function node(plan, ref) {
  if (plan.nodes[ref]) return plan.nodes[ref];
  const idx = M.index(plan), want = normLabel(ref);
  for (const id of idx.order) if (idx.tag(id, 'H') === want) return plan.nodes[id];
  throw new Error(`No hypothesis "${ref}". Use a label such as H1.2 (see rt_read) or an internal id.`);
}

/* A research question by id (q1), label (RQ2) or position (2). */
function questionRef(plan, ref) {
  if (ref == null || ref === '') return plan.questions[0];
  const s = String(ref).trim();
  const byId = plan.questions.find((q) => q.id === s);
  if (byId) return byId;
  const m = s.match(/^(?:RQ|Q)?(\d+)$/i);
  if (m && plan.questions[Number(m[1]) - 1]) return plan.questions[Number(m[1]) - 1];
  throw new Error(`No research question "${ref}". Use RQ1, RQ2… or its id.`);
}

/* ---------- reading ---------- */
const day = (iso) => (iso ? String(iso).slice(0, 10) : '');

function describeNode(plan, idx, n, memo, detail) {
  const tag = idx.tag(n.id, 'H');
  const where = n.parentId ? ` (if ${idx.tag(n.parentId, 'H')} ${n.branch})` : '';
  const state = M.pathState(plan, n, memo);
  const route = state === 'path' ? '' : state === 'pending' ? ' · waiting on parent' : ' · branch not taken';
  const conf = n.confidence == null ? '' : ` · confidence ${n.confidence}%`;
  const ind = '  '.repeat(idx.depth[n.id]);
  const lines = [`${ind}${tag}${where} [${M.badge(n)}${route}${conf}] ${n.hypothesis || '(no hypothesis text)'}   id=${n.id}`];
  const pad = ind + '    ';
  if (detail !== 'brief') {
    const t = n.test;
    const lock = t.lockedAt ? `locked ${day(t.lockedAt)}` : 'not locked';
    const amended = t.amendments.length ? `, amended ${t.amendments.length}×` : '';
    const parts = [['method', t.method], ['prediction', t.prediction], ['supported if', t.supportedIf], ['refuted if', t.refutedIf], ['estimate', t.estimate]]
      .filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`);
    lines.push(`${pad}Test (${lock}${amended})${parts.length ? ': ' + parts.join(' | ') : ': (empty)'}`);
    if (n.conclusion) lines.push(`${pad}Conclusion${n.concludedAt ? ' (' + day(n.concludedAt) + ')' : ''}: ${n.conclusion}`);
    if (n.evidence.length) lines.push(`${pad}Evidence: ` + n.evidence.map((e, i) => `#${i + 1} ` + (img(e)
      ? `${e.label || 'image'} [image, ${sizeText(imageBytes(img(e)))}; view with rt_image]`
      : e.url ? `${e.label || e.url} <${e.url}>` : e.label)).join('; '));
    if (n.notes) lines.push(`${pad}Notes: ${n.notes.replace(/\n/g, ' / ')}`);
    for (const l of n.links) lines.push(`${pad}Also follows: ${idx.tag(l.from, 'H')} if ${l.branch}`);
    for (const c of n.comments) if (!c.resolved) lines.push(`${pad}Comment (${c.author}, ${day(c.at)}): ${c.text}`);
  }
  return lines.join('\n');
}

function outline(plan, abs, detail) {
  const idx = M.index(plan), memo = {}, s = M.stats(plan);
  const out = [
    `Plan: ${plan.title}`,
    `File: ${abs}`,
    `Updated: ${plan.updatedAt}`,
    `Hypotheses: ${s.total} (planned ${s.planned}, running ${s.running}, supported ${s.supported}, refuted ${s.refuted}, inconclusive ${s.inconclusive}, abandoned ${s.abandoned})`,
  ];
  if (plan.context) out.push(`Context: ${plan.context}`);
  for (const c of plan.comments) if (!c.resolved) out.push(`Plan comment (${c.author}, ${day(c.at)}): ${c.text}`);
  for (const q of plan.questions) {
    out.push('', `${M.rqLabel(plan, q.id)} [${q.id}]: ${q.text || '(no question text)'}`);
    const walk = (n) => { out.push(describeNode(plan, idx, n, memo, detail)); for (const k of idx.children(n.id)) walk(k); };
    const roots = idx.rootsOf(q.id);
    if (!roots.length) out.push('  (no hypotheses yet)');
    roots.forEach(walk);
  }
  if (plan.snapshots.length) out.push('', 'Snapshots: ' + plan.snapshots.map((x) => `${x.name} (${day(x.at)})`).join('; '));
  return out.join('\n');
}

/* What can be worked on now: on the path the results lead to, not concluded. */
function nextWork(plan, abs) {
  const idx = M.index(plan), memo = {};
  const groups = { needsOutcome: [], running: [], ready: [], needsTest: [] };
  for (const id of idx.order) {
    const n = plan.nodes[id];
    if (n.status === 'abandoned' || n.outcome || M.pathState(plan, n, memo) !== 'path') continue;
    if (n.status === 'done') groups.needsOutcome.push(n);
    else if (n.status === 'running') groups.running.push(n);
    else if (n.test.lockedAt) groups.ready.push(n);
    else groups.needsTest.push(n);
  }
  const show = (title, list, hint) => (list.length
    ? [`## ${title} — ${hint}`, ...list.map((n) => describeNode(plan, idx, n, memo, 'full').replace(/^\s+/gm, (m) => m.slice(2 * idx.depth[n.id])))].join('\n')
    : `## ${title}: none`);
  return [
    `Plan: ${plan.title}\nFile: ${abs}`,
    show('Done, outcome missing', groups.needsOutcome, 'record supported / refuted / inconclusive with rt_record_result'),
    show('Running', groups.running, 'experiments in progress'),
    show('Ready to run', groups.ready, 'prediction locked; run the test as written'),
    show('Needs a test', groups.needsTest, 'fill method, prediction, supported-if and refuted-if, then lock'),
  ].join('\n\n');
}

/* ---------- hypothesis summary table ----------
 * One row per hypothesis, in tree order: the layout of the "hypotheses
 * summary" tables in papers (H# | test | decision), extended with the
 * fields the tree keeps (prediction, criteria, lock date, conclusion,
 * evidence). */
const EXPORTS = path.resolve(process.env.RESEARCH_TREE_EXPORTS || path.join(LIBRARY, 'exports'));
const ROUTE = { path: 'on the path', pending: 'waiting on parent', off: 'branch not taken' };

/* Rows as plain objects. `imageRef(n, i, e)` names an image evidence item (a file path when exporting). */
function tableRows(plan, imageRef, localRef) {
  const idx = M.index(plan), memo = {};
  return idx.order.map((id) => {
    const n = plan.nodes[id], t = n.test, tag = idx.tag(id, 'H');
    const from = n.parentId ? `${idx.tag(n.parentId, 'H')} if ${n.branch}` : M.rqLabel(plan, M.rqOf(plan, n));
    const also = n.links.map((l) => `${idx.tag(l.from, 'H')} if ${l.branch}`);
    const last = t.amendments[t.amendments.length - 1];
    return {
      id: tag,
      rq: M.rqLabel(plan, M.rqOf(plan, n)),
      followsFrom: [from, ...also].join('; '),
      hypothesis: n.hypothesis,
      confidence: n.confidence == null ? '' : n.confidence + '%',
      method: t.method,
      prediction: t.prediction,
      supportedIf: t.supportedIf,
      refutedIf: t.refutedIf,
      estimate: t.estimate,
      locked: t.lockedAt ? day(t.lockedAt) : 'not locked',
      amended: t.amendments.length ? `${t.amendments.length}× (last: ${last.reason})` : '',
      status: M.badge(n),
      route: ROUTE[M.pathState(plan, n, memo)],
      concluded: day(n.concludedAt),
      conclusion: n.conclusion,
      evidence: n.evidence.map((e, i) => {
        if (img(e)) return `${e.label || 'image'} [${imageRef(n, i, e, tag)}]`;
        if (!e.url) return e.label;
        const copy = localRef && localRef(n, i, e, tag);
        return `${e.label || e.url} <${e.url}>` + (copy ? ` [${copy}]` : '');
      }).join('\n'),
      notes: n.notes,
      _n: n, _tag: tag,
    };
  });
}

const COLUMNS = [
  ['id', 'ID'], ['rq', 'RQ'], ['followsFrom', 'Follows from'], ['hypothesis', 'Hypothesis'], ['confidence', 'Confidence'],
  ['method', 'Method'], ['prediction', 'Prediction'], ['supportedIf', 'Supported if'], ['refutedIf', 'Refuted if'], ['estimate', 'Estimate'],
  ['locked', 'Locked'], ['amended', 'Amended'], ['status', 'Status'], ['route', 'Route'], ['concluded', 'Concluded'],
  ['conclusion', 'Conclusion'], ['evidence', 'Evidence'], ['notes', 'Notes'],
];

const csvCell = (v) => { const s = String(v == null ? '' : v); return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
const mdCell = (v) => String(v == null ? '' : v).trim().replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');

/* The Markdown table, grouped by research question. `evidenceCell(row)` renders the evidence column. */
function markdownTable(plan, rows, evidenceCell, title, onlyQ) {
  const out = [`# ${title}`, '', `Plan: ${plan.title} · exported ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`, ''];
  const s = M.stats(plan);
  out.push(`${s.total} hypotheses: ${s.supported} supported, ${s.refuted} refuted, ${s.inconclusive} inconclusive, ${s.running} running, ${s.planned} planned, ${s.abandoned} abandoned.`, '');
  for (const q of plan.questions.filter((x) => !onlyQ || x.id === onlyQ)) {
    const rqRows = rows.filter((r) => r.rq === M.rqLabel(plan, q.id));
    out.push(`## ${M.rqLabel(plan, q.id)}: ${mdCell(q.text) || '(no question text)'}`, '');
    if (!rqRows.length) { out.push('_No hypotheses yet._', ''); continue; }
    out.push('| ID | Follows from | Hypothesis | Test (method · prediction) | Locked | Status | Conclusion | Evidence |', '|---|---|---|---|---|---|---|---|');
    for (const r of rqRows) {
      const test = [r.method && `**Method:** ${r.method}`, r.prediction && `**Prediction:** ${r.prediction}`,
        r.supportedIf && `**Supported if:** ${r.supportedIf}`, r.refutedIf && `**Refuted if:** ${r.refutedIf}`].filter(Boolean).join('\n');
      const status = r.status + (r.route === 'on the path' ? '' : ` (${r.route})`);
      out.push('| ' + [r.id, r.followsFrom, r.hypothesis, test, r.locked + (r.amended ? `, amended ${r.amended}` : ''), status,
        r.conclusion + (r.concluded ? ` (${r.concluded})` : ''), evidenceCell(r)].map(mdCell).join(' | ') + ' |');
    }
    out.push('');
  }
  return out.join('\n');
}

/* ---------- server ---------- */
const server = new McpServer({ name: 'research-tree', version: '0.5.0' });
const text = (t) => ({ content: [{ type: 'text', text: t }] });
const fail = (e) => ({ content: [{ type: 'text', text: 'Error: ' + (e && e.message ? e.message : String(e)) }], isError: true });
function tool(name, description, schema, fn) {
  server.registerTool(name, { description, inputSchema: schema }, async (args) => {
    try { return text(await fn(args)); } catch (e) { return fail(e); }
  });
}

const FILE = z.string().optional().describe('Which plan: its name in the library (the file name without .research.json, see rt_list) or a path. Optional after the first call (the last plan is reused) or when the library holds a single plan.');
const NODE = z.string().describe('Hypothesis label as shown in the app (H1, H1.2, Q2·H1.1; T/C prefixes also accepted) or internal id.');
const OUTCOME = z.enum(['supported', 'refuted', 'inconclusive']);
const TEST = {
  method: z.string().optional().describe('How the hypothesis is tested.'),
  prediction: z.string().optional().describe('What the hypothesis predicts the test will show.'),
  supportedIf: z.string().optional().describe('Result that counts as support.'),
  refutedIf: z.string().optional().describe('Result that counts as refutation.'),
  estimate: z.string().optional().describe('Cost or time estimate.'),
};
const EVIDENCE = z.array(z.object({
  label: z.string().optional(),
  url: z.string().optional().describe('A link, DOI, or a file or folder path, stored as text.'),
  imagePath: z.string().optional().describe('A local png/jpg/webp/gif (max 5 MB) to embed in the plan as an image, shown in the app.'),
})).optional()
  .describe('Evidence to attach: result files, run directories, commits (url), or figures (imagePath).');

tool('rt_read',
  'Read a Research Tree plan: research questions and the hypothesis tree with each test, lock state, outcome, conclusion, evidence and open comments. Labels (H1.2 = follow-up of H1 if refuted) are what other tools accept. Images in evidence are listed by size; view them with rt_image.',
  { file: FILE, detail: z.enum(['full', 'brief']).optional().describe('brief: one line per hypothesis.'), format: z.enum(['outline', 'json']).optional().describe('json: the normalized plan file as stored, image data omitted.') },
  async ({ file, detail, format }) => {
    const { abs, plan } = await load(file);
    return format === 'json' ? withoutImageData(M.serialize(plan)) : outline(plan, abs, detail || 'full');
  });

server.registerTool('rt_image', {
  description: 'Return an image attached to a hypothesis as evidence (pasted in the app or added with imagePath), so it can be looked at.',
  inputSchema: { file: FILE, node: NODE, index: z.number().int().min(1).optional().describe('Evidence number as listed by rt_read (#1, #2…). Default: the first image.') },
}, async ({ file, node: ref, index }) => {
  try {
    const { plan } = await load(file);
    const n = node(plan, ref), tag = M.index(plan).tag(n.id, 'H');
    const i = index ? index - 1 : n.evidence.findIndex((e) => img(e));
    const e = n.evidence[i];
    if (!e) throw new Error(`${tag} has no evidence #${index || '(image)'}; it has ${n.evidence.length} item(s).`);
    if (!img(e)) throw new Error(`${tag} evidence #${i + 1} is not an image: ${e.label} <${e.url}>`);
    const m = img(e).match(/^data:(image\/[\w+.-]+);base64,(.*)$/s);
    if (!m) throw new Error(`${tag} evidence #${i + 1} is not a base64 image.`);
    return { content: [{ type: 'text', text: `${tag} evidence #${i + 1}: ${e.label || '(no label)'} (${m[1]}, ${sizeText(imageBytes(img(e)))})` }, { type: 'image', data: m[2], mimeType: m[1] }] };
  } catch (err) { return fail(err); }
});

tool('rt_next',
  'List the hypotheses that can be worked on now (on the path the results lead to and not yet concluded): done but missing an outcome, running, ready to run (prediction locked), and needing a test design.',
  { file: FILE },
  async ({ file }) => { const { abs, plan } = await load(file); return nextWork(plan, abs); });

tool('rt_table',
  'Read the plan as a hypothesis summary table (one row per hypothesis, grouped by research question): ID, what it follows from, hypothesis, test (method, prediction, criteria), lock date, status, conclusion, evidence. Read only; rt_export writes it to files.',
  { file: FILE, rq: z.string().optional().describe('Only this research question (RQ1, RQ2…).') },
  async ({ file, rq }) => {
    const { abs, plan } = await load(file);
    const rows = tableRows(plan, (n, i, e) => `image #${i + 1}, ${sizeText(imageBytes(img(e)))}; rt_image`);
    const q = rq ? questionRef(plan, rq) : null;
    return markdownTable(plan, rows, (r) => r.evidence, 'Hypothesis summary', q && q.id) + `\n\nSource: ${abs}`;
  });

/* What changed since a snapshot ('last' = the newest one, or a snapshot name)
 * or since a date (YYYY-MM-DD): new hypotheses, new or changed outcomes,
 * amended predictions and other edited fields. */
function changesSince(plan, since) {
  const idx = M.index(plan);
  const H = (id) => idx.tag(id, 'H');
  if (/^\d{4}-\d{2}-\d{2}/.test(since)) {
    const t = since;
    const nodes = idx.order.map((id) => plan.nodes[id]);
    return {
      since: { kind: 'date', at: t },
      added: nodes.filter((n) => (n.createdAt || '') >= t).map((n) => H(n.id)),
      results: nodes.filter((n) => (n.concludedAt || '') >= t).map((n) => ({ id: H(n.id), after: M.visual(n) })),
      amended: nodes.filter((n) => n.test.amendments.some((a) => a.at >= t)).map((n) => ({ id: H(n.id), reasons: n.test.amendments.filter((a) => a.at >= t).map((a) => a.reason) })),
      locked: nodes.filter((n) => (n.test.lockedAt || '') >= t).map((n) => H(n.id)),
      changed: [], removed: [], moved: [], meta: [],
    };
  }
  if (!plan.snapshots.length) throw new Error('This plan has no snapshots yet. Use a date (YYYY-MM-DD) for `since`, and take a snapshot after the meeting with rt_snapshot.');
  const snap = since === 'last' ? plan.snapshots[plan.snapshots.length - 1] : plan.snapshots.find((s) => s.name === since);
  if (!snap) throw new Error(`No snapshot "${since}". Snapshots: ${plan.snapshots.map((s) => s.name).join(', ')}.`);
  const c = M.compare(plan, snap);
  return {
    since: { kind: 'snapshot', name: snap.name, at: snap.at },
    added: c.added.map((n) => H(n.id)),
    results: c.results.map((r) => ({ id: H(r.n.id), before: r.before, after: r.after })),
    amended: c.changed.filter((x) => x.n.test.amendments.length > (x.o.test.amendments || []).length)
      .map((x) => ({ id: H(x.n.id), reasons: x.n.test.amendments.slice((x.o.test.amendments || []).length).map((a) => a.reason) })),
    locked: idx.order.filter((id) => plan.nodes[id].test.lockedAt && (!snap.data.nodes[id] || !snap.data.nodes[id].test.lockedAt)).map(H),
    changed: c.changed.map((x) => ({ id: H(x.n.id), fields: x.fields.map((f) => ({ field: f.label, before: f.before, after: f.after })) })),
    removed: c.removed.map((n) => ({ id: c.oldTag(n.id, 'H'), hypothesis: n.hypothesis })),
    moved: c.moved.map((m) => ({ id: H(m.n.id), now: c.whereNow(m.n), was: c.whereWas(m.o) })),
    meta: c.meta.map((m) => ({ field: m.f, before: m.before, after: m.after })),
  };
}

tool('rt_export',
  'Export the hypothesis summary table to files: <name>-hypotheses.csv (all columns, UTF-8 for Excel), <name>-hypotheses.md (table grouped by research question, evidence images linked), <name>-hypotheses.json (the same rows as data, plus plan info, for scripts such as the progress-deck builder), and images/ with every embedded evidence image. With `since`, also <name>-changes.json: what changed since a snapshot or a date. Returns the folder and file list.',
  {
    file: FILE,
    outDir: z.string().optional().describe('Folder to write to. Default: <library>/exports/<plan>-<YYYYMMDD-HHMM>.'),
    since: z.string().optional().describe('"last" (the newest snapshot), a snapshot name, or a date YYYY-MM-DD: also write the changes since then.'),
  },
  async ({ file, outDir, since }) => {
    const { abs, plan, target } = await load(file);
    const name = target.kind === 'server' ? target.name : stem(target.abs) || 'plan';
    const d = new Date(), p2 = (v) => String(v).padStart(2, '0');
    const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}`;   // local time
    const dir = path.resolve(outDir || path.join(EXPORTS, `${safeName(name, 'plan name')}-${stamp}`));
    fs.mkdirSync(path.join(dir, 'images'), { recursive: true });
    const images = [];
    const imageRef = (n, i, e, tag) => {
      const m = img(e).match(/^data:image\/([\w+.-]+);base64,(.*)$/s);
      if (!m) return 'unreadable image';
      const ext = { jpeg: 'jpg', 'svg+xml': 'svg' }[m[1]] || m[1];
      const rel = `images/${tag.replace(/[·.]/g, '-')}_ev${i + 1}.${ext}`;
      fs.writeFileSync(path.join(dir, rel), Buffer.from(m[2], 'base64'));
      images.push(rel);
      return rel;
    };
    // evidence given as a local image path: copy it next to the pasted ones when it is on this machine
    const copied = new Map();
    const localRef = (n, i, e, tag) => {
      const src = e.url.trim();
      const ext = path.extname(src).toLowerCase();
      if (/^https?:\/\//.test(src) || !IMAGE_TYPES[ext] && ext !== '.svg' || !fs.existsSync(src)) return null;
      const rel = `images/${tag.replace(/[·.]/g, '-')}_ev${i + 1}${ext}`;
      fs.copyFileSync(src, path.join(dir, rel));
      copied.set(`${tag}#${i}`, rel);
      images.push(rel);
      return rel;
    };
    const rows = tableRows(plan, imageRef, localRef);
    const csv = [COLUMNS.map(([, h]) => h).map(csvCell).join(','), ...rows.map((r) => COLUMNS.map(([k]) => csvCell(r[k])).join(','))].join('\r\n') + '\r\n';
    fs.writeFileSync(path.join(dir, `${name}-hypotheses.csv`), '﻿' + csv, 'utf8');
    const evidenceCell = (r) => r._n.evidence.map((e, i) => {
      if (img(e)) { const rel = `images/${r._tag.replace(/[·.]/g, '-')}_ev${i + 1}`; const f = images.find((x) => x.startsWith(rel + '.')); return f ? `![${(e.label || 'image').replace(/[[\]]/g, '')}](${f})` : e.label; }
      const copy = copied.get(`${r._tag}#${i}`);
      if (copy) return `![${(e.label || 'image').replace(/[[\]]/g, '')}](${copy})`;
      return e.url ? (/^https?:\/\//.test(e.url) ? `[${e.label || e.url}](${e.url})` : `${e.label || ''} \`${e.url}\``) : e.label;
    }).join('\n');
    fs.writeFileSync(path.join(dir, `${name}-hypotheses.md`), markdownTable(plan, rows, evidenceCell, `Hypothesis summary — ${name}`) + `\n\nSource: ${abs}\n`, 'utf8');
    const local = rows.flatMap((r) => r._n.evidence.map((e, i) => [e, i]).filter(([e, i]) => !img(e) && e.url && !/^https?:\/\//.test(e.url) && !copied.has(`${r._tag}#${i}`)).map(([e]) => `${r.id}: ${e.url}`));

    // the same rows as data, for scripts (e.g. the progress-deck builder)
    const idx = M.index(plan);
    const data = {
      plan: { name, title: plan.title, context: plan.context, source: abs, exportedAt: new Date().toISOString(), updatedAt: plan.updatedAt,
        questions: plan.questions.map((q) => ({ id: M.rqLabel(plan, q.id), text: q.text })), stats: M.stats(plan),
        comments: plan.comments.filter((c) => !c.resolved).map((c) => ({ author: c.author, at: c.at, text: c.text })),
        snapshots: plan.snapshots.map((s) => ({ name: s.name, at: s.at })) },
      hypotheses: rows.map((r) => {
        const n = r._n;
        return {
          ...Object.fromEntries(COLUMNS.map(([k]) => [k, r[k]]).filter(([k]) => k !== 'evidence')),
          outcome: n.outcome, statusKey: n.status, visual: M.visual(n), parent: n.parentId ? idx.tag(n.parentId, 'H') : null, branch: n.branch,
          children: idx.children(n.id).map((k) => ({ id: idx.tag(k.id, 'H'), branch: k.branch })),
          depth: idx.depth[n.id], createdAt: n.createdAt, lockedAt: n.test.lockedAt, concludedAt: n.concludedAt,
          amendments: n.test.amendments.map((a) => ({ at: a.at, reason: a.reason })),
          evidence: n.evidence.map((e, i) => {
            if (img(e)) { const f = images.find((x) => x.startsWith(`images/${r._tag.replace(/[·.]/g, '-')}_ev${i + 1}.`)); return { label: e.label, image: f || null }; }
            const copy = copied.get(`${r._tag}#${i}`);
            return copy ? { label: e.label, image: copy, path: e.url } : { label: e.label, url: e.url };
          }),
          comments: n.comments.filter((c) => !c.resolved).map((c) => ({ author: c.author, at: c.at, text: c.text })),
        };
      }),
    };
    fs.writeFileSync(path.join(dir, `${name}-hypotheses.json`), JSON.stringify(data, null, 2), 'utf8');
    let changesLine = '';
    if (since) {
      const ch = changesSince(plan, since);
      fs.writeFileSync(path.join(dir, `${name}-changes.json`), JSON.stringify(ch, null, 2), 'utf8');
      changesLine = `- ${name}-changes.json (since ${ch.since.kind} ${ch.since.name || ''} ${ch.since.at}): ${ch.added.length} new, ${ch.results.length} result changes, ${ch.amended.length} amended, ${ch.locked.length} newly locked, ${ch.changed.length} edited`;
    }
    return [
      `Exported ${rows.length} hypotheses from ${abs} to ${dir}`,
      `- ${name}-hypotheses.csv (${COLUMNS.length} columns: ${COLUMNS.map(([, h]) => h).join(', ')})`,
      `- ${name}-hypotheses.md`,
      `- ${name}-hypotheses.json`,
      changesLine,
      `- images/: ${images.length} image(s)`,
      local.length ? `Evidence given as local paths (not copied): ${local.join('; ')}` : '',
    ].filter(Boolean).join('\n');
  });

tool('rt_list',
  'List the research plans: on the server (shared with every browser) when one is configured, and local files in the library. The name is what `file` takes.',
  {},
  async () => {
    const out = [];
    if (SERVER) {
      const plans = await serverList();
      out.push(`Server: ${SERVER}`);
      out.push(...(plans.length ? plans.map((p) => `- ${p.name} — "${p.title}" · version ${p.version} · updated ${p.updatedAt} · ${sizeText(p.size)} · open: ${SERVER}?plan=${encodeURIComponent(p.name)}`) : ['(no plans yet)']));
    }
    const list = libraryPlans();
    out.push(`${SERVER ? '\nLocal files (use a path for these)' : 'Library'}: ${LIBRARY}`);
    out.push(...(list.length ? list.map((p) => {
      try {
        const plan = M.parseText(fs.readFileSync(p.abs, 'utf8')), s = M.stats(plan);
        return `- ${SERVER ? p.abs : p.name} — "${plan.title}" · ${plan.questions.length} RQ · ${s.total} hypotheses (${s.tested} with outcome) · updated ${plan.updatedAt}`;
      } catch (e) { return `- ${p.name} — cannot read: ${e.message}`; }
    }) : ['(none)']));
    if (lastTarget) out.push(`\nCurrent plan: ${label(lastTarget)}`);
    return out.join('\n');
  });

tool('rt_create_plan',
  'Create a new research plan: on the server when one is configured (every browser then shows it), otherwise as <library>/<research>.research.json. `file` makes a local file at a path instead. Refuses to overwrite.',
  {
    research: z.string().optional().describe('Name of the research: the plan name on the server, or the file name in the library.'),
    file: z.string().optional().describe('An explicit local path instead.'),
    title: z.string(), questions: z.array(z.string()).min(1).describe('Research questions, studied in parallel.'), context: z.string().optional(),
  },
  async ({ research, file, title, questions, context }) => {
    if (!research && !file) throw new Error('Pass `research` (a name) or `file` (a path).');
    const plan = M.newPlan();
    plan.title = title;
    plan.context = context || '';
    plan.questions[0].text = questions[0];
    for (const q of questions.slice(1)) M.addQuestion(plan).text = q;
    if (SERVER && !file) {
      const name = safeName(research, 'research name');
      const v = await save({ kind: 'server', name }, plan, null);
      if (v === null) throw new Error(`A plan named "${name}" is already on the server.`);
      lastTarget = { kind: 'server', name };
      return `Created server plan "${name}" with ${questions.length} research question(s). Open: ${SERVER}?plan=${encodeURIComponent(name)}`;
    }
    const abs = file ? path.resolve(file) : path.join(LIBRARY, safeName(research, 'research name') + PLAN_EXT);
    if (fs.existsSync(abs)) throw new Error(`File already exists: ${abs}`);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    await save({ kind: 'file', abs }, plan);
    lastTarget = { kind: 'file', abs };
    return `Created ${abs} with ${questions.length} research question(s).`;
  });

tool('rt_edit_plan',
  'Change the plan title or context, change a research question\'s text, or add a research question.',
  { file: FILE, title: z.string().optional(), context: z.string().optional(), question: z.string().optional().describe('Which question to change (RQ1, RQ2, or id).'), questionText: z.string().optional(), addQuestion: z.string().optional().describe('Text of a new research question.') },
  ({ file, title, context, question, questionText, addQuestion }) => edit(file, (plan) => {
    const done = [];
    if (title != null) { plan.title = title; done.push('title'); }
    if (context != null) { plan.context = context; done.push('context'); }
    if (questionText != null) { const q = questionRef(plan, question); q.text = questionText; done.push(M.rqLabel(plan, q.id) + ' text'); }
    if (addQuestion != null) { const q = M.addQuestion(plan); q.text = addQuestion; done.push('added ' + M.rqLabel(plan, q.id)); }
    if (!done.length) throw new Error('Nothing to change.');
    return 'Changed: ' + done.join(', ') + '.';
  }));

tool('rt_add_hypothesis',
  'Add a hypothesis: a first-level one under a research question, or a follow-up that applies when a parent hypothesis turns out supported, refuted or inconclusive. Can fill and lock its test at once.',
  {
    file: FILE, hypothesis: z.string(),
    parent: z.string().optional().describe('Parent hypothesis label/id. Omit for a first-level hypothesis.'),
    branch: OUTCOME.optional().describe('Required with parent: the parent outcome that leads here.'),
    question: z.string().optional().describe('For a first-level hypothesis: RQ1, RQ2… (default RQ1).'),
    confidence: z.number().min(0).max(100).optional().describe('Prior belief that the hypothesis is true, 0–100.'),
    ...TEST, notes: z.string().optional(),
    lock: z.boolean().optional().describe('Lock the prediction now (pre-registration). Requires method and prediction.'),
  },
  (a) => edit(a.file, (plan) => {
    let parentId = null, rq = null;
    if (a.parent) { parentId = node(plan, a.parent).id; if (!a.branch) throw new Error('A follow-up needs `branch`.'); }
    else rq = questionRef(plan, a.question).id;
    const n = M.addHypothesis(plan, parentId, a.branch, rq);
    n.hypothesis = a.hypothesis;
    if (a.confidence != null) n.confidence = Math.round(a.confidence);
    for (const k of TEST_FIELDS) if (a[k] != null) n.test[k] = a[k];
    if (a.notes) n.notes = a.notes;
    if (a.lock) { if (!n.test.method || !n.test.prediction) throw new Error('Locking needs at least method and prediction.'); M.lock(n); }
    return `Added ${M.index(plan).tag(n.id, 'H')} (id ${n.id})${a.lock ? ', prediction locked' : ''}.`;
  }));

tool('rt_edit_hypothesis',
  'Change a hypothesis text, confidence, test fields or notes. Once a prediction is locked, test fields and confidence can only change with amendReason: the old version is kept in the amendment history (as the app\'s Amend does) and the prediction is locked again.',
  {
    file: FILE, node: NODE, hypothesis: z.string().optional(), confidence: z.number().min(0).max(100).nullable().optional(),
    ...TEST, notes: z.string().optional().describe('Replaces the notes.'), appendNote: z.string().optional().describe('Added to the end of the notes.'),
    amendReason: z.string().optional().describe('Why a locked prediction is changed.'),
    lock: z.boolean().optional().describe('Lock the prediction after this change.'),
  },
  (a) => edit(a.file, (plan) => {
    const n = node(plan, a.node), tag = M.index(plan).tag(n.id, 'H');
    const touchesTest = TEST_FIELDS.some((k) => a[k] != null) || a.confidence !== undefined;
    let amended = false;
    if (touchesTest && n.test.lockedAt) {
      if (!a.amendReason) throw new Error(`${tag}'s prediction is locked (${day(n.test.lockedAt)}). Pass amendReason to amend it.`);
      M.amend(n, a.amendReason);
      amended = true;
    }
    if (a.hypothesis != null) n.hypothesis = a.hypothesis;
    if (a.confidence !== undefined) n.confidence = a.confidence == null ? null : Math.round(a.confidence);
    for (const k of TEST_FIELDS) if (a[k] != null) n.test[k] = a[k];
    if (a.notes != null) n.notes = a.notes;
    if (a.appendNote) n.notes = n.notes ? n.notes + '\n' + a.appendNote : a.appendNote;
    if (amended || a.lock) { if (!n.test.method || !n.test.prediction) throw new Error('Locking needs at least method and prediction.'); M.lock(n); }
    return `Updated ${tag}${amended ? ' (amended and locked again)' : a.lock ? ' (prediction locked)' : ''}.`;
  }));

tool('rt_lock',
  'Lock a hypothesis prediction (pre-registration): records the date; later changes to the test need an amendment.',
  { file: FILE, node: NODE },
  ({ file, node: ref }) => edit(file, (plan) => {
    const n = node(plan, ref), tag = M.index(plan).tag(n.id, 'H');
    if (n.test.lockedAt) return `${tag} was already locked on ${day(n.test.lockedAt)}.`;
    if (!n.test.method || !n.test.prediction) throw new Error('Locking needs at least method and prediction.');
    M.lock(n);
    return `Locked ${tag}.`;
  }));

tool('rt_set_status',
  'Set a hypothesis status: planned, running (experiment started), done (finished, outcome pending) or abandoned. planned/running/abandoned clear a recorded outcome.',
  { file: FILE, node: NODE, status: z.enum(['planned', 'running', 'done', 'abandoned']), note: z.string().optional().describe('Added to the notes, e.g. the run command or directory.') },
  ({ file, node: ref, status, note }) => edit(file, (plan) => {
    const n = node(plan, ref);
    M.setStatus(n, status);
    if (note) n.notes = n.notes ? n.notes + '\n' + note : note;
    return `${M.index(plan).tag(n.id, 'H')} is now ${status}.`;
  }));

tool('rt_record_result',
  'Record the outcome of a hypothesis test: supported, refuted or inconclusive, with a conclusion and evidence. This decides which follow-up branch is on the path.',
  { file: FILE, node: NODE, outcome: OUTCOME, conclusion: z.string().describe('What the result was and what it means, with numbers.'), evidence: EVIDENCE, appendNote: z.string().optional() },
  ({ file, node: ref, outcome, conclusion, evidence, appendNote }) => edit(file, (plan) => {
    const n = node(plan, ref), tag = M.index(plan).tag(n.id, 'H');
    if (n.outcome !== outcome) M.setOutcome(n, outcome);   // setOutcome toggles off when the outcome is the same
    n.conclusion = conclusion;
    n.evidence.push(...evidenceItems(evidence));
    if (appendNote) n.notes = n.notes ? n.notes + '\n' + appendNote : appendNote;
    const warn = n.test.lockedAt ? '' : ' Warning: the prediction was not locked before this outcome; the research story will say so.';
    const next = M.index(plan).children(n.id).filter((k) => k.branch === outcome).map((k) => M.index(plan).tag(k.id, 'H'));
    return `${tag}: ${outcome}.${warn} Follow-ups on this branch: ${next.length ? next.join(', ') : 'none yet'}.`;
  }));

tool('rt_add_evidence',
  'Attach evidence to a hypothesis without recording an outcome: links, paths, or local figures (imagePath) embedded as images.',
  { file: FILE, node: NODE, evidence: EVIDENCE },
  ({ file, node: ref, evidence }) => edit(file, (plan) => {
    const n = node(plan, ref), items = evidenceItems(evidence);
    if (!items.length) throw new Error('Nothing to attach.');
    n.evidence.push(...items);
    return `Attached ${items.length} item(s) to ${M.index(plan).tag(n.id, 'H')}: ` + items.map((e) => (img(e) ? `${e.label} [image, ${sizeText(imageBytes(img(e)))}]` : e.label || e.url)).join('; ') + '.';
  }));

tool('rt_comment',
  'Add a comment to a hypothesis, or to the whole plan when node is omitted.',
  { file: FILE, node: NODE.optional(), text: z.string(), author: z.string().optional().describe('Default "Claude".') },
  ({ file, node: ref, text: body, author }) => edit(file, (plan) => {
    const n = ref ? node(plan, ref) : null;
    M.addComment(n ? n.comments : plan.comments, author || 'Claude', body);
    return `Comment added to ${n ? M.index(plan).tag(n.id, 'H') : 'the plan'}.`;
  }));

tool('rt_snapshot',
  'Save a named snapshot of the plan (shown in the app under History, to compare with later versions).',
  { file: FILE, name: z.string() },
  ({ file, name }) => edit(file, (plan) => { M.takeSnapshot(plan, name); return `Snapshot "${name}" saved.`; }));

const openURL = (u) => (process.platform === 'win32'
  ? spawn('cmd', ['/c', 'start', '', u.replace(/&/g, '^&')], { detached: true, stdio: 'ignore' })
  : spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [u], { detached: true, stdio: 'ignore' })).unref();

tool('rt_open',
  'Open a plan in the browser. A server plan opens directly at its address (always the latest version). A local file: opens the app and shows the file in Explorer, to drag it into the app.',
  { file: FILE },
  async ({ file }) => {
    const target = await resolveTarget(file);
    if (target.kind === 'server') {
      const u = `${SERVER}?plan=${encodeURIComponent(target.name)}`;
      lastTarget = target;
      openURL(u);
      return `Opened ${u}. It shows the latest version and updates by itself when the plan changes.`;
    }
    const abs = target.abs;
    if (!fs.existsSync(abs)) throw new Error(`Plan file not found: ${abs}`);
    lastTarget = target;
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', APP_URL], { detached: true, stdio: 'ignore' }).unref();
      spawn('explorer', [`/select,${abs}`], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [APP_URL], { detached: true, stdio: 'ignore' }).unref();
    }
    return `Opened ${APP_URL} and revealed ${abs}. Drag the file onto the page (Chrome/Edge then save back to it). After an edit from here, click the page and choose "Reload theirs".`;
  });

await server.connect(new StdioServerTransport());
