/**
 * End-to-end tests for the per-agent endpoints, against a fake `prism` that
 * describes what it was handed instead of scoring it. They check what the
 * backend stages for PRISM (which transcripts, which instruction file, which
 * sub-agents) and how it answers, without needing Python.
 *
 * The fake is a Node script with a shebang, so these run off Windows only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(__dirname, '..', 'dist', 'server.js');
const skip = process.platform === 'win32';

const FAKE_PRISM = `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('prism v9.9.9'); process.exit(0); }
const at = (flag) => { const i = args.indexOf(flag); return i === -1 ? null : args[i + 1]; };
const project = at('--project'), base = at('--base-dir') || path.join(process.env.HOME, '.claude', 'projects');
const dirs = project && fs.existsSync(project) ? [project]
  : base ? fs.readdirSync(base).map((d) => path.join(base, d)) : [];
if (!dirs.length) { console.error('Project not found'); process.exit(1); }
const reports = dirs.map((dir) => {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).sort();
  const first = JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8').split('\\n')[0]);
  const md = path.join(first.cwd, 'CLAUDE.md');
  const subagents = files.flatMap((f) => {
    const sub = path.join(dir, f.replace(/\\.jsonl$/, ''), 'subagents');
    return fs.existsSync(sub) ? fs.readdirSync(sub) : [];
  });
  return {
    project: path.basename(dir), display_name: '/decoded/' + path.basename(dir), session_count: files.length,
    overall_grade: 'A', overall_score: 90, dimensions: {},
    top_issues: [{ severity: 'high', category: 'claude_md_adherence', description: 'CLAUDE.md is 120 lines' }],
    staged: { files, subagents, instructions: fs.existsSync(md) ? fs.readFileSync(md, 'utf8').split('\\n')[0] : null,
      types: fs.readFileSync(path.join(dir, files[0]), 'utf8').trim().split('\\n').map((l) => { try { return JSON.parse(l).type; } catch { return 'broken'; } }) },
  };
});
console.log(JSON.stringify(reports));
`;

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-agents-'));
  const home = path.join(root, 'home');
  const tmp = path.join(root, 'tmp');
  const repo = path.join(root, 'work', 'repo');
  const other = path.join(root, 'work', 'claude-only');
  for (const d of [home, tmp, repo, other]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(repo, 'AGENTS.md'), '# AGENTS rules\n- Never edit migration files\n');
  fs.writeFileSync(path.join(repo, 'CLAUDE.md'), '# CLAUDE rules\n');
  fs.writeFileSync(path.join(other, 'CLAUDE.md'), '# only claude\n');

  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'prism'), FAKE_PRISM, { mode: 0o755 });

  // Codex: one session, its sub-agent, and a session in another project.
  const day = path.join(home, '.codex', 'sessions', '2026', '12', '13');
  fs.mkdirSync(day, { recursive: true });
  const row = (type, payload) => JSON.stringify({ timestamp: '2026-12-13T10:00:00Z', type, payload });
  fs.writeFileSync(path.join(day, 'rollout-a-thread-1.jsonl'), [
    row('session_meta', { id: 'thread-1', cwd: repo, source: 'cli' }),
    row('turn_context', { model: 'gpt-6.3-astra' }),
    row('event_msg', { type: 'user_message', message: 'Fix the build', kind: 'plain' }),
    row('response_item', { type: 'function_call', name: 'shell_command', arguments: '{"command":"npm test"}', call_id: 'c1' }),
    row('response_item', { type: 'function_call_output', call_id: 'c1', output: 'Exit code: 0' }),
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(day, 'rollout-b-sub-1.jsonl'), [
    row('session_meta', { id: 'sub-1', cwd: repo, thread_source: 'subagent', source: { subagent: { thread_spawn: { parent_thread_id: 'thread-1' } } } }),
    row('event_msg', { type: 'user_message', message: 'Review it' }),
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(day, 'rollout-c-thread-2.jsonl'), [
    row('session_meta', { id: 'thread-2', cwd: other }),
    row('event_msg', { type: 'user_message', message: 'Hello' }),
  ].join('\n') + '\n');
  fs.writeFileSync(path.join(home, '.codex', 'session_index.jsonl'), JSON.stringify({ id: 'thread-1', thread_name: 'Fix the build (renamed)' }) + '\n');

  // Claude: two sessions in the repo.
  const claudeDir = path.join(home, '.claude', 'projects', repo.replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(claudeDir, { recursive: true });
  for (const [id, model] of [['c-1', 'claude-opus-5-5'], ['c-2', 'claude-sonnet-5-5']]) {
    fs.writeFileSync(path.join(claudeDir, `${id}.jsonl`), [
      JSON.stringify({ type: 'user', sessionId: id, cwd: repo, message: { role: 'user', content: `Prompt ${id}` } }),
      JSON.stringify({ type: 'assistant', sessionId: id, cwd: repo, message: { model, role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }),
    ].join('\n') + '\n');
  }
  return { root, home, tmp, repo, other, bin };
}

function startServer(env) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [SERVER], { stdio: ['ignore', 'pipe', 'pipe'], env });
    let buf = '';
    const timer = setTimeout(() => reject(new Error('server never reported ready')), 15000);
    proc.stdout.on('data', (d) => {
      buf += d.toString();
      const line = buf.split('\n').slice(0, -1).find((l) => l.includes('"ready"'));
      if (line) {
        clearTimeout(timer);
        resolve({ proc, port: JSON.parse(line).port });
      }
    });
    proc.on('error', reject);
  });
}

function get(port, p) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: p }, (r) => {
      let b = '';
      r.on('data', (c) => (b += c));
      r.on('end', () => resolve({ status: r.statusCode, json: JSON.parse(b) }));
    }).on('error', reject);
  });
}

test('per-agent sessions and reports', { skip }, async (t) => {
  const f = setup();
  const { proc, port } = await startServer({
    PATH: `${f.bin}${path.delimiter}${process.env.PATH}`,
    HOME: f.home,
    TMPDIR: f.tmp,
    PRISM_BIN: path.join(f.bin, 'prism'),
  });
  const q = (p) => encodeURIComponent(p);
  t.after(() => {
    proc.kill();
    fs.rmSync(f.root, { recursive: true, force: true });
  });

  await t.test('Codex sessions list top-level threads with their names and models', async () => {
    const { json } = await get(port, `/sessions?agent=codex&path=${q(f.repo)}`);
    assert.equal(json.supported, true);
    assert.deepEqual(json.sessions.map((s) => [s.id, s.title, s.modelLabel]), [['thread-1', 'Fix the build (renamed)', 'GPT-6.3 Astra']]);
  });

  await t.test('a Codex project report is checked against AGENTS.md, with sub-agents merged', async () => {
    const { status, json } = await get(port, `/report?agent=codex&path=${q(f.repo)}`);
    assert.equal(status, 200);
    const [r] = json.reports;
    assert.equal(json.reports.length, 1);
    assert.equal(r.agent, 'codex');
    assert.equal(r.display_name, f.repo);
    assert.deepEqual(r.staged.files, ['thread-1.jsonl']);
    assert.deepEqual(r.staged.subagents, ['agent-sub-1.jsonl']);
    assert.equal(r.staged.instructions, '# AGENTS rules');
    assert.deepEqual(r.staged.types, ['user', 'assistant', 'user']);
    assert.equal(r.top_issues[0].description, 'AGENTS.md is 120 lines');
  });

  await t.test('a Codex project without AGENTS.md is never checked against its CLAUDE.md', async () => {
    const { json } = await get(port, `/report?agent=codex&path=${q(f.other)}`);
    assert.equal(json.reports[0].staged.instructions, null);
  });

  await t.test('the Codex overview has one report per project, under real paths', async () => {
    const { json } = await get(port, '/report?agent=codex');
    assert.deepEqual(json.reports.map((r) => r.display_name).sort(), [f.other, f.repo].sort());
  });

  await t.test('one Claude session is scored on its own', async () => {
    const list = await get(port, `/sessions?agent=claude&path=${q(f.repo)}`);
    assert.deepEqual(list.json.sessions.map((s) => s.modelLabel).sort(), ['Opus 5.5', 'Sonnet 5.5']);
    const { json } = await get(port, `/report?agent=claude&path=${q(f.repo)}&session=c-2`);
    assert.deepEqual(json.reports[0].staged.files, ['c-2.jsonl']);
    assert.equal(json.reports[0].staged.instructions, '# CLAUDE rules');
    assert.equal(json.reports[0].display_name, f.repo);
  });

  await t.test('the Claude overview shows real project paths', async () => {
    const { json } = await get(port, '/report');
    assert.ok(json.reports.some((r) => r.display_name === f.repo));
  });

  await t.test('unknown sessions and unsafe ids are a no-data state', async () => {
    assert.deepEqual((await get(port, `/report?agent=codex&path=${q(f.repo)}&session=nope`)).json.reports, []);
    assert.deepEqual((await get(port, `/report?agent=claude&path=${q(f.repo)}&session=..%2F..%2Fetc`)).json.reports, []);
  });

  await t.test('Antigravity is reported as not supported, with a reason', async () => {
    const r = await get(port, `/report?agent=antigravity&path=${q(f.repo)}`);
    assert.equal(r.status, 200);
    assert.equal(r.json.supported, false);
    assert.match(r.json.reason, /agy/);
    assert.equal((await get(port, `/sessions?agent=antigravity&path=${q(f.repo)}`)).json.supported, false);
  });

  await t.test('scratch directories are removed', async () => {
    assert.deepEqual(fs.readdirSync(f.tmp).filter((d) => d.startsWith('cloudcli-prism-')), []);
  });
});

test('a prism that cannot start is a state with a fix, not an error', { skip }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prism-broken-'));
  const bin = path.join(dir, 'prism');
  fs.writeFileSync(bin, "#!/usr/bin/env node\nconsole.error(\"TypeError: Option() got an unexpected keyword argument 'click_type'\");\nprocess.exit(1);\n", { mode: 0o755 });
  const { proc, port } = await startServer({ PATH: process.env.PATH, HOME: dir, PRISM_BIN: bin });
  t.after(() => {
    proc.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { status, json } = await get(port, '/health');
  assert.equal(status, 200);
  assert.equal(json.installed, false);
  assert.match(json.problem, /typer/);
});
