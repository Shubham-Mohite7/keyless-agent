// Agent transcript stores, read through agent-session-trail.
//
// The scanner treats transcripts as plain text lines: format-agnostic matching
// keeps it working when a vendor changes its schema, and lets `clean` rewrite a
// value in place without knowing the format. It needs to know two things about
// the stores, and both come from agent-session-trail (same maintainer, no
// runtime dependencies of its own):
//
//  - where the transcripts are: `findSessions` lists every session of every
//    agent the library reads, under the agents' own location variables
//    (CLAUDE_CONFIG_DIR, CODEX_HOME, COPILOT_HOME, QWEN_HOME, XDG_DATA_HOME and
//    the rest, see the library's FindOptions);
//  - which files the agent wrote, so `scan` can also read .env files an agent
//    created: the library's normalised `tool_call` events, matched against the
//    agent's own write and edit tools (WRITE_TOOLS below).
//
// What a session's `file` is decides what gets scanned:
//  - a text file (JSONL or JSON transcript): scanned as text;
//  - a session folder (OpenHands, Mistral Vibe, Cline and Roo task folders): every
//    file in it is scanned as text;
//  - Kimi Code and Kimi CLI: the folder holding the session file (context.jsonl
//    and the rest sit beside wire.jsonl);
//  - OpenCode and Kilo legacy JSON storage: all of `storage/` under each data folder
//    (messages and parts live apart from the session file);
//  - Copilot CLI's folder layout (`session-state/<id>/events.jsonl`): the whole
//    session folder, because its `files/`, `checkpoints/` and
//    `rewind-file-snapshots/` keep copies of files the agent touched;
//  - a database (SQLite: OpenCode, Kilo, Goose, Cursor, Crush, Cline's SDK
//    index): listed as a target, and the scanner skips it as binary. A database
//    is not text: replacing a value with a placeholder of another length would
//    corrupt it, and a finding has no line to point at. Its sessions are still
//    read through the library for files the agent wrote.
// Every location is read twice: where the agent's variable points, and the
// default folder under home, so files left in the default folder are not missed.
// A few text files the library does not treat as sessions are kept as before:
// every `*.jsonl` under each Claude Code config folder's `projects/` (subagent
// journals and anything a later release adds) and Codex's `history.jsonl`.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { claudeDirs, codexHome, findSessions, readEvents, refForFile, type AgentId, type SessionRef } from 'agent-session-trail';

export type Env = Record<string, string | undefined>;

/** One file to scan, and the session it belongs to (when it is one). */
export interface TranscriptEntry {
  /** File to scan as text. */
  path: string;
  /** Agent id, e.g. "claude-code" or "copilot-cli". */
  agent: string;
  /** The session this file holds or belongs to; written paths are read from it. Absent: scanned only. */
  session?: SessionRef;
}

export interface TranscriptSource {
  /** Agent id, or "agents" for a source that covers several. */
  readonly agent: string;
  /** Transcript files under a user home directory (plain paths, or entries with their session). */
  discover(home: string, env?: Env): Promise<(string | TranscriptEntry)[]>;
  /** Absolute paths of files the agent wrote or edited in one transcript. */
  writtenPaths(file: string, entry?: TranscriptEntry): AsyncIterable<string>;
}

export function walkFiles(dir: string, accept: (name: string) => boolean, out: string[] = [], depth = 0): string[] {
  if (depth > 12) return out;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(full, accept, out, depth + 1);
    else if (e.isFile() && accept(e.name)) out.push(full);
  }
  return out;
}

const jsonl = (name: string) => name.endsWith('.jsonl');

/**
 * Write and edit tools per agent, as the agents name them in their tool
 * definitions (read 2026-12), and the input fields that hold the path. A tool
 * missing here finds no written file; it is never an error. Only files named
 * like .env are used from this list, so a broad list costs nothing.
 *
 * Claude Code and Codex keep the rules keyless-agent had before it used the
 * library: Claude Code's Write, Edit, MultiEdit and NotebookEdit with an
 * absolute `file_path` or `notebook_path`; Codex's patch grammar ("*** Add
 * File:" and "*** Update File:") in any tool call's input, relative paths
 * joined to the session's cwd at that point.
 */
const OPENCODE_TOOLS = ['write', 'edit', 'multiedit'];
const ROO_TOOLS = ['write_to_file', 'apply_diff', 'insert_content', 'search_and_replace', 'search_replace', 'edit_file'];
export const WRITE_TOOLS: Partial<Record<AgentId, readonly string[]>> = {
  'gemini-cli': ['write_file', 'replace'],
  'qwen-code': ['write_file', 'edit', 'replace'],
  opencode: OPENCODE_TOOLS,
  // Current Kilo is an OpenCode fork; the legacy Kilo Code extension (read under the same id) uses Roo's tools.
  kilo: [...OPENCODE_TOOLS, ...ROO_TOOLS],
  cline: ['write_to_file', 'replace_in_file', 'new_rule'],
  'roo-code': ROO_TOOLS,
  'copilot-cli': ['create', 'edit', 'str_replace_editor', 'write'],
  continue: ['create_new_file', 'edit_existing_file', 'single_find_and_replace', 'multi_edit'],
  goose: ['developer__text_editor', 'text_editor'],
  cursor: ['edit_file', 'edit_file_v2', 'write', 'Write', 'search_replace', 'StrReplace', 'Edit', 'MultiEdit'],
  'kimi-code': ['WriteFile', 'StrReplaceFile'],
  crush: ['write', 'edit', 'multiedit'],
  pi: ['write', 'edit'],
  openhands: ['file_editor', 'str_replace_editor'],
  'mistral-vibe': ['write_file', 'search_replace'],
};
/** Tools whose input is a patch in the Codex grammar, for every agent (OpenCode and Copilot CLI offer them to GPT models). */
const PATCH_TOOLS = new Set(['apply_patch', 'patch']);
const PATH_KEYS = ['file_path', 'filePath', 'filepath', 'path', 'target_file', 'targetFile', 'notebook_path', 'absolute_path', 'relativeWorkspacePath', 'relative_workspace_path'];
const CLAUDE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
// apply_patch bodies sit inside JSON strings in the raw record, so newlines appear as "\n" and end the path.
const PATCH_FILE = /\*\*\* (?:Add|Update) File: ([^\n\\"]+)/g;

function asObject(input: unknown): Record<string, unknown> | null {
  if (typeof input === 'string') {
    try {
      input = JSON.parse(input);
    } catch {
      return null;
    }
  }
  return input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : null;
}

function resolvePath(p: string, cwd: string): string | null {
  if (p.startsWith('file://')) {
    try {
      p = fileURLToPath(p);
    } catch {
      return null;
    }
  }
  if (path.isAbsolute(p)) return p;
  return cwd ? path.join(cwd, p) : null;
}

function* patchPaths(input: unknown, cwd: string): Generator<string> {
  const text = typeof input === 'string' ? input : JSON.stringify(input) ?? '';
  if (!text.includes('*** ')) return;
  for (const m of text.matchAll(PATCH_FILE)) {
    const p = (m[1] ?? '').trim();
    if (!p) continue;
    if (path.isAbsolute(p)) yield p;
    else if (cwd) yield path.join(cwd, p);
  }
}

/** Paths one tool call wrote, by the agent's rules above. */
export function* toolCallWrites(agent: string, name: string, input: unknown, cwd: string): Generator<string> {
  if (agent === 'claude-code') {
    if (!CLAUDE_TOOLS.has(name)) return;
    const o = asObject(input);
    const p = o?.file_path ?? o?.notebook_path;
    if (typeof p === 'string' && path.isAbsolute(p)) yield p;
    return;
  }
  if (agent === 'codex' || PATCH_TOOLS.has(name)) {
    yield* patchPaths(input, cwd);
    if (agent === 'codex') return;
  }
  if (!WRITE_TOOLS[agent as AgentId]?.includes(name)) return;
  const o = asObject(input);
  if (!o) return;
  // Editor tools that also view files (Goose, OpenHands) say which with `command`.
  if (o.command === 'view') return;
  for (const key of PATH_KEYS) {
    const v = o[key];
    if (typeof v !== 'string' || !v) continue;
    const p = resolvePath(v, cwd);
    if (p) yield p;
    return;
  }
}

/** Paths a session's tool calls wrote, read through the library's events. */
export async function* sessionWrites(session: SessionRef): AsyncGenerator<string> {
  let cwd = session.project && path.isAbsolute(session.project) ? session.project : '';
  for await (const e of readEvents(session)) {
    if (e.kind === 'session_info' && e.cwd) cwd = e.cwd;
    else if (e.kind === 'tool_call') yield* toolCallWrites(session.agent, e.name, e.input, cwd);
  }
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** The files to scan for one session. */
function filesOf(ref: SessionRef): string[] {
  if (ref.agent === 'copilot-cli' && path.basename(ref.file) === 'events.jsonl') return walkFiles(path.dirname(ref.file), () => true);
  // Kimi keeps context.jsonl and other files beside wire.jsonl in the session folder.
  if (ref.agent === 'kimi-code' && !isDir(ref.file)) return walkFiles(path.dirname(ref.file), () => true);
  if (isDir(ref.file)) return walkFiles(ref.file, () => true);
  return [ref.file];
}

/**
 * A source over agent-session-trail: every agent it reads, or only `agents`.
 * `env` given to discover (default process.env) is where the agents' location
 * variables are read.
 */
export function sessionTrailSource(agents?: readonly AgentId[]): TranscriptSource {
  const wants = (a: AgentId) => !agents || agents.includes(a);
  return {
    agent: agents?.length === 1 ? agents[0]! : 'agents',
    async discover(home, env = process.env) {
      const out: TranscriptEntry[] = [];
      // Two passes: the folders the agents' variables name, and the default folders
      // under home. A variable replaces the default for the agent, but files left in
      // the default folder (from before the variable was set, or from a session that
      // ran without it) still hold whatever leaked into them.
      const seen = new Set<string>();
      for (const passEnv of [env, {}]) {
        const opts = agents ? { home, env: passEnv, agents } : { home, env: passEnv };
        for await (const ref of findSessions(opts)) {
          const key = `${ref.agent}\0${ref.file}\0${ref.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          // The session rides on one entry only (its own file, else the folder's first
          // file), so its written paths are read once. A database holding many sessions
          // gives one entry per session for the same path.
          const files = filesOf(ref);
          const owner = files.includes(ref.file) ? ref.file : files[0];
          for (const f of files) out.push(f === owner ? { path: f, agent: ref.agent, session: ref } : { path: f, agent: ref.agent });
        }
      }
      // Text the library does not list as sessions, scanned as before.
      const both = <T>(f: (e: Env) => T[]) => [...new Set([...f(env), ...f({})])];
      if (wants('claude-code')) {
        for (const dir of both((e) => claudeDirs({ home, env: e }))) for (const f of walkFiles(path.join(dir, 'projects'), jsonl)) out.push({ path: f, agent: 'claude-code' });
      }
      if (wants('codex')) {
        for (const dir of both((e) => [codexHome({ home, env: e })])) {
          const history = path.join(dir, 'history.jsonl');
          if (fs.existsSync(history)) out.push({ path: history, agent: 'codex' });
        }
      }
      // OpenCode and Kilo legacy JSON storage: the library's session ref is the small
      // session file; the messages and parts sit in storage/message and storage/part,
      // and files left behind after a move to the database are not listed at all.
      for (const agent of ['opencode', 'kilo'] as const) {
        if (!wants(agent)) continue;
        const dirs = both((e) => {
          const xdg = e.XDG_DATA_HOME;
          return [path.join(home, '.local', 'share', agent), ...(xdg && path.isAbsolute(xdg) ? [path.join(xdg, agent)] : [])];
        });
        for (const dir of dirs) for (const f of walkFiles(path.join(dir, 'storage'), () => true)) out.push({ path: f, agent });
      }
      return out;
    },
    async *writtenPaths(file, entry) {
      if (entry && !entry.session) return;
      const session = entry?.session ?? (await refForFile(file, agents?.length === 1 ? agents[0] : undefined));
      yield* sessionWrites(session);
    },
  };
}

/** Claude Code: `<config>/projects/<project>/<session>.jsonl`, subagents included. */
export const claudeCode: TranscriptSource = sessionTrailSource(['claude-code']);

/** Codex CLI: `<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-*.jsonl`, archived_sessions and history.jsonl. */
export const codex: TranscriptSource = sessionTrailSource(['codex']);

/** Every agent agent-session-trail reads. */
export const allAgents: TranscriptSource = sessionTrailSource();

export const defaultSources: TranscriptSource[] = [allAgents];
