import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setMeta, type Db } from './db.ts';
import { redactString } from './redact.ts';

export type ImportCounts = { observations: number; summaries: number; prompts: number; work_state_entries: number };

export function defaultClaudeMemDb(): string {
  return join(homedir(), '.claude-mem', 'claude-mem.db');
}

const TABLES = ['observations', 'summaries', 'prompts', 'work_state_entries'] as const;

// Copies claude-mem's memory into amem, keeping the original ids so references such as
// "#27567" or "S2001" keep pointing at the same record. Safe to run again: existing ids are skipped.
export function importClaudeMem(db: Db, sourcePath = defaultClaudeMemDb()): { inserted: ImportCounts; source: ImportCounts } {
  if (!existsSync(sourcePath)) throw new Error(`claude-mem database not found at ${sourcePath}`);
  guardIdCollisions(db);

  // Read-only attach: claude-mem's worker may still be writing to its database.
  db.prepare('ATTACH DATABASE ? AS cm').run(`file:${encodeURI(sourcePath)}?mode=ro`);
  // claude-mem stored some secrets verbatim (AWS key ids, database URLs, webhook secrets);
  // every imported text column goes through the same stripping as live capture.
  db.function('amem_redact', { deterministic: true }, (v) => (typeof v === 'string' ? redactString(v) : v));
  const before = countRows(db);
  let source: ImportCounts;
  try {
    db.exec('BEGIN IMMEDIATE');
    // Counted inside the transaction so they come from the same snapshot as the copy.
    source = {
      observations: scalar(db, "SELECT count(*) FROM cm.observations WHERE type NOT IN ('skip', 'skip_summary')"),
      summaries: scalar(db, 'SELECT count(*) FROM cm.session_summaries'),
      prompts: scalar(db, 'SELECT count(*) FROM cm.user_prompts'),
      work_state_entries: scalar(db, 'SELECT count(*) FROM cm.work_state_entries'),
    };
    db.exec(`
      INSERT OR IGNORE INTO observations
        (id, session_id, project, type, title, subtitle, narrative, facts, concepts,
         files_read, files_modified, prompt_number, created_at_epoch, source)
      SELECT o.id, s.content_session_id, coalesce(o.merged_into_project, o.project), o.type, amem_redact(o.title), amem_redact(o.subtitle),
             amem_redact(coalesce(o.narrative, o.text)), amem_redact(o.facts), amem_redact(o.concepts), o.files_read, o.files_modified,
             o.prompt_number, o.created_at_epoch, 'claude-mem'
      FROM cm.observations o
      LEFT JOIN cm.sdk_sessions s ON s.memory_session_id = o.memory_session_id
      WHERE o.type NOT IN ('skip', 'skip_summary');

      INSERT OR IGNORE INTO summaries
        (id, session_id, project, request, investigated, learned, completed, next_steps, notes,
         prompt_number, created_at_epoch, source)
      SELECT x.id, s.content_session_id, coalesce(x.merged_into_project, x.project), amem_redact(x.request), amem_redact(x.investigated),
             amem_redact(x.learned), amem_redact(x.completed), amem_redact(x.next_steps), amem_redact(x.notes), x.prompt_number, x.created_at_epoch, 'claude-mem'
      FROM cm.session_summaries x
      LEFT JOIN cm.sdk_sessions s ON s.memory_session_id = x.memory_session_id;

      -- Prompts are never referenced by id, so they get fresh ids (capture may already have
      -- written some) and are de-duplicated on their content instead.
      INSERT INTO prompts (session_id, project, prompt_number, text, created_at_epoch, source)
      SELECT u.content_session_id, coalesce(s.project, 'unknown'), u.prompt_number, amem_redact(u.prompt_text),
             u.created_at_epoch, 'claude-mem'
      FROM cm.user_prompts u
      LEFT JOIN cm.sdk_sessions s ON s.id = u.session_db_id
      WHERE NOT EXISTS (
        SELECT 1 FROM prompts p
        WHERE p.source = 'claude-mem' AND p.session_id = u.content_session_id
          AND p.prompt_number = u.prompt_number AND p.created_at_epoch = u.created_at_epoch
      );

      INSERT OR IGNORE INTO work_state_entries (id, project, list_name, fields, created_at_epoch, source)
      SELECT id, project, list_name, amem_redact(fields), created_at_epoch, 'claude-mem' FROM cm.work_state_entries;
    `);
    // New amem rows must never reuse a claude-mem id, including ids of rows not imported (skip rows).
    for (const [table, source] of [
      ['observations', 'cm.observations'],
      ['summaries', 'cm.session_summaries'],
      ['work_state_entries', 'cm.work_state_entries'],
    ] as const) {
      db.exec(`
        UPDATE sqlite_sequence SET seq = max(seq, coalesce((SELECT max(id) FROM ${source}), 0)) WHERE name = '${table}';
        INSERT INTO sqlite_sequence(name, seq)
          SELECT '${table}', max(id) FROM ${source}
          HAVING max(id) IS NOT NULL AND NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = '${table}');
      `);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  } finally {
    db.exec('DETACH DATABASE cm');
  }

  const after = countRows(db);
  const inserted = Object.fromEntries(TABLES.map((t) => [t, after[t] - before[t]])) as ImportCounts;
  setMeta(db, 'claude_mem_import', { at: Date.now(), sourcePath, inserted, source });
  return { inserted, source };
}

// amem's own rows get ids above claude-mem's. If amem wrote rows before the import, a
// claude-mem id could already be taken by a different record and would be silently skipped.
function guardIdCollisions(db: Db): void {
  for (const table of ['observations', 'summaries', 'work_state_entries'] as const) {
    const own = db.prepare(`SELECT count(*) AS n FROM ${table} WHERE source <> 'claude-mem'`).get() as { n: number };
    if (own.n > 0) {
      throw new Error(
        `${table} already has ${own.n} amem-created rows; importing now could collide on ids. Import into a fresh database.`,
      );
    }
  }
}

function countRows(db: Db): ImportCounts {
  return Object.fromEntries(TABLES.map((t) => [t, scalar(db, `SELECT count(*) FROM ${t}`)])) as ImportCounts;
}

function scalar(db: Db, sql: string): number {
  return Object.values(db.prepare(sql).get() as Record<string, number>)[0] ?? 0;
}
