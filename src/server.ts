/**
 * PRISM plugin backend.
 *
 * Runs as a CloudCLI plugin subprocess and shells out to the locally
 * installed `prism` CLI (pip install prism-cc). Endpoints:
 *
 *   GET /health                                   -> { installed, version }
 *   GET /sessions?agent=..&path=..                -> { agent, supported, sessions, reason? }
 *   GET /report[?path=..][&agent=..][&session=..] -> { agent, supported, reports: PrismReport[], reason? }
 *
 * `agent` is claude (the default), codex or antigravity. For Claude, with
 * ?path= the report is scoped to that project (prism maps the real workspace
 * path to its session directory under ~/.claude/projects); without it, prism
 * analyzes every project it can discover. Codex rollouts are rewritten into
 * PRISM's input format in a scratch directory first (see ./codex.ts).
 * Antigravity has no on-disk transcript and is reported as not supported.
 */

import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import spawn from 'cross-spawn';
import { buildAnalyzeArgs, explainPrismFailure, parseReports, parseVersion, type PrismReport } from './lib.js';
import { codexWording } from './codex.js';
import {
  AGENT_IDS,
  ANTIGRAVITY_REASON,
  claudeProjectCwd,
  isSafeId,
  listClaudeSessions,
  listCodexSessions,
  stageClaudeSession,
  stageCodex,
  type AgentId,
} from './sources.js';

// ── prism invocation ───────────────────────────────────────────────────

const PRISM_BIN = process.env.PRISM_BIN || 'prism';
const PRISM_TIMEOUT_MS = 120_000;
const MAX_BUFFER = 16 * 1024 * 1024;

interface PrismError extends Error {
  notInstalled?: boolean;
}

/**
 * Build the environment for the prism subprocess.
 *
 * The CloudCLI host launches plugin servers with a deliberately stripped env
 * (PATH/HOME/NODE_ENV/PLUGIN_NAME only). On Windows that drops the variables a
 * Python console-script needs to bootstrap: without `APPDATA`, CPython can't
 * compute the per-user `site-packages` path, so a `pip install --user` prism
 * launches its `prism.exe` shim but then dies with
 * `ModuleNotFoundError: No module named 'prism'` — surfacing as the PRISM tab's
 * "RPC error 400". `prism --version` works in the user's own shell precisely
 * because that shell still has these vars; the only difference is the env.
 *
 * Re-derive the essentials from the real user profile (os.homedir() resolves
 * via the OS even when USERPROFILE is unset) and fill in only what's missing,
 * so prism's interpreter can find its packages. No effect off Windows.
 */
function buildPrismEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    // prism renders through a rich console; force plain, unwrapped output so
    // the piped JSON survives intact.
    NO_COLOR: '1',
    TERM: 'dumb',
    COLUMNS: '4096',
  };

  if (process.platform === 'win32') {
    const home = process.env.USERPROFILE || os.homedir();
    if (home) {
      env.USERPROFILE ??= home;
      env.APPDATA ??= path.join(home, 'AppData', 'Roaming');
      env.LOCALAPPDATA ??= path.join(home, 'AppData', 'Local');
      env.TEMP ??= path.join(home, 'AppData', 'Local', 'Temp');
      env.TMP ??= env.TEMP;
    }
    env.SystemRoot ??= process.env.windir || 'C:\\Windows';
    env.windir ??= env.SystemRoot;
    env.PATHEXT ??= '.COM;.EXE;.BAT;.CMD';
  }

  return env;
}

function runPrism(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    // cross-spawn (not node:child_process) so a Windows `.cmd`/`.bat` prism
    // shim — the usual shape of a pip/pipx console script — launches instead
    // of failing with `spawn EINVAL`. Args stay an array, so the project path
    // is never run through a shell (no quoting/injection surprises).
    const child = spawn(PRISM_BIN, args, {
      windowsHide: true,
      // The host strips Windows-essential vars from the plugin subprocess env;
      // restore them so a `pip install --user` prism can import its package.
      env: buildPrismEnv(),
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;

    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    // Ask the child to stop, then force-kill if it ignores SIGTERM, so a
    // wedged prism can never leave this promise (and the request) hanging.
    // Idempotent: a second call (e.g. timeout then overflow) must not orphan
    // the first SIGKILL timer.
    const terminate = (): void => {
      if (killTimer) return;
      child.kill();
      killTimer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, PRISM_TIMEOUT_MS);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_BUFFER) {
        terminate();
        settle(() => reject(new Error('prism output exceeded buffer limit')));
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (settled) return;
      stderrBytes += chunk.length;
      if (stderrBytes > MAX_BUFFER) {
        terminate();
        settle(() => reject(new Error('prism output exceeded buffer limit')));
        return;
      }
      stderrChunks.push(chunk);
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      settle(() => {
        if (err.code === 'ENOENT') {
          const e: PrismError = new Error(
            'prism is not installed or not on PATH (pip install prism-cc)',
          );
          e.notInstalled = true;
          reject(e);
        } else {
          reject(err);
        }
      });
    });

    child.on('close', (code) => {
      // Process is gone, so the hard-kill fallback is no longer needed.
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      // Decode once, at the end: concatenating raw bytes before decoding
      // keeps multi-byte UTF-8 sequences that straddle a chunk boundary
      // intact (a per-chunk toString() would corrupt them).
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      settle(() => {
        if (timedOut) {
          reject(new Error(`prism timed out after ${PRISM_TIMEOUT_MS}ms`));
        } else if (code !== 0) {
          reject(new Error((stderr || `prism exited with code ${code}`).trim()));
        } else {
          resolve(stdout);
        }
      });
    });
  });
}

// ── Request handlers ───────────────────────────────────────────────────

async function handleHealth(): Promise<{ installed: boolean; version: string | null; problem?: string }> {
  try {
    const stdout = await runPrism(['--version']);
    return { installed: true, version: parseVersion(stdout) };
  } catch (err) {
    if ((err as PrismError).notInstalled) {
      return { installed: false, version: null };
    }
    // A known way for prism to be installed but unable to start: answer it
    // as a state (the host turns an error status into a bare "RPC error").
    const explained = explainPrismFailure((err as Error).message);
    if (explained !== (err as Error).message) {
      return { installed: false, version: null, problem: explained };
    }
    throw err;
  }
}

function parseAgent(value: string | null): AgentId {
  return AGENT_IDS.includes(value as AgentId) ? (value as AgentId) : 'claude';
}

/** A project path that is safe to look up (absolute, no traversal), or null. */
function safeProjectPath(projectPath: string | null): string | null {
  if (projectPath === null || !path.isAbsolute(projectPath) || projectPath.includes('..')) return null;
  return projectPath;
}

type AgentReply = { agent: AgentId; supported: boolean; reason?: string };

async function handleSessions(agent: AgentId, rawPath: string | null): Promise<AgentReply & { sessions: unknown[] }> {
  if (agent === 'antigravity') {
    return { agent, supported: false, reason: ANTIGRAVITY_REASON, sessions: [] };
  }
  const projectPath = safeProjectPath(rawPath);
  if (!projectPath) return { agent, supported: true, sessions: [] };
  try {
    const sessions = agent === 'codex' ? await listCodexSessions(projectPath) : await listClaudeSessions(projectPath);
    return { agent, supported: true, sessions };
  } catch (err) {
    console.error(`[prism] could not list ${agent} sessions for ${projectPath}: ${(err as Error).message}`);
    return { agent, supported: true, sessions: [] };
  }
}

/** Runs `fn` with a scratch directory that is always removed afterwards. */
async function withStage<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cloudcli-prism-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function analyze(projectPath: string | null, agent: AgentId, sessionId: string | null): Promise<PrismReport[]> {
  if (agent === 'claude' && !sessionId) {
    // As before agents were added: prism reads ~/.claude/projects itself.
    const reports = parseReports(await runPrism(buildAnalyzeArgs(projectPath ?? undefined)));
    // Only the shown name changes: the real path instead of PRISM's rebuild
    // of it from the directory name.
    return Promise.all(reports.map(async (r) => ({
      ...r,
      display_name: projectPath ?? (await claudeProjectCwd(r.project)) ?? r.display_name,
    })));
  }

  if (agent === 'claude') {
    if (!projectPath || !sessionId) return [];
    return withStage(async (stage) => {
      const dir = await stageClaudeSession(projectPath, sessionId, stage);
      if (!dir) return [];
      const reports = parseReports(await runPrism(buildAnalyzeArgs(dir)));
      return reports.map((r) => ({ ...r, display_name: projectPath }));
    });
  }

  // Codex
  return withStage(async (stage) => {
    const staged = await stageCodex(stage, { projectPath: projectPath ?? undefined, sessionId: sessionId ?? undefined });
    if (staged.projects.size === 0) return [];
    const args = staged.projects.size === 1 && projectPath
      ? buildAnalyzeArgs(path.join(staged.baseDir, [...staged.projects.keys()][0]))
      : buildAnalyzeArgs(undefined, staged.baseDir);
    const reports = parseReports(await runPrism(args));
    return reports.map((r) => ({
      ...r,
      display_name: staged.projects.get(r.project) ?? r.display_name,
      top_issues: (r.top_issues ?? []).map((i) => ({ ...i, description: codexWording(String(i.description ?? '')) })),
    }));
  });
}

async function handleReport(
  rawPath: string | null,
  agent: AgentId,
  rawSession: string | null,
): Promise<AgentReply & { reports: unknown[] }> {
  if (agent === 'antigravity') {
    return { agent, supported: false, reason: ANTIGRAVITY_REASON, reports: [] };
  }
  // A specific project that can't be analyzed is a no-data state, not an
  // error: a suspicious/relative path (never handed to prism), a project with
  // no recorded sessions yet, or any case where prism produces no report.
  // Return an empty list so the tab renders a clean "no data" view instead of
  // surfacing an error. Only "prism isn't installed" is allowed to propagate
  // (so the install hint shows); everything else degrades to empty.
  const projectPath = safeProjectPath(rawPath);
  if (rawPath !== null && projectPath === null) {
    return { agent, supported: true, reports: [] };
  }
  const sessionId = rawSession && isSafeId(rawSession) ? rawSession : null;
  if (rawSession && !sessionId) {
    return { agent, supported: true, reports: [] };
  }
  try {
    const reports = await analyze(projectPath, agent, sessionId);
    return { agent, supported: true, reports: reports.map((r) => ({ ...r, agent })) };
  } catch (err) {
    if ((err as PrismError).notInstalled) {
      throw err;
    }
    // By product requirement the tab must never show an error, so every other
    // failure — for a selected project AND the all-projects overview — degrades
    // to an empty result. To avoid masking genuine faults silently, log them to
    // the plugin server's stderr (never seen by the user), tagged so a real
    // prism crash is distinguishable in the logs from an ordinary "no sessions".
    const scope = `${agent} ${projectPath === null ? 'overview' : `project ${projectPath}`}${sessionId ? ` session ${sessionId}` : ''}`;
    console.error(`[prism] no report for ${scope}: ${(err as Error).message}`);
    return { agent, supported: true, reports: [] };
  }
}

// ── HTTP server ────────────────────────────────────────────────────────

const server = http.createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');

  const respond = (promise: Promise<unknown>): void => {
    promise
      .then((payload) => {
        res.end(JSON.stringify(payload));
      })
      .catch((err: PrismError) => {
        res.writeHead(err.notInstalled ? 503 : 400);
        res.end(JSON.stringify({ error: err.message, notInstalled: !!err.notInstalled }));
      });
  };

  if (req.method === 'GET' && req.url?.startsWith('/health')) {
    respond(handleHealth());
    return;
  }

  if (req.method === 'GET' && req.url?.startsWith('/sessions')) {
    const { searchParams } = new URL(req.url, 'http://localhost');
    respond(handleSessions(parseAgent(searchParams.get('agent')), searchParams.get('path')));
    return;
  }

  if (req.method === 'GET' && req.url?.startsWith('/report')) {
    const { searchParams } = new URL(req.url, 'http://localhost');
    respond(handleReport(searchParams.get('path'), parseAgent(searchParams.get('agent')), searchParams.get('session')));
    return;
  }

  res.writeHead(404);
  res.end(JSON.stringify({ error: 'Not found' }));
});

server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  if (addr && typeof addr !== 'string') {
    // Signal readiness to the host: this JSON line is required
    console.log(JSON.stringify({ ready: true, port: addr.port }));
  }
});
