import type { Db } from './db.ts';
import { currentBrief, hasBriefContent, pendingBriefs, type Brief } from './brief.ts';
import { foldEntries, isOpenList } from './workstate.ts';

// Memory organised by project, for the viewer's Projects tab and the project_* MCP tools. Rows
// are grouped by day, session and request straight from the memory tables, so imported records
// count too even though they have no row in `sessions`. A session id is not one sitting (imported
// ones run for weeks), which is why the day comes first.

const HIDDEN = "('skip','skip_summary')";
// Local day of an epoch-milliseconds column; must match the day the client groups by.
const DAY = (col: string) => `date(${col} / 1000, 'unixepoch', 'localtime')`;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export type ProjectSummary = {
  project: string;
  observations: number;
  summaries: number;
  sessions: number;
  prompts: number;
  firstAt: number | null;
  lastAt: number | null;
  cwds: string[];
  branches: string[];
  types: Record<string, number>;
  openWork: number;
  brief: { updatedAt: number; since: number; empty: boolean } | null;
  pending: number;
};

export function listProjects(db: Db): ProjectSummary[] {
  const byName = new Map<string, ProjectSummary>();
  const get = (project: string): ProjectSummary => {
    let p = byName.get(project);
    if (!p) {
      byName.set(
        project,
        (p = { project, observations: 0, summaries: 0, sessions: 0, prompts: 0, firstAt: null, lastAt: null, cwds: [], branches: [], types: {}, openWork: 0, brief: null, pending: 0 }),
      );
    }
    return p;
  };
  const span = (p: ProjectSummary, first: number | null, last: number | null) => {
    if (first !== null && (p.firstAt === null || first < p.firstAt)) p.firstAt = first;
    if (last !== null && (p.lastAt === null || last > p.lastAt)) p.lastAt = last;
  };

  type Span = { first: number | null; last: number | null };
  for (const r of db
    .prepare(`SELECT project, type, count(*) AS n, min(created_at_epoch) AS first, max(created_at_epoch) AS last FROM observations WHERE type NOT IN ${HIDDEN} GROUP BY project, type`)
    .all() as ({ project: string; type: string; n: number } & Span)[]) {
    const p = get(r.project);
    p.observations += r.n;
    p.types[r.type] = (p.types[r.type] ?? 0) + r.n;
    span(p, r.first, r.last);
  }
  for (const r of db
    .prepare('SELECT project, count(*) AS n, min(created_at_epoch) AS first, max(created_at_epoch) AS last FROM summaries WHERE request IS NOT NULL GROUP BY project')
    .all() as ({ project: string; n: number } & Span)[]) {
    const p = get(r.project);
    p.summaries = r.n;
    span(p, r.first, r.last);
  }
  for (const r of db.prepare('SELECT project, count(*) AS n FROM prompts GROUP BY project').all() as { project: string; n: number }[]) get(r.project).prompts = r.n;

  // Sessions as the memory knows them, not as the hooks table lists them. UNION deduplicates the
  // two tables in one pass, so this is one grouped query rather than two scans merged in memory.
  for (const r of db
    .prepare(
      `SELECT project, count(DISTINCT session_id) AS n FROM (
         SELECT project, session_id FROM observations WHERE type NOT IN ${HIDDEN} AND session_id IS NOT NULL
         UNION
         SELECT project, session_id FROM summaries WHERE request IS NOT NULL AND session_id IS NOT NULL
       ) GROUP BY project`,
    )
    .all() as { project: string; n: number }[]) {
    get(r.project).sessions = r.n;
  }

  // Folders and branches the hooks saw, most recently used first.
  for (const r of db
    .prepare('SELECT project, cwd, branch, max(last_seen_epoch) AS seen FROM sessions GROUP BY project, cwd, branch ORDER BY seen DESC')
    .all() as { project: string; cwd: string | null; branch: string | null; seen: number }[]) {
    const p = get(r.project);
    span(p, r.seen, r.seen);
    if (r.cwd && !p.cwds.includes(r.cwd)) p.cwds.push(r.cwd);
    if (r.branch && p.branches.length < 6 && !p.branches.includes(r.branch)) p.branches.push(r.branch);
  }

  type Entry = { project: string; list_name: string; fields: string; created_at_epoch: number };
  const entries = new Map<string, Entry[]>();
  for (const r of db.prepare('SELECT project, list_name, fields, created_at_epoch FROM work_state_entries ORDER BY created_at_epoch, id').all() as Entry[]) {
    entries.set(r.project, [...(entries.get(r.project) ?? []), r]);
  }
  for (const [project, rows] of entries) get(project).openWork = [...foldEntries(rows).values()].filter(isOpenList).length;

  for (const [project, p] of pendingBriefs(db)) get(project).pending = p.records;
  for (const r of db
    .prepare('SELECT b.project, b.brief, b.created_at_epoch, b.since_epoch FROM briefs b JOIN (SELECT project, max(id) AS id FROM briefs GROUP BY project) l ON l.id = b.id')
    .all() as { project: string; brief: string; created_at_epoch: number; since_epoch: number }[]) {
    get(r.project).brief = { updatedAt: r.created_at_epoch, since: r.since_epoch, empty: !hasBriefContent(JSON.parse(r.brief) as Brief) };
  }

  // Most recently active first.
  return [...byName.values()].sort((a, b) => (b.lastAt ?? -1) - (a.lastAt ?? -1) || a.project.localeCompare(b.project));
}

// Projects are known through any memory table, not just observations: a request summary with no
// observations still belongs to a project. The Projects view and the stats headline use this.
export function countProjects(db: Db): number {
  return (
    db.prepare(
      `SELECT count(*) AS n FROM (
         SELECT project FROM observations WHERE type NOT IN ${HIDDEN}
         UNION SELECT project FROM summaries WHERE request IS NOT NULL
         UNION SELECT project FROM prompts
         UNION SELECT project FROM sessions
         UNION SELECT project FROM work_state_entries
       )`,
    ).get() as { n: number }
  ).n;
}

export type SessionDay = {
  session_id: string | null;
  day: string;
  firstAt: number;
  lastAt: number;
  requests: number;
  observations: number;
  title: string | null;
  anchor: number | null; // id of the sitting's first request summary, to open it with timeline({anchor})
  branch: string | null;
  cwd: string | null;
  live: boolean;
  ended: boolean;
};

export type ProjectOverview = ProjectSummary & {
  brief: (NonNullable<ProjectSummary['brief']> & { brief: Brief }) | null;
  days: { day: string; sessions: SessionDay[] }[];
};

export function projectOverview(db: Db, project: string, now = Date.now()): ProjectOverview | null {
  const summary = listProjects(db).find((p) => p.project === project);
  if (!summary) return null;

  const groups = new Map<string, SessionDay>();
  const key = (sessionId: string | null, day: string) => `${sessionId ?? ''}\u0000${day}`;
  const group = (sessionId: string | null, day: string): SessionDay => {
    const k = key(sessionId, day);
    let g = groups.get(k);
    if (!g) {
      groups.set(k, (g = { session_id: sessionId, day, firstAt: Infinity, lastAt: 0, requests: 0, observations: 0, title: null, anchor: null, branch: null, cwd: null, live: false, ended: false }));
    }
    return g;
  };
  const span = (g: SessionDay, first: number, last: number) => {
    g.firstAt = Math.min(g.firstAt, first);
    g.lastAt = Math.max(g.lastAt, last);
  };

  // One query per memory table: the grouping and the sitting's title come back together, so a
  // project with hundreds of sittings costs two queries, not two hundred.
  for (const r of db
    .prepare(
      `SELECT g.session_id, g.day, g.first_at, g.last_at, g.n, s.request AS title, g.first_id
       FROM (SELECT session_id, ${DAY('created_at_epoch')} AS day, min(created_at_epoch) AS first_at,
                    max(created_at_epoch) AS last_at, count(*) AS n, min(id) AS first_id
             FROM summaries WHERE project = ? AND request IS NOT NULL GROUP BY session_id, day) g
       JOIN summaries s ON s.id = g.first_id`,
    )
    .all(project) as { session_id: string | null; day: string; first_at: number; last_at: number; n: number; title: string | null; first_id: number }[]) {
    const g = group(r.session_id, r.day);
    span(g, r.first_at, r.last_at);
    g.requests = r.n;
    g.anchor = r.first_id;
    g.title = r.title;
  }
  for (const r of db
    .prepare(
      `SELECT g.session_id, g.day, g.first_at, g.last_at, g.n, o.title
       FROM (SELECT session_id, ${DAY('created_at_epoch')} AS day, min(created_at_epoch) AS first_at,
                    max(created_at_epoch) AS last_at, count(*) AS n, min(id) AS first_id
             FROM observations WHERE project = ? AND type NOT IN ${HIDDEN} GROUP BY session_id, day) g
       JOIN observations o ON o.id = g.first_id`,
    )
    .all(project) as { session_id: string | null; day: string; first_at: number; last_at: number; n: number; title: string | null }[]) {
    const g = group(r.session_id, r.day);
    span(g, r.first_at, r.last_at);
    g.observations = r.n;
    // A day with findings but no request summary is titled by its first finding.
    if (g.requests === 0) g.title = r.title;
  }

  for (const s of db
    .prepare('SELECT session_id, cwd, branch, last_seen_epoch, ended_at_epoch FROM sessions WHERE project = ?')
    .all(project) as { session_id: string; cwd: string | null; branch: string | null; last_seen_epoch: number; ended_at_epoch: number | null }[]) {
    for (const g of groups.values()) {
      if (g.session_id !== s.session_id) continue;
      g.cwd = s.cwd;
      g.branch = s.branch;
      g.ended = s.ended_at_epoch !== null;
      g.live = s.ended_at_epoch === null && now - s.last_seen_epoch < 60 * 60_000;
    }
  }

  // Newest sitting first, then in order within each day.
  const sessions = [...groups.values()].sort((a, b) => b.firstAt - a.firstAt || a.day.localeCompare(b.day));
  const days: ProjectOverview['days'] = [];
  for (const s of sessions) {
    const last = days[days.length - 1];
    if (last && last.day === s.day) last.sessions.push(s);
    else days.push({ day: s.day, sessions: [s] });
  }

  const row = currentBrief(db, project);
  const brief = row && hasBriefContent(row.brief) ? { updatedAt: row.created_at_epoch, since: row.since_epoch, empty: false, brief: row.brief } : null;
  return { ...summary, brief, days };
}

export type RequestGroup = {
  key: string;
  at: number;
  promptNumber: number | null;
  summary: { id: number; request: string | null } | null;
  summaries: number;
  observations: { id: number; type: string; title: string | null; subtitle: string | null }[];
};

export const isDay = (s: string): boolean => DAY_RE.test(s);

// One sitting of one session: its requests in order, each with the observations written for it.
// A request is the records sharing a prompt number (or, without one, a timestamp).
export function sessionRequests(db: Db, project: string, sessionId: string | null, day: string): RequestGroup[] {
  if (!isDay(day)) throw new RangeError('day must be a date like 2026-12-11');
  const match = sessionId === null ? 'session_id IS NULL' : 'session_id = ?';
  const args = sessionId === null ? [project, day] : [project, sessionId, day];
  const groups = new Map<string, RequestGroup>();
  const group = (promptNumber: number | null, at: number): RequestGroup => {
    const k = promptNumber === null ? `t${at}` : `p${promptNumber}`;
    let g = groups.get(k);
    if (!g) groups.set(k, (g = { key: k, at, promptNumber, summary: null, summaries: 0, observations: [] }));
    g.at = Math.min(g.at, at);
    return g;
  };
  // Summaries first: the earliest summary of a request is the one that states the request.
  for (const r of db
    .prepare(
      `SELECT id, prompt_number, created_at_epoch, request FROM summaries
       WHERE project = ? AND ${match} AND ${DAY('created_at_epoch')} = ? AND request IS NOT NULL ORDER BY id`,
    )
    .all(...args) as { id: number; prompt_number: number | null; created_at_epoch: number; request: string | null }[]) {
    const g = group(r.prompt_number, r.created_at_epoch);
    g.summary ??= { id: r.id, request: r.request };
    g.summaries++;
  }
  for (const r of db
    .prepare(
      `SELECT id, prompt_number, created_at_epoch, type, title, subtitle FROM observations
       WHERE project = ? AND ${match} AND ${DAY('created_at_epoch')} = ? AND type NOT IN ${HIDDEN} ORDER BY id`,
    )
    .all(...args) as { id: number; prompt_number: number | null; created_at_epoch: number; type: string; title: string | null; subtitle: string | null }[]) {
    group(r.prompt_number, r.created_at_epoch).observations.push({ id: r.id, type: r.type, title: r.title, subtitle: r.subtitle });
  }
  return [...groups.values()].sort((a, b) => a.at - b.at || (a.promptNumber ?? Infinity) - (b.promptNumber ?? Infinity) || a.key.localeCompare(b.key));
}
