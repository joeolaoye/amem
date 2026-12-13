import type { Db } from './db.ts';
import { HIDDEN_TYPES, ICON, ago, oneLine } from './context.ts';
import { currentBrief, hasBriefContent, localDay, pendingBriefs, renderBrief } from './brief.ts';
import { listProjects, projectOverview } from './projects.ts';
import { redactString, redactValue } from './redact.ts';
import { foldEntries, isOpenItem, isOpenList, type Fields, type WorkList } from './workstate.ts';

// Everything here returns plain text for the model: short index lines first, details on request.

export class RecallError extends Error {}

const OBS_TYPES = ['discovery', 'bugfix', 'feature', 'refactor', 'change', 'decision', 'security_alert', 'security_note', 'gotcha'];

type ObsRow = {
  id: number; session_id: string | null; project: string; type: string; title: string | null; subtitle: string | null;
  narrative: string | null; facts: string | null; concepts: string | null; files_read: string | null; files_modified: string | null;
  created_at_epoch: number; source: string;
};
type SumRow = {
  id: number; session_id: string | null; project: string; request: string | null; investigated: string | null; learned: string | null;
  completed: string | null; next_steps: string | null; notes: string | null; created_at_epoch: number; source: string;
};

const stamp = (at: number) => new Date(at).toISOString().slice(0, 16).replace('T', ' ');
const obsLine = (o: { id: number; type: string; title: string | null; project: string; created_at_epoch: number }) =>
  `${o.id} ${stamp(o.created_at_epoch)} ${ICON[o.type] ?? '·'} ${oneLine(o.title ?? '(untitled)', 160)} [${o.project}]`;
const sumLine = (s: { id: number; request: string | null; project: string; created_at_epoch: number }) =>
  `S${s.id} ${stamp(s.created_at_epoch)} ${oneLine(s.request ?? '', 200)} [${s.project}]`;

// Turns free text into an FTS5 query: every word quoted (so punctuation and keywords are inert).
// all=true needs every word; otherwise any word matches.
export function ftsQuery(text: string, all: boolean): string | null {
  const words = text.match(/[\p{L}\p{N}_]+/gu)?.slice(0, 24) ?? [];
  if (!words.length) return null;
  return words.map((w) => `"${w}"`).join(all ? ' ' : ' OR ');
}

function sinceEpoch(since: string | undefined): number | null {
  if (!since) return null;
  const t = Date.parse(since);
  if (Number.isNaN(t)) throw new RecallError(`since must be a date like 2026-12-01, got "${since}"`);
  return t;
}

export type SearchArgs = { query?: string; project?: string; type?: string; since?: string; limit?: number; kind?: 'all' | 'observations' | 'summaries' };

export function search(db: Db, a: SearchArgs): string {
  const limit = Math.min(Math.max(Math.trunc(a.limit ?? 20), 1), 100);
  const since = sinceEpoch(a.since);
  const kind = a.kind ?? 'all';
  const filters = (alias: string) =>
    `(?1 IS NULL OR ${alias}.project = ?1) AND (?2 IS NULL OR ${alias}.created_at_epoch >= ?2)`;
  const typeFilter = '(?3 IS NULL OR o.type = ?3)';
  const project = a.project ?? null;
  const type = a.type ?? null;

  const run = (q: string | null) => {
    const obs = kind === 'summaries' ? [] : q
      ? (db.prepare(
          `SELECT o.id, o.type, o.title, o.project, o.created_at_epoch FROM observations_fts f JOIN observations o ON o.id = f.rowid
           WHERE observations_fts MATCH ?4 AND ${filters('o')} AND ${typeFilter} AND o.type NOT IN ('skip','skip_summary')
           ORDER BY bm25(observations_fts) LIMIT ?5`,
        ).all(project, since, type, q, limit) as ObsRow[])
      : (db.prepare(
          `SELECT o.id, o.type, o.title, o.project, o.created_at_epoch FROM observations o
           WHERE ${filters('o')} AND ${typeFilter} AND o.type NOT IN ('skip','skip_summary')
           ORDER BY o.created_at_epoch DESC LIMIT ?4`,
        ).all(project, since, type, limit) as ObsRow[]);
    const sumLimit = kind === 'summaries' ? limit : Math.ceil(limit / 2);
    const sums = kind === 'observations' || type ? [] : q
      ? (db.prepare(
          `SELECT s.id, s.request, s.project, s.created_at_epoch FROM summaries_fts f JOIN summaries s ON s.id = f.rowid
           WHERE summaries_fts MATCH ?3 AND ${filters('s')} ORDER BY bm25(summaries_fts) LIMIT ?4`,
        ).all(project, since, q, sumLimit) as SumRow[])
      : (db.prepare(
          `SELECT s.id, s.request, s.project, s.created_at_epoch FROM summaries s
           WHERE ${filters('s')} AND s.request IS NOT NULL ORDER BY s.created_at_epoch DESC LIMIT ?3`,
        ).all(project, since, sumLimit) as SumRow[]);
    return { obs, sums };
  };

  const text = a.query?.trim() ?? '';
  if (text && !ftsQuery(text, true)) throw new RecallError('query has no searchable words');
  let mode = text ? 'all words' : 'most recent';
  let res = run(text ? ftsQuery(text, true) : null);
  if (text && !res.obs.length && !res.sums.length) {
    res = run(ftsQuery(text, false));
    mode = 'any word (no record had all of them)';
  }

  const scope = [project ? `project ${project}` : 'all projects', type && `type ${type}`, a.since && `since ${a.since}`].filter(Boolean).join(', ');
  if (!res.obs.length && !res.sums.length) return `No memory found for "${text}" (${scope}).`;
  const out = [`Matches for "${text || '*'}" (${scope}; ${mode}). Get details with get_observations([ids]); see surroundings with timeline(anchor).`];
  if (res.obs.length) out.push('Observations:', ...res.obs.map(obsLine));
  if (res.sums.length) out.push('Request summaries:', ...res.sums.map(sumLine));
  return out.join('\n');
}

// ---- by project ------------------------------------------------------------------------------
// Memory seen project by project: an index of projects, each project's compressed brief, and its
// sittings. The records behind them are reached with search / timeline / get_observations.

const num = (v: number) => v.toLocaleString('en-US');
const plural = (n: number, one: string, many: string) => `${num(n)} ${n === 1 ? one : many}`;
const clock = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' }).format;

export function listProjectsIndex(db: Db, now = Date.now()): string {
  const all = listProjects(db);
  if (!all.length) return 'No projects with memory yet.';
  const lines = all.map((p) => {
    const brief = p.brief
      ? p.pending
        ? `brief from ${ago(now - p.brief.updatedAt)} (${num(p.pending)} records newer than it)`
        : `brief from ${ago(now - p.brief.updatedAt)}`
      : `no brief yet (${num(p.pending)} records waiting for one)`;
    const active = p.lastAt === null ? 'never active' : `last active ${ago(now - p.lastAt)}`;
    return `${p.project} · ${plural(p.observations, 'observation', 'observations')} · ${plural(p.summaries, 'request summary', 'request summaries')} · ${plural(p.sessions, 'session', 'sessions')} · ${active} · ${brief}`;
  });
  return ['Projects with memory, most recently active first. Open one with project_brief({project}):', ...lines.map((l) => `- ${l}`)].join('\n');
}

export function projectBriefText(db: Db, project: string, now = Date.now()): string {
  const row = currentBrief(db, project);
  if (!row || !hasBriefContent(row.brief)) {
    const waiting = pendingBriefs(db).get(project)?.records ?? 0;
    return waiting
      ? `No brief for ${project} yet: ${num(waiting)} records are waiting for the next compression run. Use search({project: "${project}"}) until then.`
      : `No brief for ${project}: nothing worth keeping has been recorded for it.`;
  }
  const out = [`Project brief for ${project} (compressed from memory since ${localDay(row.since_epoch)}, updated ${ago(now - row.created_at_epoch)}).`];
  const waiting = pendingBriefs(db).get(project)?.records ?? 0;
  if (waiting) out.push(`${num(waiting)} records written since then are not in it: search({project: "${project}"}) has the latest.`);
  return [...out, renderBrief(row.brief)].join('\n');
}

// A sitting is one session on one day. Lines carry a summary id, so a sitting can be opened with timeline({anchor}).
export function projectHistoryText(db: Db, project: string, limit = 12, now = Date.now()): string {
  const o = projectOverview(db, project, now);
  if (!o) return `No memory recorded for ${project}.`;
  const sittings = o.days.flatMap((d) => d.sessions);
  if (!sittings.length) return `${project} has ${num(o.observations)} observations but no sessions to list.`;

  const shown = sittings.slice(0, limit);
  const lines = shown.map((s) => {
    const when = `${clock(s.firstAt)}–${clock(s.lastAt)}`;
    const who = [s.session_id ? `session ${s.session_id.slice(0, 8)}` : null, s.branch && `on ${s.branch}`, s.live && 'live'].filter(Boolean).join(', ');
    const anchor = s.anchor ? ` · S${s.anchor}` : '';
    return `- ${localDay(s.firstAt)} ${when} · ${who} · ${plural(s.requests, 'request', 'requests')}, ${plural(s.observations, 'observation', 'observations')}${anchor}: "${oneLine(s.title ?? '(no request text)', 140)}"`;
  });
  const days = o.days.length === 1 ? '1 day' : `${o.days.length} days`;
  const out = [
    `Sittings in ${project}, newest first (${sittings.length} in total, over ${days}). Open one with timeline({anchor}) or get_observations([ids]):`,
    ...lines,
  ];
  if (sittings.length > shown.length) out.push(`(${sittings.length - shown.length} older sittings not shown; pass a larger limit)`);
  return out.join('\n');
}

type Ref = { kind: 'obs' | 'sum'; id: number };

export function parseRef(v: unknown): Ref {
  const m = /^\s*#?(S)?(\d+)\s*$/i.exec(String(v));
  if (!m) throw new RecallError(`"${String(v)}" is not an id: use 123 for an observation or S45 for a request summary`);
  return { kind: m[1] ? 'sum' : 'obs', id: Number(m[2]) };
}

export function getObservations(db: Db, ids: unknown[]): string {
  if (!Array.isArray(ids) || !ids.length) throw new RecallError('ids must be a non-empty list');
  const refs = ids.slice(0, 30).map(parseRef);
  const out: string[] = [];
  for (const r of refs) {
    if (r.kind === 'obs') {
      const o = db.prepare('SELECT * FROM observations WHERE id = ?').get(r.id) as ObsRow | undefined;
      out.push(o ? renderObservation(o) : `${r.id}: not found`);
    } else {
      const s = db.prepare('SELECT * FROM summaries WHERE id = ?').get(r.id) as SumRow | undefined;
      out.push(s ? renderSummary(s) : `S${r.id}: not found`);
    }
  }
  if (ids.length > 30) out.push(`(only the first 30 of ${ids.length} ids were fetched)`);
  return out.join('\n\n---\n\n');
}

function list(json: string | null): string[] {
  try {
    const v = JSON.parse(json ?? '[]') as unknown;
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return json ? [json] : [];
  }
}

function renderObservation(o: ObsRow): string {
  const lines = [
    `#${o.id} ${ICON[o.type] ?? '·'} ${o.type} · ${o.project} · ${stamp(o.created_at_epoch)} UTC${o.session_id ? ` · session ${o.session_id.slice(0, 8)}` : ''}`,
    o.title ?? '(untitled)',
  ];
  if (o.subtitle) lines.push(o.subtitle);
  if (o.narrative) lines.push('', o.narrative);
  const facts = list(o.facts);
  if (facts.length) lines.push('', 'Facts:', ...facts.map((f) => `- ${f}`));
  const read = list(o.files_read);
  const modified = list(o.files_modified);
  if (modified.length) lines.push(`Files modified: ${modified.join(', ')}`);
  if (read.length) lines.push(`Files read: ${read.join(', ')}`);
  const concepts = list(o.concepts);
  if (concepts.length) lines.push(`Concepts: ${concepts.join(', ')}`);
  return lines.join('\n');
}

function renderSummary(s: SumRow): string {
  const lines = [`S${s.id} request summary · ${s.project} · ${stamp(s.created_at_epoch)} UTC`];
  for (const [label, v] of [['Request', s.request], ['Investigated', s.investigated], ['Learned', s.learned], ['Completed', s.completed], ['Next steps', s.next_steps], ['Notes', s.notes]] as const) {
    if (v) lines.push(`${label}: ${v}`);
  }
  return lines.join('\n');
}

export type TimelineArgs = { anchor?: string | number; query?: string; project?: string; before?: number; after?: number };

export function timeline(db: Db, a: TimelineArgs): string {
  let ref: Ref | null = a.anchor !== undefined && a.anchor !== '' ? parseRef(a.anchor) : null;
  if (!ref && a.query) {
    const q = ftsQuery(a.query, true);
    const hit = q && (db.prepare(
      `SELECT o.id FROM observations_fts f JOIN observations o ON o.id = f.rowid
       WHERE observations_fts MATCH ? AND (? IS NULL OR o.project = ?) ORDER BY bm25(observations_fts) LIMIT 1`,
    ).get(q, a.project ?? null, a.project ?? null) as { id: number } | undefined);
    if (!hit) return `No memory found for "${a.query}" to anchor a timeline on.`;
    ref = { kind: 'obs', id: hit.id };
  }
  if (!ref) throw new RecallError('give an anchor id (123 or S45) or a query');

  const table = ref.kind === 'obs' ? 'observations' : 'summaries';
  const anchor = db.prepare(`SELECT id, project, created_at_epoch AS at FROM ${table} WHERE id = ?`).get(ref.id) as
    | { id: number; project: string; at: number }
    | undefined;
  if (!anchor) return `${ref.kind === 'sum' ? 'S' : ''}${ref.id}: not found`;
  const before = Math.min(Math.max(Math.trunc(a.before ?? 6), 0), 50);
  const after = Math.min(Math.max(Math.trunc(a.after ?? 6), 0), 50);

  type Row = { kind: 'obs' | 'sum'; id: number; at: number; text: string };
  const side = (dir: 'before' | 'after', n: number): Row[] => {
    if (!n) return [];
    const cmp = dir === 'before' ? '<' : '>';
    const order = dir === 'before' ? 'DESC' : 'ASC';
    const obs = (db.prepare(
      `SELECT id, type, title, project, created_at_epoch FROM observations WHERE project = ? AND created_at_epoch ${cmp} ?
       ORDER BY created_at_epoch ${order}, id ${order} LIMIT ?`,
    ).all(anchor.project, anchor.at, n + 20) as ObsRow[]).filter((o) => !HIDDEN_TYPES.has(o.type));
    const sums = db.prepare(
      `SELECT id, request, project, created_at_epoch FROM summaries WHERE project = ? AND created_at_epoch ${cmp} ? AND request IS NOT NULL
       ORDER BY created_at_epoch ${order}, id ${order} LIMIT ?`,
    ).all(anchor.project, anchor.at, n) as SumRow[];
    const rows: Row[] = [
      ...obs.map((o) => ({ kind: 'obs' as const, id: o.id, at: o.created_at_epoch, text: obsLine(o) })),
      ...sums.map((s) => ({ kind: 'sum' as const, id: s.id, at: s.created_at_epoch, text: sumLine(s) })),
    ];
    rows.sort((x, y) => (dir === 'before' ? y.at - x.at : x.at - y.at));
    return rows.slice(0, n);
  };
  // Records sharing the anchor's timestamp (one request's observations) sit with it.
  const same = [
    ...(db.prepare('SELECT id, type, title, project, created_at_epoch FROM observations WHERE project = ? AND created_at_epoch = ? ORDER BY id')
      .all(anchor.project, anchor.at) as ObsRow[]).map((o) => ({ kind: 'obs' as const, id: o.id, text: obsLine(o) })),
    ...(db.prepare('SELECT id, request, project, created_at_epoch FROM summaries WHERE project = ? AND created_at_epoch = ? ORDER BY id')
      .all(anchor.project, anchor.at) as SumRow[]).map((s) => ({ kind: 'sum' as const, id: s.id, text: sumLine(s) })),
  ];
  const mark = (r: { kind: string; id: number; text: string }) => (r.kind === ref!.kind && r.id === ref!.id ? `→ ${r.text}` : `  ${r.text}`);
  return [
    `Timeline for ${anchor.project} around ${ref.kind === 'sum' ? 'S' : ''}${ref.id} (oldest first):`,
    ...side('before', before).reverse().map(mark),
    ...same.map(mark),
    ...side('after', after).map(mark),
  ].join('\n');
}

export type SaveArgs = { text: string; title?: string; type?: string; project: string; sessionId?: string; now?: number };

export function saveMemory(db: Db, a: SaveArgs): string {
  const text = redactString(String(a.text ?? '').trim());
  if (!text) throw new RecallError('text is required');
  if (text.length > 20_000) throw new RecallError('text is over 20,000 characters; save the key points instead');
  const type = a.type ?? 'discovery';
  if (!OBS_TYPES.includes(type)) throw new RecallError(`type must be one of ${OBS_TYPES.join(', ')}`);
  const title = redactString((a.title?.trim() || oneLine(text, 100)));
  const r = db.prepare(
    `INSERT INTO observations(session_id, project, type, title, narrative, facts, concepts, files_read, files_modified, created_at_epoch, source)
     VALUES (?, ?, ?, ?, ?, '[]', '["manual"]', '[]', '[]', ?, 'manual')`,
  ).run(a.sessionId ?? null, a.project, type, title, text, a.now ?? Date.now());
  return `Saved as observation ${Number(r.lastInsertRowid)} in ${a.project}: ${title}`;
}

function describeFields(f: Fields, skip: string[] = []): string {
  return Object.entries(f)
    .filter(([k]) => !skip.includes(k))
    .map(([k, v]) => `${k}=${oneLine(typeof v === 'string' ? v : JSON.stringify(v), 300)}`)
    .join('; ');
}

function renderList(l: WorkList, includeClosed: boolean): string {
  const state = describeFields(l.state);
  const lines = [`- ${l.name}${isOpenList(l) ? '' : ' (closed)'}${state ? ` — ${state}` : ''} · updated ${stamp(l.updatedAt)} UTC`];
  let hidden = 0;
  for (const [task, item] of l.items) {
    if (!includeClosed && !isOpenItem(item)) {
      hidden++;
      continue;
    }
    const rest = describeFields(item, ['task', 'status']);
    lines.push(`  - [${String(item.status ?? 'todo')}] ${task}${rest ? ` (${rest})` : ''}`);
  }
  if (hidden) lines.push(`  (${hidden} closed item${hidden > 1 ? 's' : ''} hidden; pass includeClosed=true to see them)`);
  return lines.join('\n');
}

function loadLists(db: Db, project: string): Map<string, WorkList> {
  return foldEntries(
    db.prepare('SELECT list_name, fields, created_at_epoch FROM work_state_entries WHERE project = ? ORDER BY created_at_epoch, id').all(project) as {
      list_name: string; fields: string; created_at_epoch: number;
    }[],
  );
}

export function workStateRead(db: Db, a: { project: string; list?: string; includeClosed?: boolean }): string {
  const lists = loadLists(db, a.project);
  const includeClosed = a.includeClosed ?? false;
  if (a.list) {
    const l = lists.get(a.list);
    return l ? renderList(l, includeClosed) : `No work-state list "${a.list}" in ${a.project}.`;
  }
  const shown = [...lists.values()]
    .filter((l) => !/^(?:agent-lifecycle$|__)/.test(l.name) && (includeClosed || isOpenList(l)))
    .sort((x, y) => y.updatedAt - x.updatedAt);
  if (!shown.length) return `No ${includeClosed ? '' : 'open '}work-state lists in ${a.project}.`;
  return [`Work state for ${a.project}${includeClosed ? ' (including closed)' : ' (open lists)'}:`, ...shown.map((l) => renderList(l, includeClosed))].join('\n');
}

export function workStateWrite(db: Db, a: { project: string; list: string; fields: unknown; now?: number }): string {
  const name = String(a.list ?? '').trim();
  if (!name || name.length > 120) throw new RecallError('list must be a name of 1–120 characters');
  let fields = a.fields;
  if (typeof fields === 'string') {
    try {
      fields = JSON.parse(fields);
    } catch {
      throw new RecallError('fields must be an object (or a JSON string of one)');
    }
  }
  if (!fields || typeof fields !== 'object' || Array.isArray(fields) || !Object.keys(fields).length) {
    throw new RecallError('fields must be a non-empty object, e.g. {"task": "write tests", "status": "doing"}');
  }
  const clean = redactValue(fields) as Fields;
  const json = JSON.stringify(clean);
  if (json.length > 20_000) throw new RecallError('fields are over 20,000 characters');
  db.prepare('INSERT INTO work_state_entries(project, list_name, fields, created_at_epoch) VALUES (?, ?, ?, ?)').run(
    a.project, name, json, a.now ?? Date.now(),
  );
  const l = loadLists(db, a.project).get(name)!;
  return `Recorded in ${a.project}/${name}.\n${renderList(l, false)}`;
}
