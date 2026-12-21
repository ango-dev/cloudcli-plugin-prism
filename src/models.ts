/**
 * Display names for the models a session ran on, shown in the session picker.
 *
 * The names follow the CloudCLI host's model menus (its Claude and Codex model
 * lists), so a session reads "Opus 5.5" here just as it does in the chat. IDs
 * that are not in the tables are named by the same pattern the tables follow,
 * so a model released after this plugin still reads sensibly.
 *
 * PRISM scores sessions by token counts, not by price, and this plugin keeps
 * no price table: nothing here is a cost.
 */

/** Claude models the host lists as pinned versions, newest first. */
export const CLAUDE_MODELS: Record<string, string> = {
  'claude-fable-5-2': 'Fable 5.2',
  'claude-fable-5-1': 'Fable 5.1',
  'claude-fable-5': 'Fable 5',
  'claude-opus-5-6': 'Opus 5.6',
  'claude-opus-5-5': 'Opus 5.5',
  'claude-opus-5': 'Opus 5',
  'claude-opus-4-8': 'Opus 4.8',
  'claude-opus-4-7': 'Opus 4.7',
  'claude-opus-4-6': 'Opus 4.6',
  'claude-sonnet-5-6': 'Sonnet 5.6',
  'claude-sonnet-5-5': 'Sonnet 5.5',
  'claude-sonnet-5': 'Sonnet 5',
  'claude-sonnet-4-6': 'Sonnet 4.6',
  'claude-haiku-5-5': 'Haiku 5.5',
  'claude-haiku-4-5-20251001': 'Haiku 4.5',
  'claude-haiku-4-5': 'Haiku 4.5',
};

/** Codex models the host lists, newest first. */
export const CODEX_MODELS: Record<string, string> = {
  'gpt-6.3-astra': 'GPT-6.3 Astra',
  'gpt-6.2-sol': 'GPT-6.2 Sol',
  'gpt-6.1-terra': 'GPT-6.1 Terra',
  'gpt-6-luna': 'GPT-6 Luna',
  'gpt-6.2-astra': 'GPT-6.2 Astra',
  'gpt-6.1-sol': 'GPT-6.1 Sol',
  'gpt-6-astra': 'GPT-6 Astra',
  'gpt-6-sol': 'GPT-6 Sol',
  'gpt-5.6-sol': 'GPT-5.6 Sol',
  'gpt-5.6-terra': 'GPT-5.6 Terra',
  'gpt-5.6-luna': 'GPT-5.6 Luna',
  'gpt-5.5': 'GPT-5.5',
};

function titleCase(word: string): string {
  return word ? word.charAt(0).toUpperCase() + word.slice(1) : word;
}

/**
 * A readable name for a model id, or null when there is none.
 *
 *   claude-opus-5-5            -> Opus 5.5
 *   claude-sonnet-4-5-20250929 -> Sonnet 4.5   (not in the table: by pattern)
 *   claude-3-5-haiku-20241022  -> Haiku 3.5    (the older naming)
 *   claude-opus-5-5[1m]        -> Opus 5.5 (1M)
 *   gpt-6.3-astra              -> GPT-6.3 Astra
 *   gpt-5.1-codex-max          -> GPT-5.1 Codex Max
 */
export function modelLabel(id: unknown): string | null {
  if (typeof id !== 'string') return null;
  const raw = id.trim();
  if (!raw || raw === '<synthetic>') return null;

  // Claude Code marks the 1M-context variant with a [1m] suffix.
  const oneMillion = /\[1m\]$/i.test(raw);
  const base = raw.replace(/\[1m\]$/i, '').toLowerCase();
  const suffix = oneMillion ? ' (1M)' : '';

  const known = CLAUDE_MODELS[base] ?? CODEX_MODELS[base];
  if (known) return known + suffix;

  // claude-<family>-<major>[-<minor>][-<date>]
  let m = /^claude-(fable|opus|sonnet|haiku)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(base);
  if (m) return `${titleCase(m[1])} ${m[2]}${m[3] ? `.${m[3]}` : ''}${suffix}`;

  // claude-<major>[-<minor>]-<family>[-<date>]
  m = /^claude-(\d+)(?:-(\d{1,2}))?-(opus|sonnet|haiku)(?:-\d{8}|-latest)?$/.exec(base);
  if (m) return `${titleCase(m[3])} ${m[1]}${m[2] ? `.${m[2]}` : ''}${suffix}`;

  // gpt-<version>[-<word>...]
  m = /^gpt-(\d+(?:\.\d+)?)((?:-[a-z0-9]+)*)$/.exec(base);
  if (m) {
    const words = m[2].split('-').filter(Boolean).map(titleCase).join(' ');
    return `GPT-${m[1]}${words ? ` ${words}` : ''}${suffix}`;
  }

  // Anything else (a custom provider's model) is shown as the agent wrote it.
  return raw;
}
