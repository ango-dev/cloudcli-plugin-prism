/**
 * Where each agent's sessions live on disk, how to list them for the session
 * picker, and how to stage them for PRISM.
 *
 * - Claude Code: `~/.claude/projects/<encoded project path>/<session>.jsonl`,
 *   PRISM's native input. A whole project is handed to PRISM as-is; a single
 *   session is copied into a scratch project directory of its own.
 * - Codex: `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-*.jsonl` (CODEX_HOME
 *   defaults to `~/.codex`). Rollouts are rewritten by ./codex.ts into
 *   PRISM's format in a scratch directory, grouped by the session's cwd.
 * - Antigravity: agy keeps conversations in its own store and only replays
 *   them over ACP (`session/load`); there is no transcript on disk to read.
 *   Not supported yet — see ANTIGRAVITY_REASON.
 *
 * Everything here only reads the agents' files; writes go to the scratch
 * directory the caller passes in and removes afterwards.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { convertCodexRollout, readCodexMeta, type CodexMeta } from './codex.js';
import { modelLabel } from './models.js';

export type AgentId = 'claude' | 'codex' | 'antigravity';

export const AGENT_IDS: AgentId[] = ['claude', 'codex', 'antigravity'];

export const ANTIGRAVITY_REASON =
  'Antigravity (agy) keeps its conversations in its own store and only replays them through agy itself, ' +
  'so there is no session transcript on disk for PRISM to score, and the replay carries no compaction or ' +
  'truncation markers. Scores would be guesses, so none are shown.';

export interface SessionSummary {
  id: string;
  title: string;
  updatedAt: string;
  model: string | null;
  modelLabel: string | null;
}

/** Sessions listed per agent and project, at most this many (newest first). */
const MAX_LISTED = 200;
/**
 * How much of a transcript is read to find its title and model. A Codex
 * rollout opens with its instructions (session_meta, AGENTS.md), so it gets
 * more room than a Claude transcript.
 */
const CLAUDE_HEAD_BYTES = 128 * 1024;
const CODEX_HEAD_BYTES = 512 * 1024;
const TITLE_LENGTH = 90;

// ── Small helpers ──────────────────────────────────────────────────────

export function claudeProjectsDir(): string {
  return path.join(os.homedir(), '.claude', 'projects');
}

export function codexHome(): string {
  return process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
}

/** Compare project paths the way the OS does (trailing separators ignored). */
export function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => {
    const trimmed = p.replace(/[\\/]+$/, '') || p;
    return process.platform === 'win32' ? trimmed.replace(/\//g, '\\').toLowerCase() : trimmed;
  };
  return norm(a) === norm(b);
}

/** PRISM's directory name for a project path (separators and colons to hyphens). */
export function prismEncode(projectPath: string): string {
  return projectPath.replace(/[\\/:]/g, '-');
}

/** Session ids are file names here: keep them to a safe alphabet. */
export function isSafeId(id: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) && !id.includes('..');
}

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > TITLE_LENGTH ? `${flat.slice(0, TITLE_LENGTH - 1)}…` : flat;
}

/** The complete lines in the first `max` bytes of a file. */
async function readHead(file: string, max: number): Promise<string[]> {
  const handle = await fs.open(file, 'r');
  try {
    const buffer = Buffer.alloc(max);
    const { bytesRead } = await handle.read(buffer, 0, max, 0);
    const text = buffer.subarray(0, bytesRead).toString('utf8');
    const lines = text.split(/\r?\n/);
    if (bytesRead === max) lines.pop(); // the last line may be cut off
    return lines.filter((l) => l.trim());
  } finally {
    await handle.close();
  }
}

function parse(line: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(line);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

// ── Claude Code ────────────────────────────────────────────────────────

/**
 * Candidate transcript directories for a project. Claude Code replaces every
 * character that is not a letter or digit with a hyphen; PRISM's own lookup
 * only replaces separators and colons. Both are tried.
 */
export function claudeDirNames(projectPath: string): string[] {
  return [...new Set([projectPath.replace(/[^A-Za-z0-9]/g, '-'), prismEncode(projectPath)])];
}

interface ClaudeFile {
  id: string;
  file: string;
  mtimeMs: number;
  size: number;
}

/** Listed Claude sessions, keyed by file; reused while the file is unchanged. */
const claudeCache = new Map<string, { mtimeMs: number; size: number; summary: SessionSummary }>();

async function claudeSessionFiles(projectPath: string): Promise<ClaudeFile[]> {
  const files: ClaudeFile[] = [];
  for (const name of claudeDirNames(projectPath)) {
    const dir = path.join(claudeProjectsDir(), name);
    let entries: string[];
    try {
      entries = await fs.readdir(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.endsWith('.jsonl')) continue;
      const id = entry.slice(0, -'.jsonl'.length);
      if (!isSafeId(id) || files.some((f) => f.id === id)) continue;
      const file = path.join(dir, entry);
      try {
        const stat = await fs.stat(file);
        if (stat.isFile()) files.push({ id, file, mtimeMs: stat.mtimeMs, size: stat.size });
      } catch {
        // Removed while listing.
      }
    }
  }
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** Text of a Claude user message that the user actually typed, or null. */
function claudePromptText(record: Record<string, unknown>): string | null {
  if (record.type !== 'user' || record.isMeta === true || record.isSidechain === true) return null;
  const message = record.message as { content?: unknown } | undefined;
  const content = message?.content;
  let text = '';
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content)) {
    if (content.some((b) => b && typeof b === 'object' && (b as { type?: string }).type === 'tool_result')) return null;
    text = content
      .map((b) => (b && typeof b === 'object' && (b as { type?: string }).type === 'text' ? String((b as { text?: unknown }).text ?? '') : ''))
      .join(' ');
  }
  const trimmed = text.trim();
  if (!trimmed || trimmed.startsWith('<') || trimmed.startsWith('Caveat:') || trimmed.startsWith('[Request interrupted')) return null;
  if (trimmed.startsWith('This session is being continued')) return null;
  return trimmed;
}

export async function listClaudeSessions(projectPath: string): Promise<SessionSummary[]> {
  const files = (await claudeSessionFiles(projectPath)).slice(0, MAX_LISTED);
  const sessions: SessionSummary[] = [];
  for (const f of files) {
    const cached = claudeCache.get(f.file);
    if (cached && cached.mtimeMs === f.mtimeMs && cached.size === f.size) {
      sessions.push(cached.summary);
      continue;
    }
    let lines: string[] = [];
    try {
      lines = await readHead(f.file, CLAUDE_HEAD_BYTES);
    } catch {
      continue;
    }
    let prompt: string | null = null;
    let named: string | null = null;
    let model: string | null = null;
    for (const line of lines) {
      const r = parse(line);
      if (!r) continue;
      if (r.type === 'custom-title' && typeof r.customTitle === 'string') named = r.customTitle;
      else if (r.type === 'summary' && typeof r.summary === 'string' && !named) named = r.summary;
      prompt ??= claudePromptText(r);
      if (!model && r.type === 'assistant') {
        const m = (r.message as { model?: unknown } | undefined)?.model;
        if (typeof m === 'string' && m !== '<synthetic>') model = m;
      }
    }
    const summary: SessionSummary = {
      id: f.id,
      title: oneLine(named || prompt || 'Untitled session'),
      updatedAt: new Date(f.mtimeMs).toISOString(),
      model,
      modelLabel: modelLabel(model),
    };
    claudeCache.set(f.file, { mtimeMs: f.mtimeMs, size: f.size, summary });
    sessions.push(summary);
  }
  return sessions;
}

/**
 * The real path of a Claude project directory, read from the `cwd` its newest
 * transcript records. PRISM rebuilds the path from the directory name, which
 * turns every hyphen into a slash (`my-app` reads as `my/app`).
 */
export async function claudeProjectCwd(encoded: string): Promise<string | null> {
  if (!encoded || encoded.includes('..') || /[\\/]/.test(encoded)) return null;
  const dir = path.join(claudeProjectsDir(), encoded);
  let newest: { file: string; mtimeMs: number } | null = null;
  try {
    for (const entry of await fs.readdir(dir)) {
      if (!entry.endsWith('.jsonl')) continue;
      const file = path.join(dir, entry);
      const { mtimeMs } = await fs.stat(file);
      if (!newest || mtimeMs > newest.mtimeMs) newest = { file, mtimeMs };
    }
    if (!newest) return null;
    for (const line of await readHead(newest.file, 64 * 1024)) {
      const cwd = parse(line)?.cwd;
      if (typeof cwd === 'string' && cwd) return cwd;
    }
  } catch {
    // Unreadable: keep PRISM's name.
  }
  return null;
}

/**
 * Copies one Claude session (and its sub-agent transcripts) into a scratch
 * project directory and returns that directory, for `prism analyze --project`.
 * The rows keep their real `cwd`, so PRISM still finds the project's CLAUDE.md.
 */
export async function stageClaudeSession(projectPath: string, sessionId: string, stageRoot: string): Promise<string | null> {
  const match = (await claudeSessionFiles(projectPath)).find((f) => f.id === sessionId);
  if (!match) return null;
  const dir = path.join(stageRoot, prismEncode(projectPath));
  await fs.mkdir(dir, { recursive: true });
  await fs.copyFile(match.file, path.join(dir, `${sessionId}.jsonl`));
  const subagents = path.join(path.dirname(match.file), sessionId, 'subagents');
  try {
    const entries = await fs.readdir(subagents);
    const target = path.join(dir, sessionId, 'subagents');
    await fs.mkdir(target, { recursive: true });
    for (const entry of entries) {
      if (entry.endsWith('.jsonl')) await fs.copyFile(path.join(subagents, entry), path.join(target, entry));
    }
  } catch {
    // No sub-agents.
  }
  return dir;
}

// ── Codex ──────────────────────────────────────────────────────────────

interface Rollout {
  file: string;
  mtimeMs: number;
  meta: CodexMeta;
  firstPrompt: string | null;
  model: string | null;
}

/** Head-parsed rollouts, keyed by file; reused while the file is unchanged. */
const rolloutCache = new Map<string, { mtimeMs: number; size: number; rollout: Rollout | null }>();

async function rolloutFiles(dir: string, depth = 4): Promise<string[]> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory() && depth > 0) files.push(...(await rolloutFiles(full, depth - 1)));
    else if (entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith('.jsonl')) files.push(full);
  }
  return files;
}

async function readRollout(file: string): Promise<Rollout | null> {
  let stat;
  try {
    stat = await fs.stat(file);
  } catch {
    return null;
  }
  const cached = rolloutCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.rollout;

  let rollout: Rollout | null = null;
  try {
    let meta: CodexMeta | null = null;
    let firstPrompt: string | null = null;
    let model: string | null = null;
    for (const line of await readHead(file, CODEX_HEAD_BYTES)) {
      const r = parse(line);
      const payload = r?.payload as Record<string, unknown> | undefined;
      if (!r || !payload) continue;
      if (!meta && r.type === 'session_meta') meta = readCodexMeta(payload);
      else if (!model && r.type === 'turn_context' && typeof payload.model === 'string') model = payload.model;
      else if (!firstPrompt && r.type === 'event_msg') {
        if (payload.type === 'user_message' && (!payload.kind || payload.kind === 'plain') && typeof payload.message === 'string' && payload.message.trim()) {
          firstPrompt = payload.message;
        } else if (payload.type === 'item_completed') {
          const item = payload.item as { type?: string; content?: unknown } | undefined;
          if (item?.type === 'UserMessage' && Array.isArray(item.content)) {
            const text = item.content.map((c) => (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string' ? (c as { text: string }).text : '')).join('');
            if (text.trim()) firstPrompt = text;
          }
        }
      }
      if (meta && model && firstPrompt) break;
    }
    if (meta) rollout = { file, mtimeMs: stat.mtimeMs, meta, firstPrompt, model };
  } catch {
    rollout = null;
  }
  rolloutCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, rollout });
  return rollout;
}

async function allRollouts(): Promise<Rollout[]> {
  const files = await rolloutFiles(path.join(codexHome(), 'sessions'));
  const rollouts: Rollout[] = [];
  for (const file of files) {
    const r = await readRollout(file);
    if (r) rollouts.push(r);
  }
  return rollouts.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** Thread names Codex keeps in `session_index.jsonl` (renamed threads). */
async function codexThreadNames(): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  let text = '';
  try {
    text = await fs.readFile(path.join(codexHome(), 'session_index.jsonl'), 'utf8');
  } catch {
    return names;
  }
  for (const line of text.split(/\r?\n/)) {
    const r = parse(line);
    if (r && typeof r.id === 'string' && typeof r.thread_name === 'string' && r.thread_name.trim()) {
      names.set(r.id, r.thread_name);
    }
  }
  return names;
}

export async function listCodexSessions(projectPath: string): Promise<SessionSummary[]> {
  const names = await codexThreadNames();
  return (await allRollouts())
    .filter((r) => !r.meta.isSubagent && samePath(r.meta.cwd, projectPath))
    .slice(0, MAX_LISTED)
    .map((r) => ({
      id: r.meta.id,
      title: oneLine(names.get(r.meta.id) || r.firstPrompt || 'Untitled Codex session'),
      updatedAt: new Date(r.mtimeMs).toISOString(),
      model: r.model,
      modelLabel: modelLabel(r.model),
    }));
}

/** Codex's instruction file for a directory: AGENTS.override.md wins over AGENTS.md. */
async function codexInstructions(cwd: string): Promise<string | null> {
  for (const name of ['AGENTS.override.md', 'AGENTS.md']) {
    const candidate = path.join(cwd, name);
    try {
      if ((await fs.stat(candidate)).isFile()) return candidate;
    } catch {
      // Try the next name.
    }
  }
  return null;
}

export interface StagedCodex {
  /** PRISM base directory holding one project directory per cwd. */
  baseDir: string;
  /** Staged project directory name -> the real cwd it stands for. */
  projects: Map<string, string>;
}

/**
 * Rewrites the selected Codex sessions into PRISM projects under
 * `<stageRoot>/projects`, one per cwd: all sessions of `projectPath`, one
 * session (`sessionId`), or every session when neither is given.
 *
 * Each session's rows carry a staging cwd whose CLAUDE.md is a copy of the
 * project's AGENTS.md (or that has none), so PRISM checks Codex against the
 * file Codex actually follows and never against a CLAUDE.md.
 */
export async function stageCodex(
  stageRoot: string,
  scope: { projectPath?: string; sessionId?: string },
): Promise<StagedCodex> {
  const baseDir = path.join(stageRoot, 'projects');
  const projects = new Map<string, string>();
  const rollouts = await allRollouts();
  const children = new Map<string, Rollout[]>();
  for (const r of rollouts) {
    if (r.meta.isSubagent && r.meta.parentId) {
      const list = children.get(r.meta.parentId) ?? [];
      list.push(r);
      children.set(r.meta.parentId, list);
    }
  }

  const selected = rollouts.filter((r) => {
    if (r.meta.isSubagent) return false;
    if (scope.sessionId) return r.meta.id === scope.sessionId && (!scope.projectPath || samePath(r.meta.cwd, scope.projectPath));
    if (scope.projectPath) return samePath(r.meta.cwd, scope.projectPath);
    return true;
  });

  const staging = new Map<string, { dir: string; cwd: string }>();
  for (const r of selected) {
    let target = [...staging.entries()].find(([, v]) => samePath(v.cwd, r.meta.cwd))?.[1];
    if (!target) {
      const index = staging.size;
      const name = prismEncode(r.meta.cwd);
      const dir = path.join(baseDir, name);
      const cwd = path.join(stageRoot, 'instructions', String(index));
      await fs.mkdir(dir, { recursive: true });
      await fs.mkdir(cwd, { recursive: true });
      const agentsMd = await codexInstructions(r.meta.cwd);
      if (agentsMd) await fs.copyFile(agentsMd, path.join(cwd, 'CLAUDE.md'));
      target = { dir, cwd };
      staging.set(name, target);
      projects.set(name, r.meta.cwd);
    }

    const converted = convertCodexRollout(await fs.readFile(r.file, 'utf8'), { cwd: target.cwd });
    const fileId = isSafeId(r.meta.id) ? r.meta.id : `session-${selected.indexOf(r)}`;
    const out = path.join(target.dir, `${fileId}.jsonl`);
    await fs.writeFile(out, converted.jsonl);
    // PRISM orders sessions by modification time; keep Codex's.
    const when = new Date(r.mtimeMs);
    await fs.utimes(out, when, when);

    const subs = children.get(r.meta.id) ?? [];
    if (subs.length > 0) {
      const subDir = path.join(target.dir, fileId, 'subagents');
      await fs.mkdir(subDir, { recursive: true });
      for (const [i, sub] of subs.entries()) {
        const c = convertCodexRollout(await fs.readFile(sub.file, 'utf8'), { cwd: target.cwd, sidechain: true });
        const subId = isSafeId(sub.meta.id) ? sub.meta.id : String(i);
        await fs.writeFile(path.join(subDir, `agent-${subId}.jsonl`), c.jsonl);
      }
    }
  }
  return { baseDir, projects };
}
