import type { Db } from './db.ts';

export type Fields = Record<string, unknown>;
export type WorkList = { name: string; state: Fields; items: Map<string, Fields>; updatedAt: number };

const CLOSED = new Set(['done', 'dropped']);

// Lists the harness writes for its own bookkeeping; never shown as open work.
const INTERNAL_LIST = /^(?:agent-lifecycle$|__)/;

function merge(into: Fields, fields: Fields): Fields {
  const out = { ...into };
  for (const [k, v] of Object.entries(fields)) {
    if (v === null) delete out[k];
    else out[k] = v;
  }
  return out;
}

// Folds the append-only entries into current state: latest value of each key wins,
// null clears a key, entries with a "task" field update that item, others update the list.
export function foldEntries(rows: { list_name: string; fields: string; created_at_epoch: number }[]): Map<string, WorkList> {
  const lists = new Map<string, WorkList>();
  for (const row of rows) {
    let fields: Fields;
    try {
      fields = JSON.parse(row.fields) as Fields;
    } catch {
      continue; // a malformed historical entry cannot be folded; skip it rather than lose the list
    }
    let list = lists.get(row.list_name);
    if (!list) {
      list = { name: row.list_name, state: {}, items: new Map(), updatedAt: 0 };
      lists.set(row.list_name, list);
    }
    list.updatedAt = row.created_at_epoch;
    const task = fields.task;
    if (typeof task === 'string' && task.length > 0) {
      list.items.set(task, merge(list.items.get(task) ?? {}, fields));
    } else {
      list.state = merge(list.state, fields);
    }
  }
  return lists;
}

export function isOpenItem(item: Fields): boolean {
  return !CLOSED.has(String(item.status ?? 'todo'));
}

export function isOpenList(list: WorkList): boolean {
  if (INTERNAL_LIST.test(list.name)) return false;
  if (CLOSED.has(String(list.state.status ?? ''))) return false;
  if (list.items.size === 0) return Object.keys(list.state).length > 0;
  return [...list.items.values()].some(isOpenItem);
}

export function openLists(db: Db, project: string): WorkList[] {
  const rows = db
    .prepare('SELECT list_name, fields, created_at_epoch FROM work_state_entries WHERE project = ? ORDER BY created_at_epoch, id')
    .all(project) as { list_name: string; fields: string; created_at_epoch: number }[];
  return [...foldEntries(rows).values()].filter(isOpenList).sort((a, b) => b.updatedAt - a.updatedAt);
}
