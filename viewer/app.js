// amem viewer. Plain DOM; every stored string goes through textContent, never innerHTML.
'use strict';

const ICON = {
  bugfix: '●', feature: '◆', refactor: '↻', change: '✓', discovery: '○', decision: '⚖',
  security_alert: '⚠', security_note: '⚷', sensitive: '⊘', gotcha: '!', summary: 'S', prompt: '›',
};
const TYPE_LABEL = { summary: 'Request summary', prompt: 'Prompt', security_alert: 'Security alert', security_note: 'Security note' };
const KIND_ORDER = { summary: 0, observation: 1, prompt: 2 };
const POLL_MS = 5000;

const $ = (id) => document.getElementById(id);
function el(tag, attrs = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) n.append(c instanceof Node ? c : String(c));
  return n;
}
const label = (t) => TYPE_LABEL[t] || t.charAt(0).toUpperCase() + t.slice(1).replace(/_/g, ' ');
const keyOf = (r) => `${r.at}:${KIND_ORDER[r.kind]}:${r.id}`;
const dayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
const timeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const fullFmt = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
function dayName(at) {
  const d = new Date(at), today = new Date();
  const y = new Date(); y.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return `Today · ${dayFmt.format(d)}`;
  if (d.toDateString() === y.toDateString()) return `Yesterday · ${dayFmt.format(d)}`;
  return dayFmt.format(d);
}
function ago(at) {
  const m = Math.round((Date.now() - at) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}

async function api(path, params = {}) {
  const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== '' && v !== null && v !== undefined));
  const res = await fetch(`${path}${q.toString() ? `?${q}` : ''}`, { headers: { Accept: 'application/json' } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body;
}

// ---- state ---------------------------------------------------------------------------------

const state = { tab: 'timeline', filters: { q: '', project: '', type: '', from: '', to: '' }, next: null, newest: null, loading: false, seen: new Set(), pending: [] };

function filterParams() {
  const f = state.filters;
  const from = f.from ? new Date(`${f.from}T00:00:00`).getTime() : '';
  const to = f.to ? new Date(`${f.to}T00:00:00`).getTime() + 86400000 : '';
  return { q: f.q, project: f.project, type: f.type, from, to };
}

function readHash() {
  const h = new URLSearchParams(location.hash.slice(1));
  state.tab = ['timeline', 'projects', 'sessions', 'work'].includes(h.get('tab')) ? h.get('tab') : 'timeline';
  for (const k of Object.keys(state.filters)) state.filters[k] = h.get(k) || '';
}
function writeHash() {
  const h = new URLSearchParams();
  if (state.tab !== 'timeline') h.set('tab', state.tab);
  for (const [k, v] of Object.entries(state.filters)) if (v) h.set(k, v);
  history.replaceState(null, '', h.toString() ? `#${h}` : location.pathname);
}

// ---- health strip --------------------------------------------------------------------------

let knownProjects = '';
async function loadStatus() {
  const s = await api('/api/status');
  const chips = [
    el('span', { class: 'chip' }, el('b', {}, s.counts.observations.toLocaleString()), ' observations'),
    el('span', { class: 'chip' }, el('b', {}, s.counts.summaries.toLocaleString()), ' request summaries'),
    el('span', { class: 'chip' }, el('b', {}, s.counts.today.toLocaleString()), ' saved today'),
  ];
  if (s.processor.failing) {
    chips.push(el('span', { class: 'chip bad', title: s.processor.error.message }, `Processor failing ×${s.processor.error.consecutive}: ${s.processor.error.message}`));
  } else {
    chips.push(el('span', { class: 'chip' }, s.processor.lastSuccessAt ? `Processed ${ago(s.processor.lastSuccessAt)}` : 'Processor has not run yet'));
  }
  if (s.briefs && s.briefs.failing) {
    chips.push(el('span', { class: 'chip warn', title: s.briefs.error.message }, 'Project briefs not updating; memory is still searchable'));
  } else if (s.counts.briefs) {
    chips.push(el('span', { class: 'chip' }, el('b', {}, s.counts.briefs.toLocaleString()), ` project brief${s.counts.briefs === 1 ? '' : 's'}`));
  }
  if (s.backlog.stuck) {
    chips.push(el('span', { class: 'chip warn' }, `${s.backlog.stuck} events not yet processed (oldest ${ago(s.backlog.stuckOldestAt)})`));
  }
  const running = s.backlog.events - s.backlog.stuck;
  if (running > 0) chips.push(el('span', { class: 'chip' }, `${running} events in requests still running`));
  if (s.lastHookError) chips.push(el('span', { class: 'chip warn', title: s.lastHookError.message }, `Capture error ${ago(s.lastHookError.at)}`));
  $('health').replaceChildren(...chips);

  const sig = s.projects.map((p) => p.project).join('|');
  if (sig !== knownProjects) {
    knownProjects = sig;
    const sel = $('f-project');
    sel.replaceChildren(el('option', { value: '' }, 'All projects'), ...s.projects.map((p) => el('option', { value: p.project }, `${p.project} (${p.n.toLocaleString()})`)));
    sel.value = state.filters.project;
    const types = $('f-type');
    const keep = [...types.options].slice(0, 3);
    types.replaceChildren(...keep, ...s.types.map((t) => el('option', { value: t.type }, `${label(t.type)} (${t.n.toLocaleString()})`)));
    types.value = state.filters.type;
  }
}

// ---- timeline ------------------------------------------------------------------------------

function detailNode(d) {
  const box = el('div', { class: 'detail' });
  const para = (t) => t && box.append(el('p', {}, t));
  const list = (title, items, code) => {
    if (!Array.isArray(items) || !items.length) return;
    box.append(el('h4', {}, title), el('ul', {}, items.map((i) => el('li', {}, code ? el('code', {}, String(i)) : String(i)))));
  };
  if (d.kind === 'observation') {
    if (d.subtitle) box.append(el('p', { class: 'muted' }, d.subtitle));
    para(d.narrative);
    list('Facts', d.facts);
    list('Files modified', d.files_modified, true);
    list('Files read', d.files_read, true);
    if (Array.isArray(d.concepts) && d.concepts.length) box.append(el('div', { class: 'tags' }, d.concepts.map((c) => el('span', { class: 'tag' }, c))));
  } else if (d.kind === 'summary') {
    for (const [k, t] of [['request', 'Request'], ['investigated', 'Investigated'], ['learned', 'Learned'], ['completed', 'Completed'], ['next_steps', 'Next steps'], ['notes', 'Notes']]) {
      if (d[k]) box.append(el('h4', {}, t), el('p', {}, d[k]));
    }
  } else {
    para(d.text);
  }
  const where = [
    `#${d.kind === 'summary' ? 'S' : ''}${d.id}`,
    d.project,
    fullFmt.format(new Date(d.created_at_epoch)),
    d.session_id && `session ${d.session_id.slice(0, 8)}`,
    d.session && d.session.branch && `branch ${d.session.branch}`,
    d.source && d.source !== 'amem' && `from ${d.source}`,
  ].filter(Boolean).join(' · ');
  box.append(el('p', { class: 'meta' }, where));
  return box;
}

function rowNode(r, fresh) {
  const row = el('div', { class: `row${fresh ? ' fresh' : ''}` });
  const detailId = `d-${r.kind}-${r.id}`;
  const head = el('button', { class: 'row-head', type: 'button', 'aria-expanded': 'false', 'aria-controls': detailId },
    el('span', { class: 'time' }, timeFmt.format(new Date(r.at))),
    el('span', { class: `icon ${r.type}`, 'aria-hidden': 'true' }, ICON[r.type] || '·'),
    el('span', {}, el('div', { class: 'title' }, r.title.length > 300 ? `${r.title.slice(0, 300)}…` : r.title), el('div', { class: 'meta' }, `${label(r.type)} · ${r.project}`)),
    el('span', { class: 'chev', 'aria-hidden': 'true' }, '›'),
  );
  head.addEventListener('click', async () => {
    const open = head.getAttribute('aria-expanded') === 'true';
    const existing = row.querySelector('.detail');
    if (open) {
      head.setAttribute('aria-expanded', 'false');
      if (existing) existing.hidden = true;
      return;
    }
    head.setAttribute('aria-expanded', 'true');
    if (existing) {
      existing.hidden = false;
      return;
    }
    try {
      const d = await api('/api/item', { kind: r.kind, id: r.id });
      const node = detailNode(d);
      node.id = detailId;
      row.append(node);
    } catch (e) {
      row.append(el('div', { class: 'detail', id: detailId }, el('p', { class: 'error' }, `Could not load details: ${e.message}`)));
    }
  });
  row.append(head);
  return row;
}

function dayGroup(at) {
  const name = dayName(at);
  const id = `day-${new Date(at).toDateString().replace(/\W/g, '')}`;
  let g = document.getElementById(id);
  if (!g) {
    g = el('div', { id, class: 'day-group' }, el('div', { class: 'day' }, el('h2', {}, name), el('span', {})), el('div', { class: 'rows' }));
    // Groups stay newest-first: insert before the first group with an older day.
    const groups = [...$('feed').children];
    const later = groups.find((x) => Number(x.dataset.at) < new Date(at).setHours(0, 0, 0, 0));
    g.dataset.at = String(new Date(at).setHours(0, 0, 0, 0));
    $('feed').insertBefore(g, later || null);
  }
  return g;
}
function countDay(g) {
  const n = g.querySelectorAll('.row').length;
  g.querySelector('.day span').textContent = `${n} loaded`;
}

function appendRows(items, { prepend = false, fresh = false } = {}) {
  const list = prepend ? [...items].reverse() : items;
  const touched = new Set();
  for (const r of list) {
    const k = keyOf(r);
    if (state.seen.has(k)) continue;
    state.seen.add(k);
    const g = dayGroup(r.at);
    const rows = g.querySelector('.rows');
    if (prepend) rows.prepend(rowNode(r, fresh));
    else rows.append(rowNode(r, fresh));
    touched.add(g);
  }
  touched.forEach(countDay);
}

async function loadFeed(reset) {
  if (state.loading) return;
  if (!reset && !state.next) return;
  state.loading = true;
  $('feed-end').textContent = 'Loading…';
  try {
    if (reset) {
      state.seen.clear();
      state.pending = [];
      state.newest = null;
      $('feed').replaceChildren();
      $('new-banner').hidden = true;
    }
    const res = await api('/api/feed', { ...filterParams(), before: reset ? '' : state.next });
    if (reset && res.items[0]) state.newest = keyOf(res.items[0]);
    appendRows(res.items);
    state.next = res.next;
    if (!state.seen.size) {
      $('feed').replaceChildren(el('div', { class: 'empty' }, state.filters.q ? `Nothing matches "${state.filters.q}".` : 'No memory recorded yet.'));
    }
    $('feed-end').textContent = state.next ? '' : state.seen.size ? 'That is everything.' : '';
  } catch (e) {
    $('feed').replaceChildren(el('div', { class: 'error' }, `Could not load memory: ${e.message}`));
    $('feed-end').textContent = '';
  } finally {
    state.loading = false;
  }
}

async function pollFeed() {
  if (!state.newest || state.loading) return;
  const res = await api('/api/feed', { ...filterParams(), after: state.newest, limit: 200 });
  if (!res.items.length) return;
  state.newest = keyOf(res.items[0]);
  // Near the top: show new rows at once. Scrolled down: hold them behind a banner so the page does not jump.
  if (window.scrollY < 200) appendRows(res.items, { prepend: true, fresh: true });
  else {
    state.pending = [...res.items, ...state.pending];
    const b = $('new-banner');
    b.textContent = `${state.pending.length} new — show`;
    b.hidden = false;
  }
}

// ---- sessions & work -----------------------------------------------------------------------

async function loadSessions() {
  try {
    const rows = await api('/api/sessions', { project: state.filters.project, limit: 100 });
    $('sessions').replaceChildren(...(rows.length ? rows.map((s) => el('div', { class: 'card' },
      el('h3', {}, s.project, s.live ? el('span', { class: 'badge live' }, 'live') : s.ended_at_epoch ? el('span', { class: 'badge' }, 'ended') : el('span', { class: 'badge' }, 'idle'),
        s.branch && el('span', { class: 'badge' }, s.branch)),
      el('div', { class: 'meta' }, `${s.session_id.slice(0, 8)} · ${s.cwd || ''} · started ${fullFmt.format(new Date(s.started_at_epoch))} · active ${ago(s.last_seen_epoch)}`),
      el('div', { class: 'meta' }, `${s.prompt_count} prompts · ${s.observations} observations · ${s.summaries} summaries`),
      s.last_prompt && el('p', { class: 'prompt' }, `Last ask: ${s.last_prompt.length > 400 ? `${s.last_prompt.slice(0, 400)}…` : s.last_prompt}`),
    )) : [el('div', { class: 'empty' }, 'No sessions captured yet.')]));
  } catch (e) {
    $('sessions').replaceChildren(el('div', { class: 'error' }, `Could not load sessions: ${e.message}`));
  }
}

const kvText = (obj, skip) => Object.entries(obj).filter(([k]) => !skip.includes(k))
  .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join(' · ');
// Long values are cut to three lines; click or Enter shows the rest.
function kvNode(tag, obj, skip) {
  const text = kvText(obj, skip);
  if (!text) return null;
  if (text.length < 240) return el(tag, { class: 'kv' }, text);
  const n = el(tag, { class: 'kv clamp', tabindex: '0', role: 'button', 'aria-expanded': 'false', title: 'Show all' }, text);
  const toggle = () => n.setAttribute('aria-expanded', String(n.classList.toggle('clamp') === false));
  n.addEventListener('click', toggle);
  n.addEventListener('keydown', (e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), toggle()));
  return n;
}

async function loadWork() {
  try {
    const lists = await api('/api/work', { project: state.filters.project, closed: $('w-closed').checked ? '1' : '' });
    $('work').replaceChildren(...(lists.length ? lists.map((l) => el('div', { class: 'card' },
      el('h3', {}, l.list, el('span', { class: 'badge' }, l.project), !l.open && el('span', { class: 'badge closed' }, 'closed')),
      el('div', { class: 'meta' }, `updated ${ago(l.updatedAt)}`),
      kvNode('p', l.state, []),
      l.items.length ? el('ul', { class: 'items' }, l.items.map((i) => el('li', {},
        el('span', { class: `status ${i.status || 'todo'}` }, i.status || 'todo'),
        el('span', {}, el('div', {}, i.task), kvNode('div', i, ['task', 'status', 'open']))))) : null,
    )) : [el('div', { class: 'empty' }, 'No open work.')]));
  } catch (e) {
    $('work').replaceChildren(el('div', { class: 'error' }, `Could not load work state: ${e.message}`));
  }
}

// ---- projects ------------------------------------------------------------------------------
// One project at a time: its compressed brief at the top, then its sittings (one session on one
// day), newest first. Opening a sitting lists the requests inside it.

const BRIEF_LABELS = {
  architecture: 'How it works', decisions: 'Decisions', gotchas: 'Gotchas', conventions: 'Conventions',
  open_work: 'Open work', recent: 'Recent',
};
const dayLong = new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
function dayTitle(day) {
  // "2026-12-11" is a local calendar day; parse it as local midnight, never as UTC.
  const [y, m, d] = day.split('-').map(Number);
  return dayLong.format(new Date(y, m - 1, d));
}
const count = (n) => Number(n).toLocaleString();

let projectRows = [];

async function loadProjects() {
  try {
    const rows = await api('/api/projects');
    projectRows = rows;
    renderProjectList();
    if (rows.length && !rows.some((r) => r.project === state.filters.project)) {
      // Nothing chosen (or a link to a project that is gone): open the most recent one.
      selectProject(rows[0].project, { push: false });
    } else if (state.filters.project) {
      loadProject(state.filters.project);
    }
  } catch (e) {
    $('projects').replaceChildren(el('div', { class: 'error' }, `Could not load projects: ${e.message}`));
  }
}

function renderProjectList() {
  const q = $('p-search').value.trim().toLowerCase();
  const shown = projectRows.filter((p) => !q || p.project.toLowerCase().includes(q) || p.cwds.some((c) => c.toLowerCase().includes(q)));
  if (!shown.length) {
    $('projects').replaceChildren(el('div', { class: 'empty' }, projectRows.length ? 'No project matches that filter.' : 'No memory recorded yet.'));
    return;
  }
  $('projects').replaceChildren(...shown.map((p) => {
    const selected = p.project === state.filters.project;
    const b = el('button', {
      class: `pitem${selected ? ' selected' : ''}`, type: 'button', role: 'listitem',
      'aria-current': selected ? 'true' : 'false',
    },
      el('span', { class: 'pname' }, p.project),
      el('span', { class: 'pmeta' }, `${count(p.observations)} obs · ${count(p.summaries)} req · ${count(p.sessions)} sessions`),
      el('span', { class: 'pmeta' }, p.lastAt ? `active ${ago(p.lastAt)}` : 'no activity'),
      briefBadge(p),
    );
    b.addEventListener('click', () => selectProject(p.project));
    return b;
  }));
}

function briefBadge(p) {
  if (!p.brief) return el('span', { class: 'badge todo' }, p.pending ? `${count(p.pending)} waiting` : 'no brief');
  if (p.brief.empty) return el('span', { class: 'badge' }, 'brief empty');
  if (p.pending) return el('span', { class: 'badge warn' }, `brief +${count(p.pending)} new`);
  return el('span', { class: 'badge ok' }, 'brief current');
}

function selectProject(name, { push = true } = {}) {
  state.filters.project = name || '';
  $('f-project').value = state.filters.project;
  if (push) writeHash();
  renderProjectList();
  if (name) loadProject(name);
}

async function loadProject(name) {
  const box = $('project-detail');
  box.replaceChildren(el('div', { class: 'empty' }, 'Loading…'));
  try {
    const p = await api('/api/project', { project: name });
    box.replaceChildren(projectHead(p), briefBlock(p), sittingsBlock(p));
    // Record what is on screen, so the poll below does not replace a panel that is already current
    // (which would close open sittings and throw away scroll position).
    projectSig = projectSignature(p);
  } catch (e) {
    box.replaceChildren(el('div', { class: 'error' }, `Could not load ${name}: ${e.message}`));
  }
}

// What the panel shows. A new sitting always means new summaries or observations, so the counts in
// the list payload are enough to notice one; the project payload adds nothing the list lacks.
function projectSignature(p) {
  return `${p.observations}:${p.summaries}:${p.pending}:${p.brief?.updatedAt ?? 0}`;
}

function projectHead(p) {
  const plural = (n, word) => `${count(n)} ${word}${n === 1 ? '' : 's'}`;
  const chips = [
    el('span', { class: 'chip' }, el('b', {}, count(p.observations)), p.observations === 1 ? ' observation' : ' observations'),
    el('span', { class: 'chip' }, el('b', {}, count(p.summaries)), p.summaries === 1 ? ' request' : ' requests'),
    el('span', { class: 'chip' }, el('b', {}, count(p.sessions)), p.sessions === 1 ? ' session' : ' sessions'),
    el('span', { class: 'chip' }, el('b', {}, plural(p.days.length, 'day'))),
    p.lastAt && el('span', { class: 'chip' }, `last active ${ago(p.lastAt)}`),
    p.firstAt && el('span', { class: 'chip' }, `first ${ago(p.firstAt)}`),
  ].filter(Boolean);
  const where = [
    ...p.cwds.slice(0, 2).map((c) => el('code', { class: 'path' }, c)),
    ...p.branches.slice(0, 4).map((b) => el('span', { class: 'badge' }, b)),
  ];
  return el('div', { class: 'phead' },
    el('h1', {}, p.project),
    where.length ? el('div', { class: 'where' }, ...where) : null,
    el('div', { class: 'health' }, ...chips),
    el('div', { class: 'jump' },
      el('button', { class: 'ghost', type: 'button', onclick: () => openInTimeline(p.project) }, 'Open in timeline'),
      el('button', { class: 'ghost', type: 'button', onclick: () => openInWork(p.project) }, 'Work state'),
    ),
  );
}

function openInTimeline(name) {
  state.filters = { q: '', project: name, type: '', from: '', to: '' };
  syncInputs();
  showTab('timeline');
}
function openInWork(name) {
  state.filters = { q: '', project: name, type: '', from: '', to: '' };
  syncInputs();
  showTab('work');
}

function briefBlock(p) {
  const section = el('section', { class: 'brief' });
  const head = el('div', { class: 'brief-head' },
    el('h2', {}, 'Project brief'),
    p.brief
      ? el('span', { class: 'meta' }, `updated ${ago(p.brief.updatedAt)} · memory since ${dayTitle(localDay(p.brief.since))}`)
      : null,
    p.pending ? el('span', { class: 'badge warn' }, `${count(p.pending)} not in it yet`) : null,
  );
  section.append(head);
  if (!p.brief) {
    section.append(el('p', { class: 'muted' },
      p.pending
        ? `${count(p.pending)} records are waiting for the first brief of this project. Until it is written, the sittings below are the memory.`
        : 'Nothing worth keeping has been recorded for this project, so it has no brief.'));
    return section;
  }
  const b = p.brief.brief;
  if (b.overview) section.append(el('p', { class: 'overview' }, b.overview));
  const grid = el('div', { class: 'brief-grid' });
  for (const [key, title] of Object.entries(BRIEF_LABELS)) {
    const items = b[key] || [];
    if (!items.length) continue;
    grid.append(el('div', { class: 'brief-col' }, el('h4', {}, title), el('ul', {}, items.map((s) => el('li', {}, s)))));
  }
  if (grid.children.length) section.append(grid);
  return section;
}

// "2026-12-11" in this browser's local calendar, matching the day the server grouped by.
function localDay(at) {
  const d = new Date(at);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function sittingsBlock(p) {
  const section = el('section', { class: 'sittings' });
  section.append(el('div', { class: 'brief-head' }, el('h2', {}, 'Sittings'), el('span', { class: 'meta' }, `${count(p.days.length)} days, newest first`)));
  if (!p.days.length) {
    section.append(el('p', { class: 'muted' }, 'No request summaries or observations yet.'));
    return section;
  }
  const wrap = el('div', { class: 'days' });
  for (const d of p.days) {
    const rows = el('div', { class: 'rows' });
    for (const s of d.sessions) rows.append(sittingRow(p.project, s));
    wrap.append(el('div', { class: 'day-group' }, el('div', { class: 'day' }, el('h2', {}, dayTitle(d.day)), el('span', {}, `${d.sessions.length} sitting${d.sessions.length === 1 ? '' : 's'}`)), rows));
  }
  section.append(wrap);
  return section;
}

function sittingRow(project, s) {
  const row = el('div', { class: 'row' });
  const detailId = `ps-${project}-${s.day}-${s.session_id || 'none'}`.replace(/[^\w-]/g, '_');
  const when = `${timeFmt.format(new Date(s.firstAt))}–${timeFmt.format(new Date(s.lastAt))}`;
  const head = el('button', { class: 'row-head', type: 'button', 'aria-expanded': 'false', 'aria-controls': detailId },
    el('span', { class: 'time' }, when),
    el('span', { class: 'icon summary', 'aria-hidden': 'true' }, 'S'),
    el('span', {},
      el('div', { class: 'title' }, s.title || '(no request text)'),
      el('div', { class: 'meta' }, [
        s.session_id ? `session ${s.session_id.slice(0, 8)}` : 'no session id',
        `${s.requests} request${s.requests === 1 ? '' : 's'}`,
        `${s.observations} observations`,
        s.branch && `on ${s.branch}`,
      ].filter(Boolean).join(' · ')),
    ),
    el('span', { class: 'chev', 'aria-hidden': 'true' }, '›'),
  );
  // append() would print a null child as the text "null"; only add the badge when there is one.
  if (s.live) head.append(el('span', { class: 'badge live' }, 'live'));
  head.addEventListener('click', async () => {
    const open = head.getAttribute('aria-expanded') === 'true';
    const existing = row.querySelector('.detail');
    head.setAttribute('aria-expanded', String(!open));
    if (existing) {
      existing.hidden = open;
      return;
    }
    const detail = el('div', { class: 'detail', id: detailId }, el('p', { class: 'muted' }, 'Loading…'));
    row.append(detail);
    try {
      const data = await api('/api/project-session', { project, session: s.session_id || '', day: s.day });
      detail.replaceChildren(...requestNodes(data.requests));
    } catch (e) {
      detail.replaceChildren(el('p', { class: 'error' }, `Could not load this sitting: ${e.message}`));
    }
  });
  row.append(head);
  return row;
}

function requestNodes(requests) {
  if (!requests.length) return [el('p', { class: 'muted' }, 'No requests recorded in this sitting.')];
  const out = [];
  for (const r of requests) {
    const block = el('div', { class: 'request' });
    block.append(el('div', { class: 'req-head' },
      el('span', { class: 'time' }, timeFmt.format(new Date(r.at))),
      el('span', { class: 'req-title' }, r.summary?.request || '(no request summary)'),
      r.summaries > 1 ? el('span', { class: 'badge' }, `${r.summaries} summaries`) : null,
    ));
    if (r.summary) block.append(summaryDetail(r.summary.id));
    if (r.observations.length) {
      block.append(el('ul', { class: 'obs-list' }, r.observations.map((o) => observationItem(o))));
    }
    out.push(block);
  }
  return out;
}

// The summary text is loaded only when its request is looked at.
function summaryDetail(id) {
  const box = el('div', { class: 'sum-text' });
  const load = async () => {
    try {
      const d = await api('/api/item', { kind: 'summary', id });
      box.replaceChildren(...[['investigated', 'Looked at'], ['learned', 'Learned'], ['completed', 'Completed'], ['next_steps', 'Next steps'], ['notes', 'Notes']]
        .filter(([k]) => d[k])
        .map(([k, label]) => el('p', {}, el('b', {}, `${label}: `), d[k])));
      if (!box.children.length) box.append(el('p', { class: 'muted' }, 'This summary has no further text.'));
    } catch (e) {
      box.replaceChildren(el('p', { class: 'error' }, `Could not load summary: ${e.message}`));
    }
  };
  load();
  return box;
}

function observationItem(o) {
  const li = el('li', {},
    el('span', { class: `icon ${o.type}`, 'aria-hidden': 'true' }, ICON[o.type] || '·'),
    el('span', { class: 'obs-body' },
      el('div', { class: 'obs-title' }, o.title || '(untitled)'),
      o.subtitle ? el('div', { class: 'meta' }, o.subtitle) : null,
      el('div', { class: 'meta' }, label(o.type)),
    ),
    el('span', { class: 'chev', 'aria-hidden': 'true' }, '›'),
  );
  li.tabIndex = 0;
  li.setAttribute('role', 'button');
  li.setAttribute('aria-expanded', 'false');
  const toggle = async () => {
    const open = li.getAttribute('aria-expanded') === 'true';
    const existing = li.querySelector('.detail');
    li.setAttribute('aria-expanded', String(!open));
    if (existing) {
      existing.hidden = open;
      return;
    }
    const detail = el('div', { class: 'detail' });
    li.append(detail);
    try {
      detail.append(detailNode(await api('/api/item', { kind: 'observation', id: o.id })));
    } catch (e) {
      detail.append(el('p', { class: 'error' }, `Could not load: ${e.message}`));
    }
  };
  li.addEventListener('click', toggle);
  li.addEventListener('keydown', (e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), toggle()));
  return li;
}

// ---- wiring --------------------------------------------------------------------------------

function showTab(tab) {
  state.tab = tab;
  for (const b of document.querySelectorAll('[role=tab]')) b.setAttribute('aria-selected', String(b.dataset.tab === tab));
  for (const p of document.querySelectorAll('.tab-panel')) p.hidden = p.id !== `tab-${tab}`;
  writeHash();
  if (tab === 'projects') loadProjects();
  if (tab === 'sessions') loadSessions();
  if (tab === 'work') loadWork();
}

function applyFilters() {
  state.filters = {
    q: $('f-q').value.trim(), project: $('f-project').value, type: $('f-type').value, from: $('f-from').value, to: $('f-to').value,
  };
  writeHash();
  loadFeed(true);
  if (state.tab === 'projects') loadProjects();
  if (state.tab === 'sessions') loadSessions();
  if (state.tab === 'work') loadWork();
}

let searchTimer;
function syncInputs() {
  $('f-q').value = state.filters.q;
  $('f-from').value = state.filters.from;
  $('f-to').value = state.filters.to;
  $('f-project').value = state.filters.project;
  $('f-type').value = state.filters.type;
}

function init() {
  readHash();
  syncInputs();
  // A pasted or edited link (#q=…&project=…) applies without a reload.
  window.addEventListener('hashchange', () => {
    readHash();
    syncInputs();
    showTab(state.tab);
    loadFeed(true);
  });
  for (const b of document.querySelectorAll('[role=tab]')) b.addEventListener('click', () => showTab(b.dataset.tab));
  $('f-q').addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(applyFilters, 250);
  });
  for (const id of ['f-project', 'f-type', 'f-from', 'f-to']) $(id).addEventListener('change', applyFilters);
  $('filters').addEventListener('submit', (e) => {
    e.preventDefault();
    applyFilters();
  });
  $('f-clear').addEventListener('click', () => {
    for (const id of ['f-q', 'f-from', 'f-to']) $(id).value = '';
    $('f-project').value = '';
    $('f-type').value = '';
    applyFilters();
  });
  $('w-closed').addEventListener('change', loadWork);
  $('p-search').addEventListener('input', renderProjectList);
  $('new-banner').addEventListener('click', () => {
    appendRows(state.pending, { prepend: true, fresh: true });
    state.pending = [];
    $('new-banner').hidden = true;
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });
  new IntersectionObserver((entries) => {
    if (entries.some((e) => e.isIntersecting)) loadFeed(false);
  }, { rootMargin: '600px' }).observe($('feed-end'));

  loadStatus().catch(() => {});
  showTab(state.tab);
  loadFeed(true);

  setInterval(async () => {
    try {
      await Promise.all([
        loadStatus(),
        state.tab === 'timeline' ? pollFeed() : state.tab === 'sessions' ? loadSessions() : state.tab === 'projects' ? pollProject() : null,
      ]);
      $('live').classList.remove('off');
      $('live-text').textContent = 'Live';
    } catch {
      $('live').classList.add('off');
      $('live-text').textContent = 'Offline';
    }
  }, POLL_MS);
}

// New memory shows up in the list and brief without a reload; an open sitting is left alone.
let projectSig = '';
async function pollProject() {
  const rows = await api('/api/projects');
  projectRows = rows;
  renderProjectList();
  if (!state.filters.project) return;
  const p = rows.find((r) => r.project === state.filters.project);
  if (!p || projectSignature(p) === projectSig) return;
  loadProject(state.filters.project);
}
document.addEventListener('DOMContentLoaded', init);
