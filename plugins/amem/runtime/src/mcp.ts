import { createInterface } from 'node:readline';
import { openDb, type Db } from './db.ts';
import { repoInfo } from './project.ts';
import {
  getObservations,
  listProjectsIndex,
  projectBriefText,
  projectHistoryText,
  RecallError,
  saveMemory,
  search,
  timeline,
  workStateRead,
  workStateWrite,
} from './recall.ts';

// A minimal MCP server over stdio (newline-delimited JSON-RPC 2.0). Only tools are offered.

const SERVER_VERSION = '0.2.0';
const FALLBACK_PROTOCOL = '2025-06-18';

export const INSTRUCTIONS = `amem is this machine's long-term memory of past coding sessions across every project: a compressed brief per project, plus the observations (what was found, decided, changed) and request summaries it was built from.
- Start with the project: project_brief({project}) is the one-page memory of a project; list_projects() shows what exists; project_history({project}) lists its sittings, newest first. A summary of this project is also shown at the start of every session.
- Recall in three steps: search({query}) for an index, timeline({anchor}) for what happened around a hit, then get_observations({ids}) for only the records you need. Ids are numbers for observations and S<number> for request summaries.
- save_memory({text, title}) records a preference, correction, decision or lesson worth keeping; it is carried into the project brief and never dropped.
- work_state_write({list, fields}) tracks to-do lists and ongoing state for this project; open lists are shown at the start of every session. Item: {"task": "<name>", "status": "todo|doing|done|dropped", ...}. State: {"<key>": value} (null clears a key; "status": "done" closes the list).
- Memory reflects what was true when recorded; verify file paths, flags and code before relying on them. Never save secrets.`;

const project = { type: 'string', description: 'Project (main repo folder name). Defaults to the current project.' };

export const TOOLS = [
  {
    name: 'list_projects',
    description: 'List every project amem remembers, most recently active first, with record counts, when each was last active, and whether its brief is current.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'project_brief',
    description: "A project's compressed memory in one page: what it is, how it works, decisions, gotchas, conventions, open work and recent activity, built from every session. This is the best first lookup for a project.",
    inputSchema: { type: 'object', properties: { project }, additionalProperties: false },
  },
  {
    name: 'project_history',
    description: 'The sittings (one session on one day) of a project, newest first, with their request counts and starting summary id. Use the id with timeline({anchor}) to go into one.',
    inputSchema: {
      type: 'object',
      properties: { project, limit: { type: 'integer', minimum: 1, maximum: 100, default: 12 } },
      additionalProperties: false,
    },
  },
  {
    name: 'search',
    description: 'Search memory (full text over observations and request summaries). Returns an index of short lines with ids; fetch details with get_observations. Searches all projects unless project is given. Empty query lists the most recent.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words to search for. Records with all the words rank first; if none, any word.' },
        project: { type: 'string', description: 'Only this project (main repo folder name).' },
        type: { type: 'string', enum: ['discovery', 'bugfix', 'feature', 'refactor', 'change', 'decision', 'security_alert', 'security_note', 'gotcha'] },
        since: { type: 'string', description: 'Only records on or after this date, e.g. 2026-12-01.' },
        kind: { type: 'string', enum: ['all', 'observations', 'summaries'], default: 'all' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'timeline',
    description: 'Show what happened in the same project just before and after a record. Give an anchor id (123 or S45), or a query to anchor on its best match.',
    inputSchema: {
      type: 'object',
      properties: {
        anchor: { type: ['string', 'integer'], description: 'Observation id (123) or request summary id (S45).' },
        query: { type: 'string', description: 'Used when no anchor is given: anchors on the best-matching observation.' },
        project: { type: 'string', description: 'With query: only match in this project.' },
        before: { type: 'integer', minimum: 0, maximum: 50, default: 6 },
        after: { type: 'integer', minimum: 0, maximum: 50, default: 6 },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_observations',
    description: 'Full details (narrative, facts, files) for up to 30 records by id: 123 for an observation, S45 for a request summary.',
    inputSchema: {
      type: 'object',
      properties: { ids: { type: 'array', items: { type: ['string', 'integer'] }, minItems: 1, maxItems: 30 } },
      required: ['ids'],
      additionalProperties: false,
    },
  },
  {
    name: 'save_memory',
    description: 'Save a note to long-term memory: a preference, correction, decision or reusable lesson. Never include secrets.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The note, written to stand on its own.' },
        title: { type: 'string', description: 'One short sentence; defaults to the start of text.' },
        type: { type: 'string', enum: ['discovery', 'bugfix', 'feature', 'refactor', 'change', 'decision', 'security_alert', 'security_note', 'gotcha'], default: 'discovery' },
        project,
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'work_state_read',
    description: "Read this project's work-state lists (to-do lists and tracked state). Open lists only unless includeClosed is true.",
    inputSchema: {
      type: 'object',
      properties: { list: { type: 'string', description: 'One list by name; omit for all.' }, includeClosed: { type: 'boolean', default: false }, project },
      additionalProperties: false,
    },
  },
  {
    name: 'work_state_write',
    description: 'Append to a work-state list. To-do item: fields {"task": "<name>", "status": "todo|doing|done|dropped", ...details}. List state: fields {"<key>": value}; the latest value wins, null clears a key, "status": "done" closes the list.',
    inputSchema: {
      type: 'object',
      properties: {
        list: { type: 'string', description: 'List name, e.g. the ticket or feature.' },
        fields: { type: ['object', 'string'], description: 'Fields to set (an object, or a JSON string of one).' },
        project,
      },
      required: ['list', 'fields'],
      additionalProperties: false,
    },
  },
] as const;

type Json = Record<string, unknown>;
type Request = { jsonrpc: '2.0'; id?: string | number | null; method: string; params?: Json };

export function defaultProject(): string {
  return repoInfo(process.env.CLAUDE_PROJECT_DIR || process.cwd()).project;
}

export function callTool(db: Db, name: string, args: Json, currentProject: string): string {
  const proj = typeof args.project === 'string' && args.project.trim() ? args.project.trim() : currentProject;
  switch (name) {
    case 'list_projects':
      return listProjectsIndex(db);
    case 'project_brief':
      return projectBriefText(db, proj);
    case 'project_history':
      return projectHistoryText(db, proj, Number(args.limit ?? 12));
    case 'search':
      return search(db, args as Parameters<typeof search>[1]);
    case 'timeline':
      return timeline(db, args as Parameters<typeof timeline>[1]);
    case 'get_observations':
      return getObservations(db, args.ids as unknown[]);
    case 'save_memory':
      return saveMemory(db, { text: String(args.text ?? ''), title: args.title as string | undefined, type: args.type as string | undefined, project: proj });
    case 'work_state_read':
      return workStateRead(db, { project: proj, list: args.list as string | undefined, includeClosed: args.includeClosed === true });
    case 'work_state_write':
      return workStateWrite(db, { project: proj, list: String(args.list ?? ''), fields: args.fields });
    default:
      throw new RecallError(`unknown tool ${name}`);
  }
}

export function handle(db: Db, req: Request, currentProject: string): Json | null {
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: req.id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id: req.id ?? null, error: { code, message } });
  const isNotification = req.id === undefined;
  switch (req.method) {
    case 'initialize': {
      const asked = req.params?.protocolVersion;
      return reply({
        protocolVersion: typeof asked === 'string' ? asked : FALLBACK_PROTOCOL,
        capabilities: { tools: {} },
        serverInfo: { name: 'amem', version: SERVER_VERSION },
        instructions: INSTRUCTIONS,
      });
    }
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: TOOLS });
    case 'tools/call': {
      const name = String(req.params?.name ?? '');
      const args = (req.params?.arguments ?? {}) as Json;
      try {
        return reply({ content: [{ type: 'text', text: callTool(db, name, args, currentProject) }] });
      } catch (e) {
        // Bad arguments are reported to the model as a tool error it can correct; anything else is logged too.
        const message = e instanceof Error ? e.message : String(e);
        if (!(e instanceof RecallError)) process.stderr.write(`amem mcp: ${name} failed: ${e instanceof Error ? e.stack : message}\n`);
        return reply({ content: [{ type: 'text', text: `${name} failed: ${message}` }], isError: true });
      }
    }
    default:
      return isNotification ? null : fail(-32601, `method not found: ${req.method}`);
  }
}

export function serve(): void {
  const db = openDb();
  const currentProject = defaultProject();
  const send = (msg: Json) => process.stdout.write(`${JSON.stringify(msg)}\n`);
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let req: Request;
    try {
      req = JSON.parse(line) as Request;
    } catch {
      send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
      return;
    }
    if (!req || typeof req.method !== 'string') {
      if (req && 'id' in req && !('result' in req) && !('error' in req)) send({ jsonrpc: '2.0', id: req.id ?? null, error: { code: -32600, message: 'invalid request' } });
      return; // responses to requests we never send, or junk: ignore
    }
    const res = handle(db, req, currentProject);
    if (res) send(res);
  });
  rl.on('close', () => db.close());
}
