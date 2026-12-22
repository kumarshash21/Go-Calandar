'use strict';
// ClickUp integration: pulls tasks from a ClickUp *view* and serves them as
// normalized JSON. The API key stays on the server and is never sent to the browser.
//
// Config (server/.env or project .env):
//   CLICKUP_API_KEY  – personal API token (falls back to the legacy `clickup` variable)
//   CLICKUP_VIEW_ID  – view to read (default: All Milestone Project View)
//   CLICKUP_PROJECTS_VIEW_ID – view for the projects list page (default: 6-1300390000013676-1)
//   CLICKUP_TTL_SEC  – cache lifetime in seconds (default 300)

const express = require('express');

const API_BASE    = 'https://api.clickup.com/api/v2';
const PROJECT_TYPE = 1002;   // ClickUp custom_item_id used for "Project" tasks in this workspace

const apiKey  = () => (process.env.CLICKUP_API_KEY || process.env.clickup || '').trim();
const viewId  = () => (process.env.CLICKUP_VIEW_ID || '2kz0ncbn-26896').trim();
const projectsViewId = () => (process.env.CLICKUP_PROJECTS_VIEW_ID || '6-1300390000013676-1').trim();
const ttlMs   = () => (parseInt(process.env.CLICKUP_TTL_SEC, 10) || 300) * 1000;

// ── ClickUp HTTP ──────────────────────────────────────────────
async function cu(path) {
  const key = apiKey();
  if (!key) throw Object.assign(new Error('ClickUp API key not configured (CLICKUP_API_KEY)'), { status: 503 });
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(API_BASE + path, { headers: { Authorization: key } });
    if (r.status === 429 && attempt < 3) {            // rate limited: back off and retry
      await new Promise(res => setTimeout(res, 1500 * (attempt + 1)));
      continue;
    }
    if (!r.ok) {
      const body = await r.text().catch(() => '');
      throw Object.assign(new Error(`ClickUp ${r.status}: ${body.slice(0, 200)}`), { status: 502 });
    }
    return r.json();
  }
}

async function fetchViewTasks(id) {
  // Pages are fetched in small concurrent batches (sequential was ~28s for 14 pages)
  const BATCH = 5, tasks = [];
  for (let start = 0; start < 400; start += BATCH) {
    const pages = await Promise.all(Array.from({ length: BATCH }, (_, i) =>
      cu(`/view/${encodeURIComponent(id)}/task?page=${start + i}`)));
    for (const d of pages) tasks.push(...(d.tasks || []));
    if (pages.some(d => d.last_page !== false)) break;
  }
  return tasks;
}

// ── Normalization ─────────────────────────────────────────────
const num = v => (v == null || v === '' || isNaN(Number(v))) ? null : Number(v);

function fieldValue(f) {
  const v = f.value;
  if (v == null || v === '') return null;
  switch (f.type) {
    case 'drop_down': {
      const o = (f.type_config?.options || []).find(o => o.orderindex === v || o.id === v);
      return o ? o.name : null;
    }
    case 'labels': {
      const opts = f.type_config?.options || [];
      return (Array.isArray(v) ? v : [v]).map(x => (opts.find(o => o.id === x) || {}).label || x);
    }
    case 'date':               return num(v);
    case 'number': case 'currency': return num(v);
    case 'automatic_progress': return v.percent_complete ?? null;
    case 'multi_key':          return undefined;            // BASELINE_* internals, not useful on a page
    default:                   return v;
  }
}

function fieldsOf(task) {
  const out = {};
  for (const f of task.custom_fields || []) {
    const v = fieldValue(f);
    if (v === null || v === undefined || (Array.isArray(v) && !v.length)) continue;
    let k = f.name, i = 2;
    while (k in out) k = `${f.name} (${i++})`;               // a few field names are duplicated in ClickUp
    out[k] = v;
  }
  return out;
}

// Project titles look like "PRJ10006: Imp - Apotek Relay TTP":
//   code = PRJ10006, type = Imp, site = Apotek Relay TTP.
// A ClickUp custom field named "Site"/"Site Name" wins over the parsed title.
function parseTitle(name, fields) {
  let rest = String(name || '').trim(), code = null, type = null;
  // "PRJ10006: ", "PRJ10173 - ", "PRJ10151:", "PRJ10149 "
  const m1 = rest.match(/^(PRJ\s*-?\s*\d+)\s*[:\-–]?\s*/i);
  if (m1) { code = m1[1].replace(/[\s-]+/g, '').toUpperCase(); rest = rest.slice(m1[0].length); }
  // "Imp - ", "IMP - ", "Imp-", "Imp- ", and a bare "Imp " for known types
  const m2 = rest.match(/^([A-Za-z]{2,5})\s*[-–]\s*/) || rest.match(/^(Imp|Upg|POC)\s+/i);
  if (m2) { type = m2[1][0].toUpperCase() + m2[1].slice(1).toLowerCase(); rest = rest.slice(m2[0].length); }
  const fieldSite = Object.keys(fields).find(k => /^site( name)?$/i.test(k));
  const fromField = fieldSite && typeof fields[fieldSite] === 'string' && fields[fieldSite].trim();
  // Only real PRJ-coded projects are sites; "FSD", "Final HAT" etc. are not
  const site = fromField || (code ? rest.trim() || null : null);
  return { code, type, site };
}

function normalize(t) {
  const fields = fieldsOf(t);
  const parsed = parseTitle(t.name, fields);
  return {
    id: t.id,
    customId: t.custom_id || null,
    name: t.name,
    url: t.url,
    isProject: t.custom_item_id === PROJECT_TYPE,
    parentId: t.parent || null,
    topParentId: t.top_level_parent || null,
    status: t.status?.status || '',
    statusType: t.status?.type || '',
    tags: (t.tags || []).map(x => x.name),
    assignees: (t.assignees || []).map(a => ({ name: a.username, email: a.email })),
    startDate: num(t.start_date),
    dueDate: num(t.due_date),
    doneDate: num(t.date_done),
    list: t.list?.name || null,
    projectCode: parsed.code,
    projectType: parsed.type,
    site: parsed.site,
    fields
  };
}

function build(rawTasks) {
  const tasks = rawTasks.map(normalize);
  const projects = tasks.filter(t => t.isProject).map(p => ({ ...p, milestones: [] }));
  const pById = new Map(projects.map(p => [p.id, p]));
  const orphans = [];
  for (const t of tasks) {
    if (t.isProject) continue;
    // milestones may sit under an intermediate parent, so prefer ClickUp's top-level parent
    const p = pById.get(t.topParentId) || pById.get(t.parentId);
    (p ? p.milestones : orphans).push(t);
  }
  const byDue = (a, b) => (a.dueDate ?? Infinity) - (b.dueDate ?? Infinity);
  projects.forEach(p => p.milestones.sort(byDue));
  const sites = [...new Set(projects.map(p => p.site).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b));
  return { projects, orphans, sites, taskCount: tasks.length };
}

// ── Cache (per view) with in-flight de-dup and stale-on-error ─
const caches = new Map();   // viewId -> { at, data, inflight }

async function load(id, builder, force) {
  const c = caches.get(id) || caches.set(id, { at: 0, data: null, inflight: null }).get(id);
  if (!force && c.data && Date.now() - c.at < ttlMs()) return c;
  if (c.inflight) return c.inflight;
  c.inflight = (async () => {
    try {
      c.data = builder(await fetchViewTasks(id));
      c.at = Date.now();
      return c;
    } catch (err) {
      if (c.data) { console.error('[clickup] refresh failed, serving stale data:', err.message); return { ...c, stale: true }; }
      throw err;
    } finally { c.inflight = null; }
  })();
  return c.inflight;
}

// Flat list of project-register tasks (no milestone nesting)
function buildList(rawTasks) {
  const tasks = rawTasks.map(normalize);
  tasks.sort((a, b) => a.name.localeCompare(b.name));
  return { tasks, taskCount: tasks.length };
}

// ── Go-Live milestones for the calendar ───────────────────────
// Product Line -> calendar tab (same split as the Salesforce CRs):
//   RTP / TTP / Relay -> 'rtp' (Advance Automations);  RIL / RMS / RA / Casepick -> 'rms' (Automation Essentials).
// No usable Product Line: guess from the title, else 'rtp'.
const PL_TAB = [[/\b(ril|rms|ra|casepick)\b/i, 'rms'], [/\b(rtp|ttp|relay)\b/i, 'rtp']];
function tabsOf(p) {
  const pl = p.fields['Product Line'];
  const tabs = new Set();
  for (const v of (Array.isArray(pl) ? pl : pl ? [pl] : []))
    for (const [re, tab] of PL_TAB) if (re.test(v)) { tabs.add(tab); break; }
  if (!tabs.size) for (const [re, tab] of PL_TAB) if (re.test(p.name)) { tabs.add(tab); break; }
  if (!tabs.size) tabs.add('rtp');
  return [...tabs];
}

// NPD (support handover) Jira ticket per PRJ code.
// 1) the projects-register view ("Link URL" / "Ticket Number"), 2) an NPD browse link written in the project's notes.
const NPD_URL = /https?:\/\/[^\s)"'\]]*\/browse\/(NPD-\d+)/i;
function npdIndex(listData) {
  const idx = {};
  for (const t of (listData && listData.tasks) || []) {
    const code = parseTitle(t.name, {}).code || parseTitle([].concat(t.fields.Project || [])[0], {}).code;
    const url = String(t.fields['Link URL'] || '');
    const m = url.match(NPD_URL);
    const num = t.fields['Ticket Number'];
    if (!code || (!m && !num)) continue;
    idx[code] = { key: m ? m[1].toUpperCase() : 'NPD-' + num, url: m ? m[0] : url || null };
  }
  return idx;
}
function npdFromNotes(p) {
  const m = JSON.stringify(p.fields).match(NPD_URL);
  return m ? { key: m[1].toUpperCase(), url: m[0] } : null;
}

const GO_LIVE = /go\s*-?\s*live/i;
function buildGoLives(data, npd) {
  npd = npd || {};
  const out = [];
  for (const p of data.projects) {
    if (!p.site) continue;
    const gl = p.milestones.filter(m => GO_LIVE.test(m.name) && m.dueDate);
    for (const m of gl) {
      // Strip "Go-Live" and brackets so the chip shows just the phase: "Phase 1", "Inbound", ...
      const phase = m.name.replace(GO_LIVE, '').replace(/[()\[\]]/g, ' ').replace(/^[\s\-–:]+|[\s\-–:]+$/g, '').replace(/\s+/g, ' ').trim();
      const ticket = (p.projectCode && npd[p.projectCode]) || npdFromNotes(p);
      out.push({
        site: p.site, projectCode: p.projectCode, projectName: p.name, projectUrl: p.url,
        projectStatus: p.status, health: p.fields['Go-Live Health'] || p.fields['Health Score'] || null,
        npd: ticket,
        assignees: m.assignees.map(a => a.name.replace(/\s*\(.*\)/, '')),
        startDate: m.startDate,
        productLine: [].concat(p.fields['Product Line'] || []).join(', '),
        tabs: tabsOf(p),
        milestone: m.name, phase: gl.length > 1 ? phase : '', url: m.url,
        status: m.status, statusType: m.statusType,
        dueDate: m.dueDate, doneDate: m.doneDate
      });
    }
  }
  return out;
}

// ── Routes ────────────────────────────────────────────────────
const router = express.Router();

function serve(getViewId, builder) {
  return async (req, res) => {
    try {
      const id = getViewId();
      const r = await load(id, builder, req.query.refresh === '1');
      res.json({ fetchedAt: new Date(r.at).toISOString(), stale: !!r.stale, view: id, ...r.data });
    } catch (err) {
      console.error('[clickup]', err.message);
      res.status(err.status || 500).json({ error: err.message });
    }
  };
}

// GET /api/clickup/milestones  → projects with nested milestones
// GET /api/clickup/projects    → flat project list (Product Line, Jira link, ticket #)
// Add ?refresh=1 to bypass the cache.
router.get('/milestones', serve(viewId, build));
router.get('/projects', serve(projectsViewId, buildList));
// GET /api/clickup/golives → one entry per Go-Live milestone (due date), for the calendar
router.get('/golives', async (req, res) => {
  try {
    const force = req.query.refresh === '1';
    const [r, list] = await Promise.all([
      load(viewId(), build, force),
      load(projectsViewId(), buildList, force).catch(err => { console.error('[clickup] NPD lookup failed:', err.message); return null; })
    ]);
    res.json({ fetchedAt: new Date(r.at).toISOString(), stale: !!r.stale, goLives: buildGoLives(r.data, npdIndex(list && list.data)) });
  } catch (err) {
    console.error('[clickup]', err.message);
    res.status(err.status || 500).json({ error: err.message });
  }
});

module.exports = router;
