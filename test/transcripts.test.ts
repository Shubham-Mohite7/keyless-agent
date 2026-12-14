// Transcript discovery and "files the agent wrote", through agent-session-trail.
// Fixtures are synthetic; every key-shaped value is built at run time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createDetector } from '../src/scan/detectors.ts';
import { discoverTargets } from '../src/scan/targets.ts';
import { scanTargets } from '../src/scan/scanner.ts';
import { cleanFiles } from '../src/scan/clean.ts';
import { claudeCode, codex, type TranscriptEntry } from '../src/scan/transcripts.ts';
import { readLines } from '../src/util/fsx.ts';
import { Vault } from '../src/vault/store.ts';
import { baseEnv, fakeGithubToken, fakeOpenAiKey, runCli, tempDir } from './helpers.ts';

const writeJsonl = (file: string, records: unknown[]) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
};

// The readers keyless-agent 0.1.1 shipped, kept here as the reference the library-based
// readers must match for Claude Code and Codex tool calls.
async function* legacyClaude(file: string): AsyncGenerator<string> {
  for await (const { text } of readLines(file)) {
    if (!text.includes('"tool_use"') || !(text.includes('"file_path"') || text.includes('"notebook_path"'))) continue;
    let rec: { message?: { content?: unknown } } | null = null;
    try {
      rec = JSON.parse(text);
    } catch {
      continue;
    }
    const content = rec?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const item of content as { type?: string; name?: string; input?: Record<string, unknown> }[]) {
      if (item?.type !== 'tool_use' || !['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(item.name ?? '')) continue;
      const p = item.input?.file_path ?? item.input?.notebook_path;
      if (typeof p === 'string' && path.isAbsolute(p)) yield p;
    }
  }
}

async function* legacyCodex(file: string): AsyncGenerator<string> {
  let cwd = '';
  for await (const { text } of readLines(file)) {
    if (text.includes('"session_meta"') || text.includes('"turn_context"')) {
      try {
        const rec = JSON.parse(text) as { payload?: { cwd?: unknown } };
        if (typeof rec?.payload?.cwd === 'string') cwd = rec.payload.cwd;
      } catch {
        /* ignore */
      }
    }
    if (!text.includes('*** ')) continue;
    const re = /\*\*\* (?:Add|Update) File: ([^\n\\"]+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const p = (m[1] ?? '').trim();
      if (!p) continue;
      if (path.isAbsolute(p)) yield p;
      else if (cwd) yield path.join(cwd, p);
    }
  }
}

async function collect(it: AsyncIterable<string>): Promise<string[]> {
  const out = new Set<string>();
  for await (const p of it) out.add(p);
  return [...out].sort();
}

const ts = (s: number) => new Date(Date.UTC(2026, 11, 4, 10, 0, s)).toISOString();

function claudeFixture(home: string, project: string): string {
  const file = path.join(home, '.claude', 'projects', '-proj', '11111111-1111-4111-8111-111111111111.jsonl');
  const base = (n: number) => ({ sessionId: '11111111-1111-4111-8111-111111111111', uuid: `u-${n}`, timestamp: ts(n), cwd: project, version: '2.1.300' });
  const use = (n: number, name: string, input: Record<string, unknown>) => ({
    ...base(n), type: 'assistant', message: { id: `msg-${n}`, role: 'assistant', model: 'claude-x', content: [{ type: 'tool_use', id: `toolu_${n}`, name, input }] },
  });
  writeJsonl(file, [
    { ...base(0), type: 'user', message: { role: 'user', content: 'set things up' } },
    use(1, 'Write', { file_path: path.join(project, '.env'), content: 'A=1' }),
    use(2, 'Edit', { file_path: path.join(project, 'src', 'app.ts'), old_string: 'a', new_string: 'b' }),
    use(3, 'MultiEdit', { file_path: path.join(project, '.env.local'), edits: [] }),
    use(4, 'NotebookEdit', { notebook_path: path.join(project, 'nb.ipynb'), new_source: 'x' }),
    use(5, 'Write', { file_path: 'relative/.env', content: 'not absolute, ignored' }),
    use(6, 'Read', { file_path: path.join(project, '.env.read') }),
    use(7, 'Bash', { command: 'echo hi > .env.shell' }),
    {
      ...base(8), type: 'assistant',
      message: { id: 'msg-8', role: 'assistant', model: 'claude-x', content: [
        { type: 'text', text: 'two at once' },
        { type: 'tool_use', id: 'toolu_8a', name: 'Write', input: { file_path: path.join(project, 'a', '.env') } },
        { type: 'tool_use', id: 'toolu_8b', name: 'Edit', input: { file_path: path.join(project, 'b.txt') } },
      ] },
    },
  ]);
  return file;
}

function codexFixture(home: string, project: string, other: string): string {
  const file = path.join(home, '.codex', 'sessions', '2026', '12', '04', 'rollout-2026-12-04T10-00-00-22222222-2222-4222-8222-222222222222.jsonl');
  const line = (n: number, type: string, payload: Record<string, unknown>) => ({ timestamp: ts(n), type, payload });
  writeJsonl(file, [
    line(0, 'session_meta', { id: '22222222-2222-4222-8222-222222222222', timestamp: ts(0), cwd: project, originator: 'codex_cli_rs', cli_version: '0.150.0' }),
    line(1, 'turn_context', { cwd: project, model: 'gpt-x' }),
    line(2, 'response_item', { type: 'custom_tool_call', name: 'apply_patch', call_id: 'c1', input: '*** Begin Patch\n*** Add File: .env\n+A=1\n*** Update File: src/app.ts\n@@\n-a\n+b\n*** End Patch' }),
    line(3, 'response_item', { type: 'function_call', name: 'shell', call_id: 'c2', arguments: JSON.stringify({ command: ['apply_patch', `*** Begin Patch\n*** Add File: ${path.join(other, '.env.abs')}\n+B=2\n*** End Patch`] }) }),
    line(4, 'turn_context', { cwd: other, model: 'gpt-x' }),
    line(5, 'response_item', { type: 'function_call', name: 'exec_command', call_id: 'c3', arguments: JSON.stringify({ cmd: "apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: nested/.env.dev\n+C=3\n*** End Patch\nEOF" }) }),
    line(6, 'response_item', { type: 'function_call', name: 'shell', call_id: 'c4', arguments: JSON.stringify({ command: ['bash', '-lc', 'cat .env'] }) }),
  ]);
  return file;
}

test('Claude Code and Codex: written paths through the library equal the 0.1.1 readers', async () => {
  const root = tempDir('tx-oracle');
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  const other = path.join(root, 'other');
  const cf = claudeFixture(home, project);
  const xf = codexFixture(home, project, other);

  const claudeEntries = (await claudeCode.discover(home, {})) as TranscriptEntry[];
  const claudeSession = claudeEntries.find((e) => e.path === cf && e.session);
  assert.ok(claudeSession, 'the Claude Code session is found');
  const expectedClaude = await collect(legacyClaude(cf));
  assert.deepEqual(expectedClaude, [path.join(project, '.env'), path.join(project, '.env.local'), path.join(project, 'a', '.env'), path.join(project, 'b.txt'), path.join(project, 'nb.ipynb'), path.join(project, 'src', 'app.ts')].sort());
  assert.deepEqual(await collect(claudeCode.writtenPaths(cf, claudeSession)), expectedClaude);
  // A bare path (no entry) is read as the source's agent.
  assert.deepEqual(await collect(claudeCode.writtenPaths(cf)), expectedClaude);

  const codexEntries = (await codex.discover(home, {})) as TranscriptEntry[];
  const codexSession = codexEntries.find((e) => e.path === xf && e.session);
  assert.ok(codexSession, 'the Codex session is found');
  const expectedCodex = await collect(legacyCodex(xf));
  assert.deepEqual(expectedCodex, [path.join(project, '.env'), path.join(project, 'src', 'app.ts'), path.join(other, '.env.abs'), path.join(other, 'nested', '.env.dev')].sort());
  assert.deepEqual(await collect(codex.writtenPaths(xf, codexSession)), expectedCodex);
});

test('CODEX_HOME and CLAUDE_CONFIG_DIR move transcript discovery; history.jsonl and non-session JSONL are still scanned', async () => {
  const root = tempDir('tx-env');
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const codexHome = path.join(root, 'codex-elsewhere');
  const claudeDir = path.join(root, 'claude-elsewhere');
  const xf = codexFixture(path.join(root, 'tmp'), path.join(root, 'p'), path.join(root, 'o'));
  const movedRollout = path.join(codexHome, 'sessions', path.basename(xf));
  fs.mkdirSync(path.dirname(movedRollout), { recursive: true });
  fs.renameSync(xf, movedRollout);
  fs.writeFileSync(path.join(codexHome, 'history.jsonl'), '{"text":"hi"}\n');
  const journal = path.join(claudeDir, 'projects', '-p', 'sess', 'subagents', 'workflows', 'run1', 'journal.jsonl');
  writeJsonl(journal, [{ note: 'not a transcript' }]);
  const env = { CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeDir };
  const targets = await discoverTargets({ home, env, projectProviders: [] });
  const paths = targets.filter((t) => t.kind === 'transcript').map((t) => t.path);
  assert.ok(paths.includes(movedRollout), 'rollout under CODEX_HOME');
  assert.ok(paths.includes(path.join(codexHome, 'history.jsonl')), 'history.jsonl under CODEX_HOME');
  assert.ok(paths.includes(journal), 'every JSONL under the Claude Code projects folder');
  // Without the variables nothing outside home is read.
  const plain = await discoverTargets({ home, env: {}, projectProviders: [] });
  assert.equal(plain.filter((t) => t.kind === 'transcript').length, 0);
});

function copilotFixture(copilotHome: string, project: string, key: string): { events: string; snapshot: string } {
  const dir = path.join(copilotHome, 'session-state', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
  const events = path.join(dir, 'events.jsonl');
  const ev = (n: number, type: string, data: Record<string, unknown>) => ({ type, data, id: `e-${n}`, timestamp: ts(n), parentId: n ? `e-${n - 1}` : null });
  writeJsonl(events, [
    ev(0, 'session.start', { sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', version: 1, producer: 'copilot-agent', copilotVersion: '1.0.80', startTime: ts(0), context: { cwd: project } }),
    ev(1, 'user.message', { content: `use this key: ${key}`, interactionId: 'i1' }),
    ev(2, 'assistant.message', { messageId: 'm1', content: 'writing it', toolRequests: [
      { toolCallId: 'call-1', name: 'create', arguments: { path: '.env', file_text: `OPENAI_API_KEY=${key}` }, type: 'function' },
      { toolCallId: 'call-2', name: 'create', arguments: { path: path.join(project, 'cfg', '.env.production'), file_text: 'X=1' }, type: 'function' },
      { toolCallId: 'call-3', name: 'view', arguments: { path: path.join(project, '.env.viewed') }, type: 'function' },
    ], interactionId: 'i1' }),
  ]);
  fs.writeFileSync(path.join(dir, 'workspace.yaml'), `id: aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa\ncwd: ${project}\n`);
  const snapshot = path.join(dir, 'rewind-file-snapshots', 'snap-1.txt');
  fs.mkdirSync(path.dirname(snapshot), { recursive: true });
  fs.writeFileSync(snapshot, `OPENAI_API_KEY=${key}\n`);
  return { events, snapshot };
}

test('Copilot CLI: session-state transcripts and snapshots under COPILOT_HOME are scanned, .env files it wrote are found, clean keeps every line JSON', async () => {
  const root = tempDir('tx-copilot');
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const project = path.join(root, 'project');
  const copilotHome = path.join(root, 'copilot');
  const key = fakeOpenAiKey();
  const { events, snapshot } = copilotFixture(copilotHome, project, key);
  for (const f of ['.env', 'cfg/.env.production', '.env.viewed']) {
    fs.mkdirSync(path.dirname(path.join(project, f)), { recursive: true });
    fs.writeFileSync(path.join(project, f), `OPENAI_API_KEY=${key}\n`);
  }
  const targets = await discoverTargets({ home, env: { COPILOT_HOME: copilotHome }, projectProviders: [] });
  const byPath = new Map(targets.map((t) => [t.path, t]));
  assert.equal(byPath.get(events)?.why, 'copilot-cli transcript');
  assert.equal(byPath.get(snapshot)?.kind, 'transcript');
  assert.equal(byPath.get(path.join(project, '.env'))?.why, '.env written by copilot-cli');
  assert.equal(byPath.get(path.join(project, 'cfg', '.env.production'))?.why, '.env written by copilot-cli');
  assert.ok(!byPath.has(path.join(project, '.env.viewed')), 'a viewed file is not a written one');

  const reports = await scanTargets(targets, createDetector());
  const events_ = reports.find((r) => r.path === events);
  assert.ok(events_?.findings.some((f) => f.rule === 'openai-key'), JSON.stringify(events_));

  const vault = Vault.init(path.join(root, 'vault'));
  vault.setSecret({ name: 'OPENAI_API_KEY', value: key, hosts: ['api.openai.com'] });
  const known = vault.openSecrets().map((s) => ({ name: s.name, value: s.value, placeholder: s.placeholder }));
  const old = new Date(Date.now() - 600_000);
  fs.utimesSync(events, old, old);
  const before = fs.readFileSync(events, 'utf8');
  const r = cleanFiles(targets.filter((t) => t.path === events), {
    vaultHome: vault.home, backupKey: Buffer.alloc(32, 7), detector: createDetector({ known }),
    placeholders: new Map(known.map((k) => [k.name, k.placeholder])), severities: ['high', 'medium'],
  });
  assert.ok(r.backupId, JSON.stringify(r.results));
  const after = fs.readFileSync(events, 'utf8');
  assert.ok(!after.includes(key));
  assert.equal(after.split('\n').length, before.split('\n').length);
  for (const l of after.trim().split('\n')) JSON.parse(l);
});

test('a SQLite session store is listed, skipped as binary by scan and clean, and its sessions still give written .env files', async (t) => {
  let sqlite: typeof import('node:sqlite');
  try {
    sqlite = await import('node:sqlite');
  } catch {
    t.skip('no node:sqlite on this Node');
    return;
  }
  const root = tempDir('tx-sqlite');
  const home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  const project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
  const envFile = path.join(project, '.env');
  const token = fakeGithubToken();
  fs.writeFileSync(envFile, `GITHUB_TOKEN=${token}\n`);
  // Crush keeps one crush.db per project; CRUSH_DATA_DIR names it directly.
  const dataDir = path.join(project, '.crush');
  fs.mkdirSync(dataDir, { recursive: true });
  const dbFile = path.join(dataDir, 'crush.db');
  const db = new sqlite.DatabaseSync(dbFile);
  db.exec(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'crush-schema.sql'), 'utf8'));
  const sid = '11111111-1111-4111-8111-111111111111';
  db.prepare('INSERT INTO sessions (id, parent_session_id, title, message_count, prompt_tokens, completion_tokens, cost, updated_at, created_at) VALUES (?, NULL, ?, 2, 0, 0, 0, 1795000100, 1795000000)').run(sid, 'Set up');
  const parts = (p: unknown[]) => JSON.stringify(p);
  const msg = db.prepare('INSERT INTO messages (id, session_id, role, parts, model, created_at, updated_at, finished_at, provider) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  msg.run('m1', sid, 'user', parts([{ type: 'text', data: { text: `token ${token}` } }]), null, 1795000001, 1795000001, null, null);
  msg.run('m2', sid, 'assistant', parts([{ type: 'tool_call', data: { id: 'call_1', name: 'write', input: JSON.stringify({ file_path: envFile, content: 'x' }), provider_executed: false, finished: true } }, { type: 'finish', data: { reason: 'tool_use', time: 1795000002 } }]), 'm-x', 1795000002, 1795000002, 1795000002, 'p-x');
  db.close();

  const targets = await discoverTargets({ home, env: { CRUSH_DATA_DIR: dataDir, CRUSH_GLOBAL_DATA: path.join(root, 'none') }, projectProviders: [] });
  const dbTarget = targets.find((t) => t.path === dbFile);
  assert.equal(dbTarget?.why, 'crush transcript');
  assert.equal(targets.find((t) => t.path === envFile)?.why, '.env written by crush');
  const reports = await scanTargets(targets, createDetector());
  assert.equal(reports.find((r) => r.path === dbFile)?.skipped, 'binary');
  assert.ok(reports.find((r) => r.path === envFile)?.findings.some((f) => f.rule === 'github-token'));
  const bytes = fs.readFileSync(dbFile);
  const r = cleanFiles([dbTarget!], { vaultHome: path.join(root, 'v'), backupKey: Buffer.alloc(32, 7), detector: createDetector(), placeholders: new Map(), severities: ['high', 'medium'], includeActive: true });
  assert.equal(r.results[0]?.skipped, 'binary file, not cleaned');
  assert.ok(fs.readFileSync(dbFile).equals(bytes), 'the database is untouched');
});

test('the CLI scan labels a Copilot CLI transcript leak', async () => {
  const root = tempDir('tx-cli');
  const home = path.join(root, 'home');
  const key = fakeOpenAiKey();
  copilotFixture(path.join(home, '.copilot'), path.join(root, 'project'), key);
  const env = baseEnv(path.join(root, 'v'), { KEYLESS_AGENT_USER_HOME: home });
  const r = await runCli(['scan'], env);
  assert.match(r.stdout, /events\.jsonl \(copilot-cli transcript\)/, r.stdout + r.stderr);
  assert.ok(!r.stdout.includes(key));
});

test('with CLAUDE_CONFIG_DIR and CODEX_HOME set, transcripts left in ~/.claude and ~/.codex are still scanned', async () => {
  const root = tempDir('tx-both');
  const home = path.join(root, 'home');
  const cf = claudeFixture(home, path.join(root, 'p'));
  const xf = codexFixture(home, path.join(root, 'p'), path.join(root, 'o'));
  fs.writeFileSync(path.join(home, '.codex', 'history.jsonl'), '{"text":"hi"}\n');
  const env = { CLAUDE_CONFIG_DIR: path.join(root, 'claude-elsewhere'), CODEX_HOME: path.join(root, 'codex-elsewhere') };
  const targets = await discoverTargets({ home, env, projectProviders: [] });
  const paths = new Set(targets.map((t) => t.path));
  for (const f of [cf, xf, path.join(home, '.codex', 'history.jsonl')]) assert.ok(paths.has(f), f);
  // Their written .env files too (the Claude fixture's project/.env).
  fs.mkdirSync(path.join(root, 'p'), { recursive: true });
  fs.writeFileSync(path.join(root, 'p', '.env'), 'A=1\n');
  const again = await discoverTargets({ home, env, projectProviders: [] });
  assert.ok(again.some((t) => t.path === path.join(root, 'p', '.env') && t.why === '.env written by claude-code'));
});

test('OpenCode legacy storage and Kimi CLI session folders are scanned whole', async () => {
  const root = tempDir('tx-split');
  const home = path.join(root, 'home');
  const token = fakeGithubToken();
  const storage = path.join(home, '.local', 'share', 'opencode', 'storage');
  fs.mkdirSync(path.join(storage, 'session', 'proj'), { recursive: true });
  fs.writeFileSync(path.join(storage, 'session', 'proj', 'ses_1.json'), JSON.stringify({ id: 'ses_1', title: 't', time: { created: 1795000000000 } }));
  const part = path.join(storage, 'part', 'msg_1', 'prt_1.json');
  fs.mkdirSync(path.dirname(part), { recursive: true });
  fs.writeFileSync(part, JSON.stringify({ id: 'prt_1', type: 'text', text: `push with ${token}` }));
  const kimiDir = path.join(home, '.kimi', 'sessions', '0123456789abcdef0123456789abcdef', 'sid-1');
  fs.mkdirSync(kimiDir, { recursive: true });
  fs.writeFileSync(path.join(kimiDir, 'wire.jsonl'), '{"timestamp":1795000000,"message":{"type":"TurnBegin","payload":{"user_input":"hi"}}}\n');
  const context = path.join(kimiDir, 'context.jsonl');
  fs.writeFileSync(context, JSON.stringify({ role: 'user', content: `token ${token}` }) + '\n');
  const targets = await discoverTargets({ home, env: {}, projectProviders: [] });
  const reports = await scanTargets(targets, createDetector());
  for (const f of [part, context]) assert.ok(reports.find((r) => r.path === f)?.findings.some((x) => x.rule === 'github-token'), f);
});

test('the scan summary counts only SQLite files as agent session databases', async () => {
  const root = tempDir('tx-png');
  const home = path.join(root, 'home');
  copilotFixture(path.join(home, '.copilot'), path.join(root, 'project'), fakeOpenAiKey());
  const png = path.join(home, '.copilot', 'session-state', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'files', 'shot.png');
  fs.mkdirSync(path.dirname(png), { recursive: true });
  fs.writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]));
  const r = await runCli(['scan'], baseEnv(path.join(root, 'v'), { KEYLESS_AGENT_USER_HOME: home }));
  assert.match(r.stdout, /Skipped 1 binary files \(scan and clean read text only\)/, r.stdout);
});
