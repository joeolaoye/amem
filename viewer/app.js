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
  state.tab = ['timeline', 'sessions', 'work'].includes(h.get('tab')) ? h.get('tab') : 'timeline';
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

// ---- wiring --------------------------------------------------------------------------------

function showTab(tab) {
  state.tab = tab;
  for (const b of document.querySelectorAll('[role=tab]')) b.setAttribute('aria-selected', String(b.dataset.tab === tab));
  for (const p of document.querySelectorAll('.tab-panel')) p.hidden = p.id !== `tab-${tab}`;
  writeHash();
  if (tab === 'sessions') loadSessions();
  if (tab === 'work') loadWork();
}

function applyFilters() {
  state.filters = {
    q: $('f-q').value.trim(), project: $('f-project').value, type: $('f-type').value, from: $('f-from').value, to: $('f-to').value,
  };
  writeHash();
  loadFeed(true);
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
      await Promise.all([loadStatus(), state.tab === 'timeline' ? pollFeed() : state.tab === 'sessions' ? loadSessions() : null]);
      $('live').classList.remove('off');
      $('live-text').textContent = 'Live';
    } catch {
      $('live').classList.add('off');
      $('live-text').textContent = 'Offline';
    }
  }, POLL_MS);
}
document.addEventListener('DOMContentLoaded', init);
