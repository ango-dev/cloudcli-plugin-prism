/**
 * Codex rollout adapter.
 *
 * PRISM reads Claude Code transcripts only. Codex writes each session as a
 * rollout (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`): one
 * `{timestamp, type, payload}` row per event. This module rewrites a rollout
 * into the transcript rows PRISM parses, so PRISM's own engine scores Codex
 * sessions with the same rules it applies to Claude Code:
 *
 * | Codex rollout row                                    | Transcript row PRISM reads              |
 * | ---------------------------------------------------- | --------------------------------------- |
 * | `event_msg` `user_message`, `item_completed` prompt  | user text (a turn)                      |
 * | `response_item` assistant `message`                  | assistant text                          |
 * | `response_item` `reasoning` summary                  | assistant thinking                      |
 * | `shell_command` / `exec_command` call                | `Bash` tool_use `{command}`             |
 * | `apply_patch` call (one row per file it touches)     | `Write` (added file) / `Edit` tool_use  |
 * | `exec` code-mode script                              | the shell / patch calls it makes        |
 * | `update_plan`, `web_search_call`, anything else      | TodoWrite / WebSearch / its own name    |
 * | `*_call_output`                                      | tool_result, `is_error` from exit code  |
 * | `event_msg` `context_compacted` (or `compacted` row) | system `compact_boundary`               |
 * | truncated last line                                  | kept truncated                          |
 *
 * Rows Codex injects for itself (AGENTS.md and environment context as user
 * `response_item`s) are not prompts and are left out, as the host does.
 *
 * Pure: no I/O, so it is unit-tested against the compiled output.
 */

type Json = Record<string, unknown>;

function obj(value: unknown): Json | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : null;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

// ── Rollout metadata ───────────────────────────────────────────────────

export interface CodexMeta {
  id: string;
  cwd: string;
  /** Set for a sub-agent thread (spawned agent, review, …). */
  parentId: string | null;
  isSubagent: boolean;
}

/** Reads the identity a rollout's `session_meta` row carries, or null. */
export function readCodexMeta(payload: unknown): CodexMeta | null {
  const p = obj(payload);
  const id = str(p?.id);
  const cwd = str(p?.cwd);
  if (!p || !id || !cwd) return null;
  const source = obj(p.source);
  const subagent = obj(source?.subagent);
  const spawn = obj(subagent?.thread_spawn);
  const isSubagent = p.thread_source === 'subagent' || subagent !== null;
  const parentId = str(spawn?.parent_thread_id) ?? str(p.parent_thread_id) ?? null;
  return { id, cwd, parentId: isSubagent ? parentId : null, isSubagent };
}

/** Joins the text items of a Codex content array (or returns a bare string). */
export function codexText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((item) => {
      const o = obj(item);
      return o && typeof o.text === 'string' ? o.text : '';
    })
    .join('');
}

// ── Tool calls ─────────────────────────────────────────────────────────

export interface ToolUse {
  name: string;
  input: Json;
}

/** Decodes one JavaScript string literal from an exec script. */
function unquote(literal: string): string {
  const quote = literal.charAt(0);
  const body = literal.slice(1, -1);
  if (quote === '"') {
    try {
      return JSON.parse(literal) as string;
    } catch {
      return body;
    }
  }
  return body.replace(/\\(.)/gs, (_, ch: string) => (ch === 'n' ? '\n' : ch === 't' ? '\t' : ch === 'r' ? '\r' : ch));
}

const STRING_LITERAL = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/gs;

/** The source between the parens of a call opening at `open`, skipping parens inside strings. */
function callArguments(source: string, open: number): string {
  let depth = 0;
  let quote = '';
  for (let i = open; i < source.length; i++) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')' && --depth === 0) return source.slice(open + 1, i);
  }
  return source.slice(open + 1);
}

/** Value of a `key: "…"` (or `"key": "…"`) property in an object-literal source. */
function stringProperty(source: string, key: string): string | undefined {
  const re = new RegExp(`(?:["']${key}["']|\\b${key})\\s*:\\s*(${STRING_LITERAL.source})`, 's');
  const m = re.exec(source);
  return m ? unquote(m[1]) : undefined;
}

/** Every string literal in a source, decoded. */
function literals(source: string): string[] {
  return Array.from(source.matchAll(STRING_LITERAL), (m) => unquote(m[0]));
}

/**
 * The tool calls one Codex "code mode" `exec` script makes. Newer Codex models
 * do not call shell or patch tools directly: they send a short JavaScript
 * program that awaits `tools.shell_command({...})`, `tools.apply_patch(...)`
 * and so on. PRISM needs the calls themselves, so they are read back out.
 */
export function execScriptCalls(script: string): ToolUse[] {
  const calls: ToolUse[] = [];
  let arrayCommandsTaken = false;
  for (const m of script.matchAll(/tools\.([A-Za-z0-9_]+)\s*\(/g)) {
    const name = m[1];
    const args = callArguments(script, (m.index ?? 0) + m[0].length - 1);
    if (name === 'shell_command' || name === 'exec_command' || name === 'shell') {
      const command = stringProperty(args, 'command') ?? stringProperty(args, 'cmd');
      if (command) {
        calls.push({ name: 'Bash', input: { command } });
      } else if (!arrayCommandsTaken) {
        // `const cmds = ["a", "b"]; cmds.map(command => tools.shell_command({ command }))`
        arrayCommandsTaken = true;
        for (const arr of script.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\[([\s\S]*?)\]\s*;/g)) {
          if (!new RegExp(`\\b${arr[1].replace(/\$/g, '\\$')}\\.map\\s*\\(`).test(script)) continue;
          for (const command of literals(arr[2])) calls.push({ name: 'Bash', input: { command } });
        }
      }
    } else if (name === 'apply_patch') {
      const patch = [...literals(args), ...literals(script)].find((s) => s.includes('*** Begin Patch'));
      if (patch) calls.push(...patchCalls(patch));
    } else if (name === 'web__run' || name === 'web_search') {
      const queries = Array.from(
        args.matchAll(new RegExp(`(?:["']q["']|\\bq)\\s*:\\s*(${STRING_LITERAL.source})`, 'gs')),
        (q) => unquote(q[1]),
      );
      calls.push({ name: 'WebSearch', input: { query: queries.join(' | ') } });
    } else if (name === 'update_plan') {
      calls.push({ name: 'TodoWrite', input: { plan: args } });
    }
  }
  return calls;
}

/**
 * One `Write` (added file) or `Edit` (updated or deleted file) per file an
 * `apply_patch` envelope touches, with the removed and added lines as the
 * edit's old and new text.
 */
export function patchCalls(patch: string): ToolUse[] {
  const calls: ToolUse[] = [];
  let current: { kind: 'add' | 'update' | 'delete'; file: string; added: string[]; removed: string[] } | null = null;
  const flush = (): void => {
    if (!current) return;
    if (current.kind === 'add') {
      calls.push({ name: 'Write', input: { file_path: current.file, content: current.added.join('\n') } });
    } else {
      calls.push({
        name: 'Edit',
        input: { file_path: current.file, old_string: current.removed.join('\n'), new_string: current.added.join('\n') },
      });
    }
    current = null;
  };
  for (const line of patch.split(/\r?\n/)) {
    const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (header) {
      flush();
      current = { kind: header[1].toLowerCase() as 'add' | 'update' | 'delete', file: header[2].trim(), added: [], removed: [] };
      continue;
    }
    if (!current) continue;
    const move = /^\*\*\* Move to: (.+)$/.exec(line);
    if (move) current.file = move[1].trim();
    else if (line.startsWith('***')) flush();
    else if (line.startsWith('+')) current.added.push(line.slice(1));
    else if (line.startsWith('-')) current.removed.push(line.slice(1));
  }
  flush();
  return calls;
}

/** The tool_use blocks one Codex `function_call` / `custom_tool_call` stands for. */
export function codexToolCalls(payload: Json): ToolUse[] {
  const name = str(payload.name) ?? 'tool';
  const raw = payload.type === 'custom_tool_call' ? payload.input : payload.arguments;
  const text = typeof raw === 'string' ? raw : raw == null ? '' : JSON.stringify(raw);
  let args: Json | null = null;
  try {
    args = obj(JSON.parse(text));
  } catch {
    args = obj(raw);
  }

  if (name === 'exec') {
    const calls = execScriptCalls(text);
    if (calls.length > 0) return calls;
    return [{ name: 'exec', input: { script: text } }];
  }
  if (name === 'shell_command' || name === 'exec_command' || name === 'shell' || name === 'local_shell') {
    let command: unknown = args?.command ?? args?.cmd ?? text;
    // The original `shell` tool takes argv: ["bash", "-lc", "npm test"].
    if (Array.isArray(command)) {
      const argv = command.map(String);
      command = argv.length >= 3 && /^-\w*c$/.test(argv[1]) ? argv.slice(2).join(' ') : argv.join(' ');
    }
    return [{ name: 'Bash', input: { command: String(command) } }];
  }
  if (name === 'apply_patch') {
    const patch = typeof args?.input === 'string' ? args.input : text;
    const calls = patchCalls(patch);
    return calls.length > 0 ? calls : [{ name: 'apply_patch', input: { patch } }];
  }
  if (name === 'update_plan') return [{ name: 'TodoWrite', input: args ?? { plan: text } }];
  if (name === 'write_stdin') return [{ name: 'BashInput', input: args ?? { chars: text } }];
  return [{ name, input: args ?? { input: text } }];
}

/**
 * Whether a Codex tool output reports a failure. Shell output carries an
 * `Exit code: N` line (newer builds) or a JSON envelope with
 * `metadata.exit_code` (older ones); code-mode scripts that throw say
 * `Script failed` / `Script error:`. Anything else counts as success.
 */
export function codexOutputFailed(output: string): boolean {
  const trimmed = output.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = obj(JSON.parse(trimmed));
      const code = obj(parsed?.metadata)?.exit_code ?? parsed?.exit_code;
      if (typeof code === 'number') return code !== 0;
    } catch {
      // Not JSON after all.
    }
  }
  const exit = /^Exit code:\s*(-?\d+)/im.exec(trimmed);
  if (exit) return Number(exit[1]) !== 0;
  return /^Script (?:failed|error)/im.test(trimmed);
}

// ── Conversion ─────────────────────────────────────────────────────────

export interface ConvertOptions {
  /**
   * The `cwd` written on every row. PRISM looks for the project's instruction
   * file at `<cwd>/CLAUDE.md`; pointing it at a staging directory that holds
   * the project's AGENTS.md under that name makes PRISM check AGENTS.md.
   */
  cwd?: string;
  /** Marks every row as a sidechain (a sub-agent's transcript). */
  sidechain?: boolean;
}

export interface ConvertedRollout {
  meta: CodexMeta | null;
  /** Transcript rows in PRISM's input format, one JSON document per line. */
  jsonl: string;
  /** The first prompt, for a session title. */
  firstPrompt: string | null;
  /** Every model the session ran on, in order of first use. */
  models: string[];
  /** Whether the rollout's last line was cut off mid-write. */
  truncated: boolean;
  /** Prompts the user typed (PRISM's turns). */
  turns: number;
}

/** Rewrites one Codex rollout into PRISM's transcript format. */
export function convertCodexRollout(text: string, options: ConvertOptions = {}): ConvertedRollout {
  const entries: Json[] = [];
  let truncated = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = obj(JSON.parse(line));
      if (parsed) entries.push(parsed);
      truncated = false;
    } catch {
      truncated = true; // stays true only if no valid line follows
    }
  }

  let meta: CodexMeta | null = null;
  for (const e of entries) {
    if (e.type === 'session_meta') {
      meta = readCodexMeta(e.payload);
      if (meta) break;
    }
  }

  // Codex records a compaction twice in some builds: a `compacted` row with the
  // replacement history and a `context_compacted` event. Count one kind only.
  const hasCompactedEvents = entries.some(
    (e) => e.type === 'event_msg' && obj(e.payload)?.type === 'context_compacted',
  );

  const sessionId = meta?.id ?? 'codex-session';
  const cwd = options.cwd ?? meta?.cwd ?? '';
  const sidechain = options.sidechain === true;
  const models: string[] = [];
  const rows: string[] = [];
  let firstPrompt: string | null = null;
  let turns = 0;
  let previous: string | null = null;
  let counter = 0;
  let lastTimestamp = '';

  const push = (type: 'user' | 'assistant' | 'system', timestamp: string, body: Json): void => {
    const uuid = `${sessionId}-${++counter}`;
    rows.push(
      JSON.stringify({
        type,
        uuid,
        parentUuid: previous,
        isSidechain: sidechain,
        sessionId,
        timestamp,
        version: 'codex',
        cwd,
        gitBranch: null,
        ...body,
      }),
    );
    previous = uuid;
  };
  const prompt = (timestamp: string, content: string): void => {
    if (!content.trim()) return;
    turns++;
    firstPrompt ??= content.trim();
    push('user', timestamp, { message: { role: 'user', content: [{ type: 'text', text: content }] } });
  };
  const compaction = (timestamp: string): void => {
    push('system', timestamp, { subtype: 'compact_boundary', summary: 'Context compacted' });
  };

  for (const e of entries) {
    const payload = obj(e.payload);
    if (!payload) continue;
    const timestamp = str(e.timestamp) ?? lastTimestamp;
    lastTimestamp = timestamp;

    if (e.type === 'turn_context') {
      const model = str(payload.model);
      if (model && !models.includes(model)) models.push(model);
      continue;
    }

    if (e.type === 'compacted') {
      if (!hasCompactedEvents) compaction(timestamp);
      continue;
    }

    if (e.type === 'event_msg') {
      if (payload.type === 'user_message') {
        if (!payload.kind || payload.kind === 'plain') prompt(timestamp, typeof payload.message === 'string' ? payload.message : '');
      } else if (payload.type === 'item_completed') {
        const item = obj(payload.item);
        if (item?.type === 'UserMessage') prompt(timestamp, codexText(item.content));
      } else if (payload.type === 'context_compacted') {
        compaction(timestamp);
      }
      continue;
    }

    if (e.type !== 'response_item') continue;

    if (payload.type === 'message' && payload.role === 'assistant') {
      const content = codexText(payload.content);
      if (content.trim()) {
        push('assistant', timestamp, { message: { role: 'assistant', content: [{ type: 'text', text: content }] } });
      }
    } else if (payload.type === 'reasoning') {
      const summary = Array.isArray(payload.summary)
        ? payload.summary.map((s) => (obj(s) && typeof obj(s)?.text === 'string' ? (obj(s)?.text as string) : '')).filter(Boolean).join('\n')
        : '';
      if (summary.trim()) {
        push('assistant', timestamp, { message: { role: 'assistant', content: [{ type: 'thinking', thinking: summary }] } });
      }
    } else if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
      const callId = str(payload.call_id) ?? `${sessionId}-call-${counter}`;
      const calls = codexToolCalls(payload);
      push('assistant', timestamp, {
        message: {
          role: 'assistant',
          content: calls.map((call, i) => ({
            type: 'tool_use',
            id: i === 0 ? callId : `${callId}#${i}`,
            name: call.name,
            input: call.input,
          })),
        },
      });
    } else if (payload.type === 'web_search_call') {
      const query = str(obj(payload.action)?.query) ?? '';
      push('assistant', timestamp, {
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: str(payload.id) ?? `${sessionId}-search-${counter}`, name: 'WebSearch', input: { query } }],
        },
      });
    } else if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
      const raw = payload.output;
      const output = typeof raw === 'string' ? raw : obj(raw) && typeof obj(raw)?.content === 'string' ? (obj(raw)?.content as string) : codexText(raw) || JSON.stringify(raw ?? '');
      push('user', timestamp, {
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: str(payload.call_id) ?? '',
              content: output,
              is_error: codexOutputFailed(output),
            },
          ],
        },
      });
    }
  }

  // PRISM marks a session truncated when its last line is not valid JSON;
  // keep that signal through the rewrite.
  let jsonl = rows.join('\n') + (rows.length ? '\n' : '');
  if (truncated) jsonl += '{"type":"assistant","truncated":\n';

  return { meta, jsonl, firstPrompt, models, truncated, turns };
}

// ── Report wording ─────────────────────────────────────────────────────

/**
 * PRISM words its findings for Claude Code. For a Codex report the checked
 * instruction file is AGENTS.md and the shell tool is not called Bash.
 */
export function codexWording(text: string): string {
  return text
    .replace(/CLAUDE\.md/g, 'AGENTS.md')
    .replace(/interactive Bash command/g, 'interactive shell command')
    .replace(/Retry loop detected: Bash /g, 'Retry loop detected: shell ');
}
