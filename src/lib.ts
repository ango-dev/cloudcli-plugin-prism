/**
 * Pure helpers shared by the PRISM plugin backend.
 *
 * Kept free of I/O so they can be unit-tested with node:test against the
 * compiled output in dist/.
 */

// ── Report types (mirror `prism analyze --json` output) ────────────────

export interface PrismDimension {
  grade: string;
  score: number;
  [extra: string]: unknown;
}

export interface PrismIssue {
  severity: string;
  category: string;
  description: string;
}

export interface PrismReport {
  project: string;
  display_name: string;
  /** Set by this plugin: which agent's sessions were scored. */
  agent?: string;
  session_count: number;
  overall_grade: string;
  overall_score: number;
  dimensions: Record<string, PrismDimension>;
  top_issues: PrismIssue[];
  agentsview_health?: unknown;
}

// ── CLI argument construction ──────────────────────────────────────────

/**
 * Build the argv for `prism analyze --json`, optionally scoped to a project
 * (a real workspace path, or a directory of transcripts) and/or reading
 * transcripts from a base directory other than `~/.claude/projects`.
 */
export function buildAnalyzeArgs(projectPath?: string, baseDir?: string): string[] {
  const args = ['analyze', '--json'];
  if (projectPath) {
    args.push('--project', projectPath);
  }
  if (baseDir) {
    args.push('--base-dir', baseDir);
  }
  return args;
}

/**
 * A friendlier message for a prism that cannot start. prism-cc 0.4.1 passes
 * `click_type` to `typer.Option`, which typer 0.29 removed, so a fresh
 * `pip install prism-cc` can crash on import.
 */
export function explainPrismFailure(message: string): string {
  if (/click_type/.test(message)) {
    return 'prism is installed but cannot start: prism-cc 0.4.1 needs a typer release older than 0.29.';
  }
  return message;
}

// ── Output parsing ─────────────────────────────────────────────────────

/** Extract the version number from `prism --version` output. */
export function parseVersion(stdout: string): string | null {
  const match = stdout.match(/prism\s+v(\S+)/);
  return match ? match[1] : null;
}

/**
 * Parse the JSON array printed by `prism analyze --json`.
 *
 * The CLI prints through a rich console, so we locate the outermost array
 * in case any stray output surrounds it.
 */
export function parseReports(stdout: string): PrismReport[] {
  const start = stdout.indexOf('[');
  const end = stdout.lastIndexOf(']');
  if (start === -1 || end <= start) {
    throw new Error('prism returned no JSON report');
  }
  const parsed: unknown = JSON.parse(stdout.slice(start, end + 1));
  if (!Array.isArray(parsed)) {
    throw new Error('prism returned unexpected JSON');
  }
  return parsed as PrismReport[];
}
