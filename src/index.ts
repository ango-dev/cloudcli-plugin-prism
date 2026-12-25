/**
 * PRISM plugin module entry point.
 *
 * Renders post-session health diagnostics for the selected project (or an
 * all-projects overview when none is selected), per coding agent: Claude Code
 * and Codex are scored by PRISM; Antigravity shows a "not supported yet"
 * state. Within a project, a session picker scores one session or all of
 * them. Data comes from the plugin backend, which shells out to the locally
 * installed `prism` CLI.
 */

import type { PluginAPI, PluginContext } from './types.js';

// ── Types (mirror the backend response) ────────────────────────────────

type AgentId = 'claude' | 'codex' | 'antigravity';

interface Dimension {
  grade: string;
  score: number;
}

interface Issue {
  severity: string;
  category: string;
  description: string;
}

interface Report {
  project: string;
  display_name: string;
  session_count: number;
  overall_grade: string;
  overall_score: number;
  dimensions: Record<string, Dimension>;
  top_issues: Issue[];
}

interface Health {
  installed: boolean;
  version: string | null;
  /** Set when prism is installed but cannot start. */
  problem?: string;
}

interface SessionSummary {
  id: string;
  title: string;
  updatedAt: string;
  model: string | null;
  modelLabel: string | null;
}

interface AgentReply {
  agent: AgentId;
  supported: boolean;
  reason?: string;
}

interface ReportReply extends AgentReply {
  reports: Report[];
}

interface SessionsReply extends AgentReply {
  sessions: SessionSummary[];
}

// ── Constants ──────────────────────────────────────────────────────────

// Font stacks match the CloudCLI host, which already loads these faces.
// Single quotes only: these are interpolated into style="..." attributes.
const SANS = "Geist, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";
const MONO = "'Geist Mono', ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace";
const SERIF = "'Source Serif 4', Georgia, Cambria, 'Times New Roman', serif";

// Bump when the stylesheet changes: the host keeps the page (and an older
// version's <style>) alive when a plugin is updated in place.
const STYLE_ID = 'prism-styles-v2';

/** Agents in the order the host lists them, with the host's names and logos. */
const AGENTS: { id: AgentId; name: string; long: string; file: string }[] = [
  { id: 'claude', name: 'Claude', long: 'Claude Code', file: 'CLAUDE.md' },
  { id: 'codex', name: 'Codex', long: 'Codex', file: 'AGENTS.md' },
  { id: 'antigravity', name: 'Antigravity', long: 'Antigravity', file: 'GEMINI.md' },
];

function agentInfo(id: AgentId): (typeof AGENTS)[number] {
  return AGENTS.find((a) => a.id === id) ?? AGENTS[0];
}

function dimensions(agent: AgentId): [string, string][] {
  return [
    ['token_efficiency', 'token efficiency'],
    ['tool_health', 'tool health'],
    ['context_hygiene', 'context hygiene'],
    ['claude_md_adherence', `${agentInfo(agent).file.toLowerCase()} adherence`],
    ['session_continuity', 'session continuity'],
  ];
}

const AGENT_KEY = 'cloudcli-prism:agent';

// ── Theme helpers ──────────────────────────────────────────────────────

// Every colour resolves through a --prism-* variable defined in THEME_CSS,
// which reads the host's HSL-triplet variables (hsl(var(--background))) and
// falls back to the host's default values when a variable is missing. The
// --prism- prefix keeps these from shadowing the host's own variables.

interface ThemeColors {
  bg: string;
  surface: string;
  sunken: string;
  border: string;
  track: string;
  text: string;
  muted: string;
  accent: string;
  dim: string;
  link: string;
  success: string;
  info: string;
  warning: string;
  caution: string;
  danger: string;
}

const COLORS: ThemeColors = {
  bg: 'var(--prism-bg)',
  surface: 'var(--prism-surface)',
  sunken: 'var(--prism-sunken)',
  border: 'var(--prism-border)',
  track: 'var(--prism-track)',
  text: 'var(--prism-text)',
  muted: 'var(--prism-muted)',
  accent: 'var(--prism-accent)',
  dim: 'var(--prism-dim)',
  link: 'var(--prism-link)',
  success: 'var(--prism-success)',
  info: 'var(--prism-info)',
  warning: 'var(--prism-warning)',
  caution: 'var(--prism-caution)',
  danger: 'var(--prism-danger)',
};

const RADIUS = 'var(--prism-radius)';
const RADIUS_MD = 'calc(var(--prism-radius) - 4px)';
const RADIUS_SM = 'calc(var(--prism-radius) - 6px)';

// Lucide icons, drawn inline so the tab makes no requests of its own.
// PRISM_ICON matches icon.svg, which the host shows in the tab bar.
const PRISM_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4 3.5 19h17L12 4Z"/><path d="M2 11.5h4.5"/><path d="M16 10.5l5.5-2"/><path d="M17.5 13.5H22"/><path d="M18.5 16.5l3.5 1.5"/></svg>';
const REFRESH_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/></svg>';
const CHEVRON_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';

// The host's agent logos (src/shared/ui/*Logo.tsx), so each agent reads the
// same here as in the chat and the sidebar.
const LOGOS: Record<AgentId, string> = {
  claude: '<svg viewBox="0 0 512 509.64" aria-hidden="true"><path fill="#D77655" d="M115.612 0h280.775C459.974 0 512 52.026 512 115.612v278.415c0 63.587-52.026 115.612-115.613 115.612H115.612C52.026 509.639 0 457.614 0 394.027V115.612C0 52.026 52.026 0 115.612 0z"/><path fill="#FAF9F5" d="M142.27 316.619l73.655-41.326 1.238-3.589-1.238-1.996-3.589-.001-12.31-.759-42.084-1.138-36.498-1.516-35.361-1.896-8.897-1.895-8.34-10.995.859-5.484 7.482-5.03 10.717.935 23.683 1.617 35.537 2.452 25.782 1.517 38.193 3.968h6.064l.86-2.451-2.073-1.517-1.618-1.517-36.776-24.922-39.81-26.338-20.852-15.166-11.273-7.683-5.687-7.204-2.451-15.721 10.237-11.273 13.75.935 3.513.936 13.928 10.716 29.749 23.027 38.848 28.612 5.687 4.727 2.275-1.617.278-1.138-2.553-4.271-21.13-38.193-22.546-38.848-10.035-16.101-2.654-9.655c-.935-3.968-1.617-7.304-1.617-11.374l11.652-15.823 6.445-2.073 15.545 2.073 6.547 5.687 9.655 22.092 15.646 34.78 24.265 47.291 7.103 14.028 3.791 12.992 1.416 3.968 2.449-.001v-2.275l1.997-26.641 3.69-32.707 3.589-42.084 1.239-11.854 5.863-14.206 11.652-7.683 9.099 4.348 7.482 10.716-1.036 6.926-4.449 28.915-8.72 45.294-5.687 30.331h3.313l3.792-3.791 15.342-20.372 25.782-32.227 11.374-12.789 13.27-14.129 8.517-6.724 16.1-.001 11.854 17.617-5.307 18.199-16.581 21.029-13.75 17.819-19.716 26.54-12.309 21.231 1.138 1.694 2.932-.278 44.536-9.479 24.062-4.347 28.714-4.928 12.992 6.066 1.416 6.167-5.106 12.613-30.71 7.583-36.018 7.204-53.636 12.689-.657.48.758.935 24.164 2.275 10.337.556h25.301l47.114 3.514 12.309 8.139 7.381 9.959-1.238 7.583-18.957 9.655-25.579-6.066-59.702-14.205-20.474-5.106-2.83-.001v1.694l17.061 16.682 31.266 28.233 39.152 36.397 1.997 8.999-5.03 7.102-5.307-.758-34.401-25.883-13.27-11.651-30.053-25.302-1.996-.001v2.654l6.926 10.136 36.574 54.975 1.895 16.859-2.653 5.485-9.479 3.311-10.414-1.895-21.408-30.054-22.092-33.844-17.819-30.331-2.173 1.238-10.515 113.261-4.929 5.788-11.374 4.348-9.478-7.204-5.03-11.652 5.03-23.027 6.066-30.052 4.928-23.886 4.449-29.674 2.654-9.858-.177-.657-2.173.278-22.37 30.71-34.021 45.977-26.919 28.815-6.445 2.553-11.173-5.789 1.037-10.337 6.243-9.2 37.257-47.392 22.47-29.371 14.508-16.961-.101-2.451h-.859l-98.954 64.251-17.618 2.275-7.583-7.103.936-11.652 3.589-3.791 29.749-20.474-.101.102.024.101z"/></svg>',
  codex: '<svg viewBox="100 100 520 520" aria-hidden="true"><path fill="currentColor" d="M304.246 294.611V249.028C304.246 245.189 305.687 242.309 309.044 240.392L400.692 187.612C413.167 180.415 428.042 177.058 443.394 177.058C500.971 177.058 537.44 221.682 537.44 269.182C537.44 272.54 537.44 276.379 536.959 280.218L441.954 224.558C436.197 221.201 430.437 221.201 424.68 224.558L304.246 294.611ZM518.245 472.145V363.224C518.245 356.505 515.364 351.707 509.608 348.349L389.174 278.296L428.519 255.743C431.877 253.826 434.757 253.826 438.115 255.743L529.762 308.523C556.154 323.879 573.905 356.505 573.905 388.171C573.905 424.636 552.315 458.225 518.245 472.141V472.145ZM275.937 376.182L236.592 353.152C233.235 351.235 231.794 348.354 231.794 344.515V238.956C231.794 187.617 271.139 148.749 324.4 148.749C344.555 148.749 363.264 155.468 379.102 167.463L284.578 222.164C278.822 225.521 275.942 230.319 275.942 237.039V376.186L275.937 376.182ZM360.626 425.122L304.246 393.455V326.283L360.626 294.616L417.002 326.283V393.455L360.626 425.122ZM396.852 570.989C376.698 570.989 357.989 564.27 342.151 552.276L436.674 497.574C442.431 494.217 445.311 489.419 445.311 482.699V343.552L485.138 366.582C488.495 368.499 489.936 371.379 489.936 375.219V480.778C489.936 532.117 450.109 570.985 396.852 570.985V570.989ZM283.134 463.99L191.486 411.211C165.094 395.854 147.343 363.229 147.343 331.562C147.343 294.616 169.415 261.509 203.48 247.593V356.991C203.48 363.71 206.361 368.508 212.117 371.866L332.074 441.437L292.729 463.99C289.372 465.907 286.491 465.907 283.134 463.99ZM277.859 542.68C223.639 542.68 183.813 501.895 183.813 451.514C183.813 447.675 184.294 443.836 184.771 439.997L279.295 494.698C285.051 498.056 290.812 498.056 296.568 494.698L417.002 425.127V470.71C417.002 474.549 415.562 477.429 412.204 479.346L320.557 532.126C308.081 539.323 293.206 542.68 277.854 542.68H277.859ZM396.852 599.776C454.911 599.776 503.37 558.513 514.41 503.812C568.149 489.896 602.696 439.515 602.696 388.176C602.696 354.587 588.303 321.962 562.392 298.45C564.791 288.373 566.231 278.296 566.231 268.224C566.231 199.611 510.571 148.267 446.274 148.267C433.322 148.267 420.846 150.184 408.37 154.505C386.775 133.392 357.026 119.958 324.4 119.958C266.342 119.958 217.883 161.22 206.843 215.921C153.104 229.837 118.557 280.218 118.557 331.557C118.557 365.146 132.95 397.771 158.861 421.283C156.462 431.36 155.022 441.437 155.022 451.51C155.022 520.123 210.682 571.466 274.978 571.466C287.931 571.466 300.407 569.549 312.883 565.228C334.473 586.341 364.222 599.776 396.852 599.776Z"/></svg>',
  antigravity: '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="2.5" y="2.5" width="19" height="19" rx="4" fill="var(--prism-text)"/><path d="M6.9 13.6 12 8.2l5.1 5.4M9 17.4h6" stroke="var(--prism-bg)" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};

// Host fallbacks per mode; the plugin root carries data-theme from ctx.theme.
// Status hues (success/info/warning/caution) have no host variable, so they
// are tuned here to keep at least 4.5:1 against --card and --background.
// Motion follows the host's tokens (--motion-*, src/index.css): a
// decelerating ease, three durations, transform and opacity only.
const THEME_CSS = `
  .prism-root {
    --prism-bg: hsl(var(--background, 48 33.3% 97.1%));
    --prism-surface: hsl(var(--card, 0 0% 100%));
    --prism-sunken: hsl(var(--muted, 36.9 39.4% 93.5%));
    --prism-border: hsl(var(--border, 30 21.9% 87.5%));
    --prism-track: hsl(var(--muted-foreground, 45 4% 38.8%) / 0.2);
    --prism-text: hsl(var(--foreground, 60 2.6% 7.6%));
    --prism-muted: hsl(var(--muted-foreground, 45 4% 38.8%));
    --prism-accent: hsl(var(--primary, 15 58.5% 41.6%));
    --prism-dim: hsl(var(--primary, 15 58.5% 41.6%) / 0.08);
    --prism-ring: hsl(var(--ring, 15.1 55.6% 52.4%));
    --prism-link: hsl(var(--link, 218.4 61.3% 43.5%));
    --prism-danger: hsl(var(--destructive, 4.1 59.1% 44.1%));
    --prism-success: hsl(152 60% 28%);
    --prism-info: hsl(192 80% 29%);
    --prism-warning: hsl(36 90% 32%);
    --prism-caution: hsl(22 80% 38%);
    --prism-input: hsl(var(--input, 33.3 20.9% 83.1%));
    --prism-hover: hsl(var(--accent, 38.8 34.7% 90.4%));
    --prism-shadow: hsl(var(--shadow-color, 30 6% 15%) / 0.08);
    --prism-radius: var(--radius, 0.75rem);
    --prism-ease: var(--motion-ease, cubic-bezier(0.32, 0.72, 0, 1));
    --prism-fast: var(--motion-fast, 160ms);
    --prism-base: var(--motion-base, 240ms);
    --prism-slow: var(--motion-slow, 340ms);
    color-scheme: light;
  }
  .prism-root[data-theme="dark"] {
    --prism-bg: hsl(var(--background, 40 6.7% 8.8%));
    --prism-surface: hsl(var(--card, 45 6.9% 11.4%));
    --prism-sunken: hsl(var(--muted, 36 7.2% 13.5%));
    --prism-border: hsl(var(--border, 34.3 7.9% 17.5%));
    --prism-track: hsl(var(--muted-foreground, 42 5% 60.8%) / 0.22);
    --prism-text: hsl(var(--foreground, 48 33.3% 97.1%));
    --prism-muted: hsl(var(--muted-foreground, 42 5% 60.8%));
    --prism-accent: hsl(var(--primary, 15.2 64.9% 63.1%));
    --prism-dim: hsl(var(--primary, 15.2 64.9% 63.1%) / 0.12);
    --prism-ring: hsl(var(--ring, 15.2 64.9% 63.1%));
    --prism-link: hsl(var(--link, 217.1 88.7% 75.7%));
    --prism-danger: hsl(var(--destructive, 9.9 72.5% 67.3%));
    --prism-success: hsl(150 45% 58%);
    --prism-info: hsl(190 55% 60%);
    --prism-warning: hsl(40 75% 60%);
    --prism-caution: hsl(24 80% 66%);
    --prism-input: hsl(var(--input, 33.3 8.4% 21%));
    --prism-hover: hsl(var(--accent, 34.3 8.2% 16.7%));
    --prism-shadow: hsl(var(--shadow-color, 0 0% 0%) / 0.3);
    color-scheme: dark;
  }
  .prism-top { position: sticky; top: 0; z-index: 1; background: var(--prism-bg); }
  .prism-header {
    display: flex; align-items: center; justify-content: space-between; gap: 12px;
    padding: 12px 16px; border-bottom: 1px solid color-mix(in srgb, var(--prism-border) 60%, transparent);
  }
  .prism-heading { flex: 1; min-width: 0; }
  .prism-title-row { display: flex; align-items: center; gap: 8px; }
  .prism-title-row svg { flex: none; width: 16px; height: 16px; color: var(--prism-accent); }
  .prism-header h2 { margin: 0; font-size: 14px; font-weight: 600; line-height: 20px; }
  .prism-header p { margin: 2px 0 0; color: var(--prism-muted); font-size: 12px; overflow-wrap: anywhere; }
  .prism-header p code { font-family: ${MONO}; font-size: 11.5px; }
  .prism-actions { flex: none; display: flex; align-items: center; gap: 6px; }
  .prism-icon-btn {
    appearance: none; display: inline-flex; align-items: center; justify-content: center;
    width: 28px; height: 28px; padding: 0; border: 1px solid transparent; background: transparent;
    color: var(--prism-text); border-radius: ${RADIUS_MD}; cursor: pointer;
    transition: background-color var(--prism-fast) var(--prism-ease), scale var(--prism-fast) var(--prism-ease);
  }
  .prism-icon-btn svg { width: 14px; height: 14px; }
  .prism-icon-btn:focus-visible { outline: none; box-shadow: 0 0 0 1px var(--prism-ring); }
  .prism-icon-btn:disabled { opacity: 0.5; cursor: default; }
  .prism-refreshing svg { animation: prism-spin 0.8s linear infinite; }

  /* Agent switcher and session picker: the host's PillBar and select. */
  .prism-toolbar {
    display: flex; flex-wrap: wrap; align-items: center; gap: 8px 10px; padding: 8px 16px;
    border-bottom: 1px solid color-mix(in srgb, var(--prism-border) 60%, transparent);
  }
  .prism-agents {
    display: inline-flex; align-items: center; gap: 2px; padding: 3px;
    border-radius: ${RADIUS}; background: color-mix(in srgb, var(--prism-sunken) 60%, transparent);
  }
  .prism-agent {
    appearance: none; display: inline-flex; align-items: center; justify-content: center; gap: 6px;
    height: 26px; padding: 0 10px; border: 0; border-radius: ${RADIUS_MD}; background: transparent;
    color: var(--prism-muted); font: inherit; font-size: 12.5px; font-weight: 500; cursor: pointer;
    white-space: nowrap; touch-action: manipulation;
    transition: background-color var(--prism-fast) var(--prism-ease), color var(--prism-fast) var(--prism-ease), scale var(--prism-fast) var(--prism-ease);
  }
  .prism-agent svg { flex: none; width: 14px; height: 14px; }
  .prism-agent[aria-selected="true"] {
    background: var(--prism-bg); color: var(--prism-text);
    box-shadow: 0 1px 2px var(--prism-shadow), 0 0 0 1px color-mix(in srgb, var(--prism-border) 50%, transparent);
  }
  .prism-agent:focus-visible { outline: none; box-shadow: 0 0 0 2px color-mix(in srgb, var(--prism-accent) 60%, transparent); }
  .prism-agent-off { opacity: 0.75; }
  .prism-picker { position: relative; flex: 1 1 220px; min-width: 0; max-width: 460px; display: flex; }
  .prism-picker select {
    appearance: none; -webkit-appearance: none; width: 100%; min-width: 0; height: 32px;
    padding: 0 30px 0 10px; border: 1px solid var(--prism-input); border-radius: ${RADIUS_MD};
    background: var(--prism-bg); color: var(--prism-text); font: inherit; font-size: 12.5px;
    text-overflow: ellipsis; cursor: pointer; transition: border-color var(--prism-fast) var(--prism-ease);
  }
  .prism-picker select:disabled { color: var(--prism-muted); cursor: default; }
  .prism-picker select:focus-visible { outline: none; border-color: var(--prism-ring); }
  .prism-picker svg {
    position: absolute; right: 9px; top: 50%; width: 14px; height: 14px; margin-top: -7px;
    color: var(--prism-muted); pointer-events: none;
  }
  .prism-sr {
    position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden;
    clip: rect(0 0 0 0); white-space: nowrap; border: 0;
  }

  .prism-strip {
    display: flex; flex-wrap: wrap; align-items: center; gap: 4px 16px; padding: 8px 16px;
    font-size: 12px; color: var(--prism-muted);
    border-bottom: 1px solid color-mix(in srgb, var(--prism-border) 60%, transparent);
    background: color-mix(in srgb, var(--prism-sunken) 20%, var(--prism-bg));
  }
  .prism-stat b { color: var(--prism-text); font-weight: 600; margin-left: 4px; }
  .prism-strip-end { margin-left: auto; }
  .prism-banner {
    padding: 8px 16px; font-size: 12px; color: var(--prism-danger);
    border-bottom: 1px solid color-mix(in srgb, var(--prism-danger) 20%, transparent);
    background: color-mix(in srgb, var(--prism-danger) 10%, var(--prism-bg));
  }
  .prism-content { padding: 12px 16px 32px; }
  .prism-row { display: flex; align-items: center; gap: 12px; margin-bottom: 9px; }
  .prism-dim-label { width: 160px; flex-shrink: 0; font-size: 12px; color: var(--prism-muted); }
  .prism-num { width: 42px; flex-shrink: 0; text-align: right; font-family: ${MONO}; font-size: 11.5px; color: var(--prism-muted); }
  .prism-proj-name { flex: 1; min-width: 0; font-size: 12.5px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .prism-proj-sess { width: 70px; flex-shrink: 0; text-align: right; font-size: 12px; color: var(--prism-muted); white-space: nowrap; }
  .prism-proj-bar { width: 120px; flex-shrink: 0; display: flex; }
  .prism-issue { display: flex; gap: 10px; align-items: baseline; padding: 7px 0; font-size: 12.5px; line-height: 1.5; }
  .prism-overall { display: flex; align-items: center; gap: 20px; }
  .prism-overall-grade { font-family: ${SERIF}; font-size: 2.6rem; font-weight: 400; letter-spacing: -0.02em; line-height: 1; min-width: 68px; text-align: center; }
  .prism-note { margin: 4px 2px 0; font-size: 11.5px; line-height: 1.55; color: var(--prism-muted); }
  .prism-empty { display: flex; flex-direction: column; align-items: center; text-align: center; gap: 10px; padding: 44px 16px; }
  .prism-empty-logo { width: 28px; height: 28px; color: var(--prism-text); }
  .prism-empty-logo svg { width: 100%; height: 100%; }
  .prism-empty h3 { margin: 0; font-size: 14px; font-weight: 600; }
  .prism-empty p { margin: 0; max-width: 460px; font-size: 12.5px; line-height: 1.6; color: var(--prism-muted); }
  @media (hover: hover) {
    .prism-icon-btn:not(:disabled):hover { background: var(--prism-hover); }
    .prism-agent[aria-selected="false"]:hover { background: color-mix(in srgb, var(--prism-bg) 50%, transparent); color: var(--prism-text); }
    .prism-picker select:not(:disabled):hover { border-color: color-mix(in srgb, var(--prism-muted) 45%, var(--prism-input)); }
    .prism-link:hover { text-decoration: underline; }
  }
  /* Press feedback, as the host's motion-press: off under reduced motion. */
  @media (prefers-reduced-motion: no-preference) {
    .prism-agent:active, .prism-icon-btn:active:not(:disabled) { scale: 0.97; }
  }
  /* Breakpoints are container queries: the tab is often narrower than the
     screen (sidebar open, iPad split view), as in the Usage tab. */
  @container (max-width: 560px) {
    .prism-header { padding: 12px 12px 12px 16px; }
    .prism-toolbar { padding: 8px 12px 8px 16px; }
    .prism-agents { flex: 1 1 100%; }
    .prism-agent { flex: 1; }
    .prism-picker { flex-basis: 100%; max-width: none; }
    .prism-content { padding: 12px 12px 24px; }
    .prism-row { gap: 10px; }
    .prism-dim-label { width: 124px; }
    .prism-num { width: 28px; }
    .prism-proj-sess { width: auto; }
    .prism-proj-bar { width: 72px; }
    .prism-issue { flex-wrap: wrap; row-gap: 2px; }
    .prism-issue-desc { flex-basis: 100%; }
    .prism-overall { gap: 14px; }
    .prism-overall-grade { font-size: 2.2rem; min-width: 52px; }
  }
  @container (max-width: 360px) {
    .prism-proj-bar { display: none; }
    .prism-agent { padding: 0 6px; gap: 5px; }
  }
  @keyframes prism-spin { to { transform: rotate(360deg); } }
  @keyframes prism-grow { from { transform: scaleX(0); } }
  @keyframes prism-rise { from { opacity: 0; transform: translateY(6px); } }
  @keyframes prism-pulse { 0%, 100% { opacity: .3; } 50% { opacity: .6; } }
  .prism-bar { transform-origin: left center; animation: prism-grow var(--prism-slow) var(--prism-ease) backwards; }
  .prism-up { animation: prism-rise var(--prism-base) var(--prism-ease) backwards; }
  .prism-skel { animation: prism-pulse 1.6s ease infinite; }
  .prism-link { color: var(--prism-link); text-decoration: none; }
  .prism-link:focus-visible { outline: 2px solid var(--prism-ring); outline-offset: 2px; border-radius: ${RADIUS_SM}; }
  @media (prefers-reduced-motion: reduce) {
    .prism-root *, .prism-root *::before, .prism-root *::after { animation: none !important; transition: none !important; }
  }
`;

function themeColors(): ThemeColors {
  return COLORS;
}

function gradeColor(grade: string, c: ThemeColors): string {
  switch (grade.charAt(0)) {
    case 'A': return c.success;
    case 'B': return c.info;
    case 'C': return c.warning;
    case 'D': return c.caution;
    case 'F': return c.danger;
    default: return c.muted; // N/A
  }
}

function severityColor(severity: string, c: ThemeColors): string {
  switch (severity.toLowerCase()) {
    case 'high': return c.danger;
    case 'medium': return c.warning;
    default: return c.muted;
  }
}

// ── Utility helpers ────────────────────────────────────────────────────

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function ensureAssets(): void {
  if (document.getElementById(STYLE_ID)) return;
  // An earlier version's stylesheet, left behind by an in-place update.
  document.getElementById('prism-styles')?.remove();
  const s = document.createElement('style');
  s.id = STYLE_ID;
  s.textContent = THEME_CSS;
  document.head.appendChild(s);
}

// Home directories shorten to ~, as in the Agents tab.
function shortPath(path: string): string {
  return path.replace(/^(\/home\/[^/]+|\/Users\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)/, '~');
}

/** "3m ago", "5h ago", "2d ago", or a date. */
function ago(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 86400 * 30) return `${Math.floor(s / 86400)}d ago`;
  return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function readStoredAgent(): AgentId {
  try {
    const v = localStorage.getItem(AGENT_KEY);
    if (v === 'claude' || v === 'codex' || v === 'antigravity') return v;
  } catch {
    // Storage unavailable (private window, blocked site data).
  }
  return 'claude';
}

function storeAgent(agent: AgentId): void {
  try {
    localStorage.setItem(AGENT_KEY, agent);
  } catch {
    // Not remembered; the tab still works.
  }
}

function skeletonRows(c: ThemeColors, widths: number[]): string {
  return widths
    .map(
      (w, i) => `
    <div class="prism-skel" style="
      height:10px;width:${w}%;background:${c.muted};border-radius:${RADIUS_SM};
      margin-bottom:8px;animation-delay:${i * 0.1}s
    "></div>`,
    )
    .join('');
}

function gradeChip(grade: string, c: ThemeColors): string {
  const color = gradeColor(grade, c);
  return `
    <span style="
      display:inline-flex;align-items:center;justify-content:center;min-width:32px;box-sizing:border-box;
      padding:0 6px;line-height:18px;border-radius:${RADIUS_MD};
      border:1px solid color-mix(in srgb, ${color} 30%, transparent);
      background:color-mix(in srgb, ${color} 8%, transparent);
      color:${color};font-size:11px;font-weight:600;white-space:nowrap;
    ">${esc(grade)}</span>`;
}

function scoreBar(score: number, grade: string, c: ThemeColors, delay: number): string {
  const width = Math.max(0, Math.min(100, Math.round(score)));
  return `
    <div style="flex:1;height:4px;background:${c.track};border-radius:${RADIUS};overflow:hidden">
      <div class="prism-bar" style="
        height:100%;width:${width}%;background:${gradeColor(grade, c)};
        animation-delay:${delay}s;border-radius:${RADIUS};
      "></div>
    </div>`;
}

// ── Mount / Unmount ────────────────────────────────────────────────────

export function mount(container: HTMLElement, api: PluginAPI): void {
  ensureAssets();
  let health: Health | null = null;
  let agent: AgentId = readStoredAgent();
  /** Selected session per agent; '' scores every session of the project. */
  const selected: Record<AgentId, string> = { claude: '', codex: '', antigravity: '' };
  let selectedFor: string | null = null; // the project the selections belong to
  const reports = new Map<string, ReportReply>();
  const sessions = new Map<string, SessionsReply>();
  let loadToken = 0;

  const root = document.createElement('div');
  root.className = 'prism-root';
  Object.assign(root.style, {
    height: '100%',
    overflowY: 'auto',
    boxSizing: 'border-box',
    fontFamily: SANS,
    containerType: 'inline-size',
  });
  container.appendChild(root);

  const projectOf = (ctx: PluginContext): string | null => ctx.project?.path ?? null;
  const sessionsKey = (ctx: PluginContext): string => `${agent}|${projectOf(ctx) ?? ''}`;
  const reportKey = (ctx: PluginContext): string => `${agent}|${projectOf(ctx) ?? ''}|${selected[agent]}`;

  function paint(ctx: PluginContext): void {
    const c = themeColors();
    root.dataset.theme = ctx.theme === 'dark' ? 'dark' : 'light';
    root.style.background = c.bg;
    root.style.color = c.text;
  }

  function subtitle(ctx: PluginContext): string {
    if (!ctx.project) return 'Session health across all projects · select one for the full report';
    const path = ctx.project.path;
    return `Session health for <code title="${esc(path)}">${esc(shortPath(path))}</code>`;
  }

  function agentTabs(): string {
    return `
      <div class="prism-agents" role="tablist" aria-label="Agent">
        ${AGENTS.map((a) => {
          const on = a.id === agent;
          const off = a.id === 'antigravity';
          return `<button type="button" role="tab" class="prism-agent${off ? ' prism-agent-off' : ''}" data-agent="${a.id}"
            aria-selected="${on}" tabindex="${on ? 0 : -1}"${off ? ' title="Not supported yet"' : ''}>${LOGOS[a.id]}<span>${a.name}</span></button>`;
        }).join('')}
      </div>`;
  }

  function sessionPicker(ctx: PluginContext): string {
    if (!ctx.project || agent === 'antigravity') return '';
    const reply = sessions.get(sessionsKey(ctx));
    const list = reply?.sessions ?? [];
    const current = ctx.session?.id;
    let options: string;
    if (!reply) {
      options = '<option value="">Loading sessions…</option>';
    } else if (list.length === 0) {
      options = '<option value="">No sessions</option>';
    } else {
      options = [
        `<option value=""${selected[agent] === '' ? ' selected' : ''}>All sessions (${list.length}${list.length >= 200 ? '+' : ''})</option>`,
        ...list.map((s) => {
          const meta = [s.modelLabel, ago(s.updatedAt), s.id === current ? 'open in chat' : ''].filter(Boolean).join(' · ');
          return `<option value="${esc(s.id)}"${s.id === selected[agent] ? ' selected' : ''}>${esc(s.title)}${meta ? ` — ${esc(meta)}` : ''}</option>`;
        }),
      ].join('');
    }
    return `
      <div class="prism-picker">
        <label class="prism-sr" for="prism-session">Session</label>
        <select id="prism-session"${!reply || list.length === 0 ? ' disabled' : ''}>${options}</select>
        ${CHEVRON_ICON}
      </div>`;
  }

  // Header bar laid out like the host's Browser tab and the Agents plugin: icon,
  // title and subtitle on the left, an icon-only refresh on the right; then the
  // agent switcher and session picker, and an optional strip of counts. It
  // stays put while the content scrolls.
  function top(
    ctx: PluginContext,
    opts: { refresh?: 'idle' | 'busy'; stats?: [string, string, string?][]; end?: string; banner?: string; toolbar?: boolean },
  ): string {
    const refresh = opts.refresh
      ? `<button type="button" id="prism-refresh" class="prism-icon-btn${opts.refresh === 'busy' ? ' prism-refreshing' : ''}"
           title="Refresh" aria-label="Refresh"${opts.refresh === 'busy' ? ' disabled' : ''}>${REFRESH_ICON}</button>`
      : '';
    const toolbar = opts.toolbar === false ? '' : `<div class="prism-toolbar">${agentTabs()}${sessionPicker(ctx)}</div>`;
    const strip = opts.stats
      ? `<div class="prism-strip">
          ${opts.stats
            .map(([label, value, color]) => `<span class="prism-stat">${label}<b${color ? ` style="color:${color}"` : ''}>${value}</b></span>`)
            .join('')}
          ${opts.end ? `<span class="prism-strip-end">${opts.end}</span>` : ''}
        </div>`
      : '';
    const banner = opts.banner ? `<div class="prism-banner" role="alert">${opts.banner}</div>` : '';
    return `
      <div class="prism-top">
        <header class="prism-header">
          <div class="prism-heading">
            <div class="prism-title-row">${PRISM_ICON}<h2>Prism</h2></div>
            <p>${subtitle(ctx)}</p>
          </div>
          <div class="prism-actions">${refresh}</div>
        </header>
        ${toolbar}${strip}${banner}
      </div>`;
  }

  function versionLabel(): string {
    return health?.version ? `prism v${esc(health.version)}` : '';
  }

  function bind(): void {
    root.querySelector('#prism-refresh')?.addEventListener('click', () => {
      reports.delete(reportKey(api.context));
      sessions.delete(sessionsKey(api.context));
      load(api.context);
    });

    const tabs = Array.from(root.querySelectorAll<HTMLButtonElement>('.prism-agent'));
    for (const tab of tabs) {
      tab.addEventListener('click', () => selectAgent(tab.dataset.agent as AgentId));
      // Arrow keys move between agents, as in a tab list.
      tab.addEventListener('keydown', (event) => {
        const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
        if (!step) return;
        event.preventDefault();
        const next = tabs[(tabs.indexOf(tab) + step + tabs.length) % tabs.length];
        selectAgent(next.dataset.agent as AgentId, true);
      });
    }

    root.querySelector<HTMLSelectElement>('#prism-session')?.addEventListener('change', (event) => {
      selected[agent] = (event.target as HTMLSelectElement).value;
      load(api.context, '#prism-session');
    });
  }

  function selectAgent(next: AgentId, focus = false): void {
    if (next === agent) return;
    agent = next;
    storeAgent(agent);
    load(api.context, focus ? `.prism-agent[data-agent="${agent}"]` : undefined);
  }

  function sectionLabel(c: ThemeColors, text: string): string {
    return `<div style="font-size:11px;font-weight:500;color:${c.muted};letter-spacing:0.04em;text-transform:uppercase;margin-bottom:12px">${text}</div>`;
  }

  function card(c: ThemeColors, body: string, extra = ''): string {
    return `<div class="prism-up" style="background:${c.surface};border:1px solid ${c.border};border-radius:${RADIUS};padding:14px 16px;margin-bottom:12px;${extra}">${body}</div>`;
  }

  /** Restores focus to the control that triggered a re-render. */
  function render(html: string, focus?: string): void {
    root.innerHTML = html;
    bind();
    if (focus) root.querySelector<HTMLElement>(focus)?.focus();
  }

  function renderNotInstalled(ctx: PluginContext): void {
    const c = themeColors();
    paint(ctx);
    const problem = health?.problem;
    render(`
      ${top(ctx, { toolbar: false })}
      <div class="prism-content">
        <div class="prism-up prism-empty">
          <h3>${problem ? "PRISM can't start" : 'PRISM is not installed'}</h3>
          <p>${problem ? esc(problem) : `Install the <code style="font-family:${MONO};font-size:11.5px">prism</code> command, then reopen this tab.`}</p>
          <div style="
            background:${c.sunken};border:1px solid ${c.border};border-radius:${RADIUS_MD};
            padding:10px 16px;font-family:${MONO};font-size:12px;color:${c.text};
          ">${problem ? "pip install 'typer&lt;0.29'" : 'pip install prism-cc'}</div>
          <a class="prism-link" href="https://github.com/jakeefr/prism" target="_blank" rel="noreferrer" style="font-size:12px">github.com/jakeefr/prism →</a>
        </div>
      </div>`);
  }

  function renderError(ctx: PluginContext, message: string, focus?: string): void {
    paint(ctx);
    render(top(ctx, { refresh: 'idle', banner: esc(message) }), focus);
  }

  function renderLoading(ctx: PluginContext, focus?: string): void {
    const c = themeColors();
    paint(ctx);
    render(`
      ${top(ctx, { refresh: 'busy', stats: [], end: 'Analyzing sessions…' })}
      <div class="prism-content" aria-busy="true">
        ${card(c, skeletonRows(c, [30, 70, 55, 62, 48, 40]))}
        ${card(c, skeletonRows(c, [80, 65, 50]))}
      </div>`, focus);
  }

  function renderUnsupported(ctx: PluginContext, reason: string | undefined, focus?: string): void {
    paint(ctx);
    const info = agentInfo(agent);
    render(`
      ${top(ctx, {})}
      <div class="prism-content">
        <div class="prism-up prism-empty" role="status">
          <div class="prism-empty-logo">${LOGOS[agent]}</div>
          <h3>${info.name} isn't supported yet</h3>
          <p>${esc(reason ?? `PRISM can't read ${info.name} sessions yet.`)}</p>
          <p>Claude Code and Codex sessions can be scored now: pick one above.</p>
        </div>
      </div>`, focus);
  }

  /** How a Codex score is made, shown under its report so it reads as an adaptation. */
  function agentNote(): string {
    if (agent !== 'codex') return '';
    return `<p class="prism-note">Scored from Codex rollouts with PRISM's Claude Code checks: shell commands are read as Bash, apply_patch as Edit and Write, and AGENTS.md is the instruction file checked. Token use is estimated from text length (≈4 characters per token), since Codex's reasoning is stored encrypted. Resumed-session context checks are not applied.</p>`;
  }

  function selectedSession(ctx: PluginContext): SessionSummary | undefined {
    const id = selected[agent];
    if (!id) return undefined;
    return sessions.get(sessionsKey(ctx))?.sessions.find((s) => s.id === id);
  }

  function renderReport(ctx: PluginContext, report: Report, focus?: string): void {
    const c = themeColors();
    paint(ctx);
    const overallColor = gradeColor(report.overall_grade, c);
    const highCount = report.top_issues.filter((i) => i.severity.toLowerCase() === 'high').length;
    const one = selectedSession(ctx);
    const stats: [string, string, string?][] = [
      ['Sessions', String(Number(report.session_count))],
      ['Score', Number(report.overall_score).toFixed(1)],
      ['Issues', String(report.top_issues.length)],
      ['High', String(highCount), highCount > 0 ? c.danger : undefined],
    ];
    if (one?.modelLabel) stats.push(['Model', esc(one.modelLabel)]);

    render(`
      ${top(ctx, { refresh: 'idle', stats, end: versionLabel() })}
      <div class="prism-content">
        ${card(c, `
          <div class="prism-overall">
            <div class="prism-overall-grade" style="color:${overallColor}">${esc(report.overall_grade)}</div>
            <div style="flex:1;min-width:0">
              <div style="display:flex;justify-content:space-between;gap:12px;font-size:11px;color:${c.muted};margin-bottom:8px">
                <span style="font-weight:500;letter-spacing:0.04em;text-transform:uppercase">${one ? 'session health' : 'overall health'}</span>
                <span style="font-family:${MONO}">${Number(report.overall_score).toFixed(1)} / 100</span>
              </div>
              ${scoreBar(report.overall_score, report.overall_grade, c, 0.1)}
            </div>
          </div>`)}

        ${card(c, `
          ${sectionLabel(c, 'dimensions')}
          ${dimensions(agent).map(([key, label], i) => {
            const dim = report.dimensions[key];
            if (!dim) return '';
            return `
            <div class="prism-up prism-row" style="animation-delay:${0.06 + i * 0.03}s">
              <div class="prism-dim-label">${label}</div>
              ${scoreBar(dim.score, dim.grade, c, 0.08 + i * 0.03)}
              <div class="prism-num">${dim.grade === 'N/A' ? '–' : Number(dim.score).toFixed(0)}</div>
              ${gradeChip(dim.grade, c)}
            </div>`;
          }).join('')}`, 'animation-delay:0.04s')}

        ${card(c, `
          ${sectionLabel(c, 'top issues')}
          ${
            report.top_issues.length === 0
              ? `<div style="font-size:12px;color:${c.muted}">none found</div>`
              : report.top_issues
                  .map(
                    (issue, i) => `
              <div class="prism-up prism-issue" style="
                border-top:${i === 0 ? '0' : `1px solid ${c.border}`};animation-delay:${0.1 + i * 0.03}s;
              ">
                <span style="
                  flex-shrink:0;font-size:11px;font-weight:600;letter-spacing:0.04em;
                  text-transform:uppercase;color:${severityColor(issue.severity, c)};
                ">${esc(issue.severity)}</span>
                <span style="flex-shrink:0;font-family:${MONO};font-size:11.5px;color:${c.muted}">${esc(issue.category)}</span>
                <span class="prism-issue-desc">${esc(issue.description)}</span>
              </div>`,
                  )
                  .join('')
          }`, 'animation-delay:0.08s')}
        ${agentNote()}
      </div>
    `, focus);
  }

  function renderOverview(ctx: PluginContext, list: Report[], focus?: string): void {
    const c = themeColors();
    paint(ctx);
    const sorted = [...list].sort((a, b) => a.overall_score - b.overall_score);
    const count = list.reduce((n, r) => n + Number(r.session_count), 0);
    const attention = list.filter((r) => /^[DF]/.test(r.overall_grade)).length;

    render(`
      ${top(ctx, {
        refresh: 'idle',
        stats: [
          ['Projects', String(list.length)],
          ['Sessions', String(count)],
          ['Need attention', String(attention), attention > 0 ? c.warning : undefined],
        ],
        end: versionLabel(),
      })}
      <div class="prism-content">
        ${card(c, `
          ${sectionLabel(c, 'worst first')}
          ${
            sorted.length === 0
              ? `<div style="font-size:12px;color:${c.muted}">no projects with ${esc(agentInfo(agent).long)} session data found</div>`
              : sorted
                  .map(
                    (r, i) => `
            <div class="prism-up prism-row" style="animation-delay:${0.06 + Math.min(i, 12) * 0.02}s">
              <div class="prism-proj-name" title="${esc(r.display_name)}">${esc(shortPath(r.display_name))}</div>
              <div class="prism-proj-sess">${Number(r.session_count)} sess</div>
              <div class="prism-proj-bar">
                ${scoreBar(r.overall_score, r.overall_grade, c, 0.08 + Math.min(i, 12) * 0.02)}
              </div>
              <div class="prism-num">${Number(r.overall_score).toFixed(0)}</div>
              ${gradeChip(r.overall_grade, c)}
            </div>`,
                  )
                  .join('')
          }`, 'animation-delay:0.04s')}
        ${sorted.length > 0 ? agentNote() : ''}
      </div>
    `, focus);
  }

  function renderNoData(ctx: PluginContext, focus?: string): void {
    paint(ctx);
    const info = agentInfo(agent);
    render(`
      ${top(ctx, { refresh: 'idle', stats: [['Sessions', '0']], end: versionLabel() })}
      <div class="prism-content">
        <div class="prism-up prism-empty">
          <h3>No session data yet</h3>
          <p>PRISM has no recorded ${esc(info.long)} sessions for this project.<br>Run a session here, then refresh.</p>
        </div>
      </div>`, focus);
  }

  function renderFromCache(ctx: PluginContext, focus?: string): boolean {
    const reply = reports.get(reportKey(ctx));
    if (!reply) return false;
    if (!reply.supported) renderUnsupported(ctx, reply.reason, focus);
    else if (projectOf(ctx)) {
      if (reply.reports[0]) renderReport(ctx, reply.reports[0], focus);
      else renderNoData(ctx, focus);
    } else {
      renderOverview(ctx, reply.reports, focus);
    }
    return true;
  }

  async function load(ctx: PluginContext, focus?: string): Promise<void> {
    const token = ++loadToken;
    const project = projectOf(ctx);
    if (selectedFor !== project) {
      // A different project: its sessions are not the previous project's.
      selected.claude = selected.codex = selected.antigravity = '';
      selectedFor = project;
    }
    if (renderFromCache(ctx, focus)) return;
    renderLoading(ctx, focus);
    try {
      if (!health) {
        health = (await api.rpc('GET', 'health')) as Health;
      }
      if (token !== loadToken) return;
      if (!health.installed) {
        renderNotInstalled(ctx);
        return;
      }
      const q = (extra: string): string =>
        `agent=${agent}${project ? `&path=${encodeURIComponent(project)}` : ''}${extra}`;

      const sKey = sessionsKey(ctx);
      const pendingSessions = project && agent !== 'antigravity' && !sessions.has(sKey)
        ? (api.rpc('GET', `sessions?${q('')}`) as Promise<SessionsReply>)
            .then((reply) => { sessions.set(sKey, reply); })
            .catch(() => { sessions.set(sKey, { agent, supported: true, sessions: [] }); })
        : Promise.resolve();

      const rKey = reportKey(ctx);
      const session = selected[agent];
      const reply = (await api.rpc('GET', `report?${q(session ? `&session=${encodeURIComponent(session)}` : '')}`)) as ReportReply;
      await pendingSessions;
      // Replies from an older host build carry no agent fields.
      reports.set(rKey, { agent, supported: reply.supported !== false, reason: reply.reason, reports: reply.reports ?? [] });
      if (token !== loadToken) return;
      renderFromCache(api.context, focus);
    } catch (err) {
      if (token === loadToken) renderError(ctx, (err as Error).message, focus);
    }
  }

  load(api.context);

  const unsubscribe = api.onContextChange((ctx) => {
    if (projectOf(ctx) !== selectedFor) {
      load(ctx);
      return;
    }
    // Same project: a theme or chat-session change. Colours follow
    // data-theme, so a load in flight only needs repainting.
    paint(ctx);
    renderFromCache(ctx);
  });

  (container as any)._prismUnsubscribe = unsubscribe;
}

export function unmount(container: HTMLElement): void {
  if (typeof (container as any)._prismUnsubscribe === 'function') {
    (container as any)._prismUnsubscribe();
    delete (container as any)._prismUnsubscribe;
  }
  container.innerHTML = '';
}
