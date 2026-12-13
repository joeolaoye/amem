import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getMeta, type Db } from './db.ts';
import { briefHealth } from './brief.ts';
import { isDay, listProjects, projectOverview, sessionRequests } from './projects.ts';
import { ftsQuery } from './recall.ts';
import { foldEntries, isOpenItem, isOpenList } from './workstate.ts';
import { stuckBacklog } from './context.ts';

// Read-only web view of what amem has saved, for this machine only: it listens on 127.0.0.1,
// answers only GET, and refuses requests whose Host is not localhost (DNS-rebinding guard).
// The page renders all stored text with textContent, never as HTML.

export const DEFAULT_VIEWER_PORT = 37702;
const STATIC_DIR = join(import.meta.dirname, '..', 'viewer');
const STATIC: Record<string, [string, string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/app.css': ['app.css', 'text/css; charset=utf-8'],
};
// Kinds sort in this order when timestamps tie, so paging by (at, kind, id) is stable.
const KIND_ORDER = { summary: 0, observation: 1, prompt: 2 } as const;
type Kind = keyof typeof KIND_ORDER;
const PAGE = 60;

type FeedRow = { kind: Kind; id: number; at: number; project: string; type: string; title: string; subtitle: string | null; session_id: string | null };

class BadRequest extends Error {}

function int(v: string | null, name: string, fallback?: number): number | undefined {
  if (v === null || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new BadRequest(`${name} must be a number`);
  return Math.trunc(n);
}

// The feed reads three sources. Every statement below is a fixed string: no SQL text is assembled
// from request data, and every value is bound (%project, %from, ... are SQLite parameters). The three
// newest pages are merged in JS; taking the newest page of each source is enough, because a source's
// page is already a prefix of that source in feed order.
const SQL_FEED_OBSERVATION = `SELECT 'observation' AS kind, t.id, t.created_at_epoch AS at, t.project, t.type,
    coalesce(t.title, '(untitled)') AS title, t.subtitle, t.session_id
  FROM observations t
  WHERE t.type NOT IN ('skip','skip_summary') AND ($obsType IS NULL OR t.type = $obsType)
    AND ($project IS NULL OR t.project = $project)
    AND ($from IS NULL OR t.created_at_epoch >= $from) AND ($to IS NULL OR t.created_at_epoch < $to)
    AND ($cAt IS NULL OR t.created_at_epoch < $cAt OR (t.created_at_epoch = $cAt AND ($kindOrder > $cKind OR ($kindOrder = $cKind AND t.id < $cId))))
    AND ($aAt IS NULL OR t.created_at_epoch > $aAt OR (t.created_at_epoch = $aAt AND ($kindOrder < $aKind OR ($kindOrder = $aKind AND t.id > $aId))))
  ORDER BY t.created_at_epoch DESC, t.id DESC LIMIT $limit`;

const SQL_FEED_OBSERVATION_SEARCH = `SELECT 'observation' AS kind, t.id, t.created_at_epoch AS at, t.project, t.type,
    coalesce(t.title, '(untitled)') AS title, t.subtitle, t.session_id
  FROM observations_fts f JOIN observations t ON t.id = f.rowid
  WHERE observations_fts MATCH $match AND t.type NOT IN ('skip','skip_summary') AND ($obsType IS NULL OR t.type = $obsType)
    AND ($project IS NULL OR t.project = $project)
    AND ($from IS NULL OR t.created_at_epoch >= $from) AND ($to IS NULL OR t.created_at_epoch < $to)
    AND ($cAt IS NULL OR t.created_at_epoch < $cAt OR (t.created_at_epoch = $cAt AND ($kindOrder > $cKind OR ($kindOrder = $cKind AND t.id < $cId))))
    AND ($aAt IS NULL OR t.created_at_epoch > $aAt OR (t.created_at_epoch = $aAt AND ($kindOrder < $aKind OR ($kindOrder = $aKind AND t.id > $aId))))
  ORDER BY t.created_at_epoch DESC, t.id DESC LIMIT $limit`;

const SQL_FEED_SUMMARY = `SELECT 'summary' AS kind, t.id, t.created_at_epoch AS at, t.project, 'summary' AS type,
    t.request AS title, t.completed AS subtitle, t.session_id
  FROM summaries t
  WHERE t.request IS NOT NULL
    AND ($project IS NULL OR t.project = $project)
    AND ($from IS NULL OR t.created_at_epoch >= $from) AND ($to IS NULL OR t.created_at_epoch < $to)
    AND ($cAt IS NULL OR t.created_at_epoch < $cAt OR (t.created_at_epoch = $cAt AND ($kindOrder > $cKind OR ($kindOrder = $cKind AND t.id < $cId))))
    AND ($aAt IS NULL OR t.created_at_epoch > $aAt OR (t.created_at_epoch = $aAt AND ($kindOrder < $aKind OR ($kindOrder = $aKind AND t.id > $aId))))
  ORDER BY t.created_at_epoch DESC, t.id DESC LIMIT $limit`;

const SQL_FEED_SUMMARY_SEARCH = `SELECT 'summary' AS kind, t.id, t.created_at_epoch AS at, t.project, 'summary' AS type,
    t.request AS title, t.completed AS subtitle, t.session_id
  FROM summaries_fts f JOIN summaries t ON t.id = f.rowid
  WHERE summaries_fts MATCH $match AND t.request IS NOT NULL
    AND ($project IS NULL OR t.project = $project)
    AND ($from IS NULL OR t.created_at_epoch >= $from) AND ($to IS NULL OR t.created_at_epoch < $to)
    AND ($cAt IS NULL OR t.created_at_epoch < $cAt OR (t.created_at_epoch = $cAt AND ($kindOrder > $cKind OR ($kindOrder = $cKind AND t.id < $cId))))
    AND ($aAt IS NULL OR t.created_at_epoch > $aAt OR (t.created_at_epoch = $aAt AND ($kindOrder < $aKind OR ($kindOrder = $aKind AND t.id > $aId))))
  ORDER BY t.created_at_epoch DESC, t.id DESC LIMIT $limit`;

// Prompts have no full-text index; the LIKE filter covers them.
const SQL_FEED_PROMPT = `SELECT 'prompt' AS kind, t.id, t.created_at_epoch AS at, t.project, 'prompt' AS type,
    t.text AS title, NULL AS subtitle, t.session_id
  FROM prompts t
  WHERE ($like IS NULL OR t.text LIKE $like ESCAPE '\\')
    AND ($project IS NULL OR t.project = $project)
    AND ($from IS NULL OR t.created_at_epoch >= $from) AND ($to IS NULL OR t.created_at_epoch < $to)
    AND ($cAt IS NULL OR t.created_at_epoch < $cAt OR (t.created_at_epoch = $cAt AND ($kindOrder > $cKind OR ($kindOrder = $cKind AND t.id < $cId))))
    AND ($aAt IS NULL OR t.created_at_epoch > $aAt OR (t.created_at_epoch = $aAt AND ($kindOrder < $aKind OR ($kindOrder = $aKind AND t.id > $aId))))
  ORDER BY t.created_at_epoch DESC, t.id DESC LIMIT $limit`;

// Feed order: newest first, then a stable order for rows sharing a timestamp.
const feedOrder = (a: FeedRow, b: FeedRow) => b.at - a.at || KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || b.id - a.id;

type FeedQueries = {
  observation: ReturnType<Db['prepare']>;
  observationSearch: ReturnType<Db['prepare']>;
  summary: ReturnType<Db['prepare']>;
  summarySearch: ReturnType<Db['prepare']>;
  prompt: ReturnType<Db['prepare']>;
};

// The statement text is fixed, so each database prepares it once and the feed reuses it. Preparing
// here, away from request data, keeps the request path free of SQL construction.
const QUERIES = new WeakMap<Db, FeedQueries>();
function feedQueries(db: Db): FeedQueries {
  const cached = QUERIES.get(db);
  if (cached) return cached;
  const made: FeedQueries = {
    observation: db.prepare(SQL_FEED_OBSERVATION),
    observationSearch: db.prepare(SQL_FEED_OBSERVATION_SEARCH),
    summary: db.prepare(SQL_FEED_SUMMARY),
    summarySearch: db.prepare(SQL_FEED_SUMMARY_SEARCH),
    prompt: db.prepare(SQL_FEED_PROMPT),
  };
  for (const stmt of Object.values(made)) stmt.setAllowUnknownNamedParameters(true); // each statement uses a different subset of the parameters
  QUERIES.set(db, made);
  return made;
}

function feedWith(queries: FeedQueries, q: URLSearchParams): { items: FeedRow[]; next: string | null } {
  const project = q.get('project') || null;
  const type = q.get('type') || null; // an observation type, or 'summary' / 'prompt'
  const from = int(q.get('from'), 'from') ?? null;
  const to = int(q.get('to'), 'to') ?? null;
  const limit = Math.min(Math.max(int(q.get('limit'), 'limit', PAGE)!, 1), 200);
  const text = q.get('q')?.trim() || '';
  const match = text ? ftsQuery(text, true) : null;
  if (text && !match) throw new BadRequest('search has no searchable words');

  // Cursor: "at:kindOrder:id" of the last row already shown; rows strictly after it in feed order.
  let cAt: number | null = null, cKind = 0, cId = 0;
  const cursor = q.get('before');
  if (cursor) {
    const m = cursor.match(/^(\d+):(\d):(\d+)$/);
    if (!m) throw new BadRequest('bad cursor');
    [cAt, cKind, cId] = [Number(m[1]), Number(m[2]), Number(m[3])];
  }
  // "after" = newest key the page already has; returns only newer rows (live updates).
  let aAt: number | null = null, aKind = 0, aId = 0;
  const after = q.get('after');
  if (after) {
    const m = after.match(/^(\d+):(\d):(\d+)$/);
    if (!m) throw new BadRequest('bad after');
    [aAt, aKind, aId] = [Number(m[1]), Number(m[2]), Number(m[3])];
  }

  // Each source returns its own newest page with the same filters and cursor applied; the pages are
  // merged here. Sorting one union of all three would read every row of every table.
  const like = text ? '%' + text.replace(/[\\%_]/g, (c) => '\\' + c) + '%' : null;
  const params = { project, from, to, cAt, cKind, cId, aAt, aKind, aId, limit, obsType: type, match, like };
  const run = (stmt: ReturnType<Db['prepare']>, kind: Kind): FeedRow[] =>
    stmt.all({ ...params, kindOrder: KIND_ORDER[kind] }) as FeedRow[];
  const items: FeedRow[] = [];
  if (!type || (type !== 'summary' && type !== 'prompt')) {
    items.push(...(match ? run(queries.observationSearch, 'observation') : run(queries.observation, 'observation')));
  }
  if (!type || type === 'summary') {
    items.push(...(match ? run(queries.summarySearch, 'summary') : run(queries.summary, 'summary')));
  }
  if (!type || type === 'prompt') items.push(...run(queries.prompt, 'prompt'));

  items.sort(feedOrder);
  const merged = items.slice(0, limit);
  const last = merged[merged.length - 1];
  return { items: merged, next: merged.length === limit && last ? `${last.at}:${KIND_ORDER[last.kind]}:${last.id}` : null };
}

export function feed(db: Db, q: URLSearchParams): { items: FeedRow[]; next: string | null } {
  return feedWith(feedQueries(db), q);
}

function parseList(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

export function item(db: Db, kind: string, id: number): Record<string, unknown> | null {
  const table = kind === 'observation' ? 'observations' : kind === 'summary' ? 'summaries' : kind === 'prompt' ? 'prompts' : null;
  if (!table) throw new BadRequest('kind must be observation, summary or prompt');
  const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
  if (!row) return null;
  for (const k of ['facts', 'concepts', 'files_read', 'files_modified']) if (k in row) row[k] = parseList(row[k]);
  const session = row.session_id ? db.prepare('SELECT branch, cwd FROM sessions WHERE session_id = ?').get(String(row.session_id)) : undefined;
  return { kind, ...row, session: session ?? null };
}

export function status(db: Db, now = Date.now()): Record<string, unknown> {
  const n = (sql: string, ...a: (string | number)[]) => (db.prepare(sql).get(...a) as { n: number }).n;
  const backlog = db.prepare('SELECT count(*) AS n, min(created_at_epoch) AS t FROM events WHERE processed_at_epoch IS NULL').get() as { n: number; t: number | null };
  const stuck = stuckBacklog(db, now);
  const ok = getMeta<{ at: number }>(db, 'processor_last_success');
  const bad = getMeta<{ at: number; message: string; consecutive: number }>(db, 'processor_last_error');
  const hookErr = getMeta<{ at: number; message: string }>(db, 'last_hook_error');
  const brief = briefHealth(db);
  return {
    counts: {
      observations: n("SELECT count(*) AS n FROM observations WHERE type NOT IN ('skip','skip_summary')"),
      summaries: n('SELECT count(*) AS n FROM summaries'),
      prompts: n('SELECT count(*) AS n FROM prompts'),
      sessions: n('SELECT count(*) AS n FROM sessions'),
      today: n("SELECT count(*) AS n FROM observations WHERE created_at_epoch >= ?", new Date(now).setHours(0, 0, 0, 0)),
      projects: n('SELECT count(DISTINCT project) AS n FROM observations'),
      briefs: n('SELECT count(DISTINCT project) AS n FROM briefs'),
    },
    backlog: { events: backlog.n, oldestAt: backlog.t, stuck: stuck.n, stuckOldestAt: stuck.t },
    processor: { lastSuccessAt: ok?.at ?? null, failing: !!bad && (!ok || bad.at > ok.at), error: bad ?? null },
    briefs: { lastSuccessAt: brief.lastSuccessAt, failing: brief.failing, error: brief.error },
    lastHookError: hookErr && now - hookErr.at < 24 * 3600_000 ? hookErr : null,
    projects: db.prepare('SELECT project, count(*) AS n FROM observations GROUP BY project ORDER BY max(created_at_epoch) DESC').all(),
    types: db.prepare("SELECT type, count(*) AS n FROM observations WHERE type NOT IN ('skip','skip_summary') GROUP BY type ORDER BY n DESC").all(),
    now,
  };
}

export function sessions(db: Db, q: URLSearchParams, now = Date.now()): unknown[] {
  const project = q.get('project') || null;
  const limit = Math.min(Math.max(int(q.get('limit'), 'limit', 50)!, 1), 200);
  const rows = db.prepare(
    `SELECT s.session_id, s.project, s.cwd, s.branch, s.started_at_epoch, s.last_seen_epoch, s.last_prompt, s.prompt_count, s.ended_at_epoch,
       (SELECT count(*) FROM observations o WHERE o.session_id = s.session_id AND o.type NOT IN ('skip','skip_summary')) AS observations,
       (SELECT count(*) FROM summaries x WHERE x.session_id = s.session_id) AS summaries
     FROM sessions s WHERE ($p IS NULL OR s.project = $p) ORDER BY s.last_seen_epoch DESC LIMIT $limit`,
  ).all({ p: project, limit }) as Record<string, unknown>[];
  return rows.map((r) => ({ ...r, live: !r.ended_at_epoch && now - Number(r.last_seen_epoch) < 60 * 60_000 }));
}

export function work(db: Db, q: URLSearchParams): unknown[] {
  const project = q.get('project') || null;
  const includeClosed = q.get('closed') === '1';
  const rows = db.prepare(
    'SELECT project, list_name, fields, created_at_epoch FROM work_state_entries WHERE ($p IS NULL OR project = $p) ORDER BY created_at_epoch, id',
  ).all({ p: project }) as { project: string; list_name: string; fields: string; created_at_epoch: number }[];
  const byProject = new Map<string, typeof rows>();
  for (const r of rows) byProject.set(r.project, [...(byProject.get(r.project) ?? []), r]);
  const out: unknown[] = [];
  for (const [proj, entries] of byProject) {
    for (const l of foldEntries(entries).values()) {
      if (/^(?:agent-lifecycle$|__)/.test(l.name)) continue;
      const open = isOpenList(l);
      if (!open && !includeClosed) continue;
      const items = [...l.items.entries()].map(([task, f]) => ({ task, ...f, open: isOpenItem(f) })).filter((i) => includeClosed || i.open);
      out.push({ project: proj, list: l.name, open, state: l.state, items, updatedAt: l.updatedAt });
    }
  }
  return out.sort((a, b) => (b as { updatedAt: number }).updatedAt - (a as { updatedAt: number }).updatedAt);
}

// ---- projects ---------------------------------------------------------------------------------
// One project at a time: its brief, its sittings, and the requests inside one sitting. The memory
// tables are the source, so imported projects (no `sessions` rows) open just like live ones.

export function projectsIndex(db: Db, now = Date.now()): unknown[] {
  return listProjects(db).map((p) => ({ ...p, live: p.lastAt !== null && now - p.lastAt < 3600_000 }));
}

export function project(db: Db, name: string, now = Date.now()): unknown | null {
  return projectOverview(db, name, now);
}

// `session` is the session id, or omitted for records captured without one; `day` is YYYY-MM-DD local.
export function projectSession(db: Db, q: URLSearchParams): unknown {
  const name = q.get('project');
  if (!name) throw new BadRequest('project is required');
  const sessionId = q.get('session') || null;
  const day = q.get('day') ?? '';
  if (!isDay(day)) throw new BadRequest('day must be a date like 2026-12-11');
  const overview = projectOverview(db, name);
  if (!overview) return { error: 'no such project' };
  const sitting = overview.days.flatMap((d) => d.sessions).find((s) => s.session_id === sessionId && s.day === day);
  if (!sitting) return { error: 'no such sitting' };
  return { sitting, requests: sessionRequests(db, name, sessionId, day) };
}

function send(res: ServerResponse, code: number, body: unknown, type = 'application/json; charset=utf-8'): void {
  res.writeHead(code, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

export function createViewer(db: Db, port: number): Server {
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
  const queries = feedQueries(db);
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    try {
      if (!allowedHosts.has(String(req.headers.host))) return send(res, 421, { error: 'wrong host' });
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'read-only' });
      const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
      const file = STATIC[url.pathname];
      if (file) return send(res, 200, readFileSync(join(STATIC_DIR, file[0])), file[1]);
      const q = url.searchParams;
      switch (url.pathname) {
        case '/api/feed':
          return send(res, 200, feedWith(queries, q));
        case '/api/item': {
          const found = item(db, q.get('kind') ?? '', int(q.get('id'), 'id', 0)!);
          return found ? send(res, 200, found) : send(res, 404, { error: 'not found' });
        }
        case '/api/status':
          return send(res, 200, status(db));
        case '/api/sessions':
          return send(res, 200, sessions(db, q));
        case '/api/work':
          return send(res, 200, work(db, q));
        case '/api/projects':
          return send(res, 200, projectsIndex(db));
        case '/api/project': {
          const name = q.get('project');
          if (!name) throw new BadRequest('project is required');
          const found = project(db, name);
          return found ? send(res, 200, found) : send(res, 404, { error: 'no such project' });
        }
        case '/api/project-session':
          return send(res, 200, projectSession(db, q));
        default:
          return send(res, 404, { error: 'not found' });
      }
    } catch (e) {
      if (e instanceof BadRequest) return send(res, 400, { error: e.message });
      process.stderr.write(`amem viewer: ${req.url}: ${e instanceof Error ? e.stack : String(e)}\n`);
      return send(res, 500, { error: 'internal error' });
    }
  });
}
