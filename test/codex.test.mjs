import test from 'node:test';
import assert from 'node:assert/strict';

import {
  codexOutputFailed,
  codexToolCalls,
  codexWording,
  convertCodexRollout,
  execScriptCalls,
  patchCalls,
  readCodexMeta,
} from '../dist/codex.js';

const row = (type, payload, timestamp = '2026-12-13T10:00:00Z') => JSON.stringify({ timestamp, type, payload });
const lines = (jsonl) => jsonl.trim().split('\n').map((l) => JSON.parse(l));

// ── session_meta ───────────────────────────────────────────────────────

test('readCodexMeta reads a top-level session', () => {
  assert.deepEqual(readCodexMeta({ id: 't1', cwd: '/repo', thread_source: 'user', source: 'cli' }), {
    id: 't1', cwd: '/repo', parentId: null, isSubagent: false,
  });
});

test('readCodexMeta marks sub-agent threads and finds their parent', () => {
  const meta = readCodexMeta({
    id: 's1', cwd: '/repo', thread_source: 'subagent',
    source: { subagent: { thread_spawn: { parent_thread_id: 't1', depth: 1 } } },
  });
  assert.equal(meta.isSubagent, true);
  assert.equal(meta.parentId, 't1');
});

test('readCodexMeta rejects rows without an id or cwd', () => {
  assert.equal(readCodexMeta({ id: 't1' }), null);
  assert.equal(readCodexMeta(null), null);
});

// ── tool calls ─────────────────────────────────────────────────────────

test('shell_command and exec_command become Bash', () => {
  assert.deepEqual(codexToolCalls({ type: 'function_call', name: 'shell_command', arguments: '{"command":"npm test","workdir":"/r"}' }), [
    { name: 'Bash', input: { command: 'npm test' } },
  ]);
  assert.deepEqual(codexToolCalls({ type: 'function_call', name: 'exec_command', arguments: '{"cmd":"ls"}' }), [
    { name: 'Bash', input: { command: 'ls' } },
  ]);
});

test('the argv shell tool keeps only the script passed to -lc', () => {
  assert.deepEqual(codexToolCalls({ type: 'function_call', name: 'shell', arguments: '{"command":["bash","-lc","git status"]}' }), [
    { name: 'Bash', input: { command: 'git status' } },
  ]);
});

test('apply_patch becomes one Write or Edit per file', () => {
  const patch = [
    '*** Begin Patch',
    '*** Add File: src/new.ts',
    '+export const a = 1;',
    '*** Update File: src/old.ts',
    '@@',
    '-const b: any = 2;',
    '+const b = 2;',
    '*** Delete File: src/gone.ts',
    '*** End Patch',
  ].join('\n');
  assert.deepEqual(patchCalls(patch), [
    { name: 'Write', input: { file_path: 'src/new.ts', content: 'export const a = 1;' } },
    { name: 'Edit', input: { file_path: 'src/old.ts', old_string: 'const b: any = 2;', new_string: 'const b = 2;' } },
    { name: 'Edit', input: { file_path: 'src/gone.ts', old_string: '', new_string: '' } },
  ]);
  assert.equal(codexToolCalls({ type: 'custom_tool_call', name: 'apply_patch', input: patch }).length, 3);
});

test('a moved file is recorded under its new path', () => {
  const calls = patchCalls('*** Begin Patch\n*** Update File: a.ts\n*** Move to: b.ts\n@@\n-x\n+y\n*** End Patch');
  assert.equal(calls[0].input.file_path, 'b.ts');
});

test('code-mode exec scripts are read back into the calls they make', () => {
  assert.deepEqual(execScriptCalls('const r = await tools.exec_command({"cmd":"npm test","workdir":"/repo"}); text(r)'), [
    { name: 'Bash', input: { command: 'npm test' } },
  ]);
  assert.deepEqual(
    execScriptCalls('const cmds = ["echo one", \'echo two\']; await Promise.all(cmds.map(command => tools.shell_command({ command })));'),
    [{ name: 'Bash', input: { command: 'echo one' } }, { name: 'Bash', input: { command: 'echo two' } }],
  );
  const patched = execScriptCalls('const patch = "*** Begin Patch\\n*** Update File: x.ts\\n@@\\n-a\\n+b\\n*** End Patch"; await tools.apply_patch(patch);');
  assert.deepEqual(patched, [{ name: 'Edit', input: { file_path: 'x.ts', old_string: 'a', new_string: 'b' } }]);
  assert.deepEqual(execScriptCalls('await tools.web__run({ search_query: [{ q: "a" }, { q: "b" }] })'), [
    { name: 'WebSearch', input: { query: 'a | b' } },
  ]);
});

test('an exec script with nothing recognisable stays an exec call', () => {
  assert.deepEqual(codexToolCalls({ type: 'custom_tool_call', name: 'exec', input: 'await tools.unknown({})' }), [
    { name: 'exec', input: { script: 'await tools.unknown({})' } },
  ]);
});

// ── tool output ────────────────────────────────────────────────────────

test('codexOutputFailed reads exit codes in every shape Codex writes', () => {
  assert.equal(codexOutputFailed('Exit code: 0\nWall time: 1s\nOutput:\nok'), false);
  assert.equal(codexOutputFailed('Exit code: 2\nOutput:\nerror'), true);
  assert.equal(codexOutputFailed('Script completed\nOutput:\nExit code: 1\nOutput:\nFAIL'), true);
  assert.equal(codexOutputFailed('{"output":"Success.","metadata":{"exit_code":0}}'), false);
  assert.equal(codexOutputFailed('{"output":"boom","metadata":{"exit_code":1}}'), true);
  assert.equal(codexOutputFailed('Script failed\nScript error:\nTypeError'), true);
  // Words alone are not a failure: the output of a passing command can say "error".
  assert.equal(codexOutputFailed('0 errors found'), false);
});

// ── conversion ─────────────────────────────────────────────────────────

const ROLLOUT = [
  row('session_meta', { id: 'thread-1', cwd: '/repo', source: 'cli' }),
  row('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for /repo' }] }),
  row('turn_context', { model: 'gpt-6.3-astra', cwd: '/repo' }),
  row('event_msg', { type: 'user_message', message: 'Fix the tests', kind: 'plain' }),
  row('response_item', { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Run them first.' }], encrypted_content: 'x' }),
  row('response_item', { type: 'function_call', name: 'shell_command', arguments: '{"command":"npm test"}', call_id: 'c1' }),
  row('response_item', { type: 'function_call_output', call_id: 'c1', output: 'Exit code: 1\nOutput:\nFAIL' }),
  row('compacted', { message: 'summary', replacement_history: [] }),
  row('event_msg', { type: 'context_compacted' }),
  row('turn_context', { model: 'gpt-6.2-sol', cwd: '/repo' }),
  row('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Fixed.' }] }),
].join('\n');

test('convertCodexRollout writes the rows PRISM reads', () => {
  const out = convertCodexRollout(ROLLOUT, { cwd: '/stage/instructions/0' });
  assert.equal(out.meta.id, 'thread-1');
  assert.equal(out.firstPrompt, 'Fix the tests');
  assert.deepEqual(out.models, ['gpt-6.3-astra', 'gpt-6.2-sol']);
  assert.equal(out.turns, 1);
  assert.equal(out.truncated, false);

  const rows = lines(out.jsonl);
  assert.deepEqual(rows.map((r) => r.type), ['user', 'assistant', 'assistant', 'user', 'system', 'assistant']);
  // Injected AGENTS.md / environment rows are not prompts.
  assert.equal(rows[0].message.content[0].text, 'Fix the tests');
  assert.equal(rows[1].message.content[0].type, 'thinking');
  assert.deepEqual(rows[2].message.content[0], { type: 'tool_use', id: 'c1', name: 'Bash', input: { command: 'npm test' } });
  assert.equal(rows[3].message.content[0].type, 'tool_result');
  assert.equal(rows[3].message.content[0].is_error, true);
  // One compaction, not two: the `compacted` row and its event describe the same one.
  assert.equal(rows[4].subtype, 'compact_boundary');
  // Every row carries the staging cwd and a parent chain.
  assert.ok(rows.every((r) => r.cwd === '/stage/instructions/0' && r.sessionId === 'thread-1' && r.isSidechain === false));
  assert.equal(rows[1].parentUuid, rows[0].uuid);
});

test('a compacted row counts when the build writes no compaction event', () => {
  const text = [row('session_meta', { id: 't', cwd: '/r' }), row('compacted', { message: 's' })].join('\n');
  assert.equal(lines(convertCodexRollout(text).jsonl).filter((r) => r.subtype === 'compact_boundary').length, 1);
});

test('a truncated rollout stays truncated for PRISM', () => {
  const out = convertCodexRollout(`${ROLLOUT}\n{"timestamp":"x","type":"respo`);
  assert.equal(out.truncated, true);
  const last = out.jsonl.trim().split('\n').pop();
  assert.throws(() => JSON.parse(last));
});

test('sub-agent transcripts are written as sidechains', () => {
  const out = convertCodexRollout(ROLLOUT, { sidechain: true });
  assert.ok(lines(out.jsonl).every((r) => r.isSidechain === true));
});

test('paginated rollouts carry prompts as item_completed UserMessage', () => {
  const text = [
    row('session_meta', { id: 't', cwd: '/r' }),
    row('event_msg', { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: 'hello' }] } }),
  ].join('\n');
  const out = convertCodexRollout(text);
  assert.equal(out.firstPrompt, 'hello');
  assert.equal(out.turns, 1);
});

test('codexWording names the files and tools Codex uses', () => {
  assert.equal(codexWording('CLAUDE.md is 120 lines'), 'AGENTS.md is 120 lines');
  assert.equal(codexWording('Potentially interactive Bash command: git commit'), 'Potentially interactive shell command: git commit');
  assert.equal(codexWording('Retry loop detected: Bash called 3+ times'), 'Retry loop detected: shell called 3+ times');
});
