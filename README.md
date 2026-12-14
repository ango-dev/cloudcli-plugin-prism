<div align="center">
  <h1>PRISM for CloudCLI</h1>
</div>

<p align="center">
  <a href="https://github.com/jakeefr/prism">PRISM</a> · <a href="https://cloudcli.ai">CloudCLI Cloud</a> · <a href="https://cloudcli.ai/docs/plugin-overview">Plugin Docs</a> · <a href="https://github.com/jakeefr/cloudcli-plugin-prism/issues">Bug Reports</a>
</p>

<div align="center">

**Session intelligence for Claude Code and Codex, inside CloudCLI. See why your sessions are burning tokens without leaving the browser.**

</div>

> **AI usage:** this fork's changes, which restyle the tab to match [ango-dev/claudecodeui](https://github.com/ango-dev/claudecodeui) and add Codex sessions and a per-agent session picker, were written with the help of Claude Code, an AI coding assistant. The plugin itself is by [jakeefr](https://github.com/jakeefr/cloudcli-plugin-prism).

---

## What it does

This plugin adds a Prism tab to [CloudCLI](https://github.com/siteboon/claudecodeui) that scores your coding-agent sessions after the fact and tells you what to fix:

1. **A health grade per project or per session**: overall score plus a breakdown across five dimensions (token efficiency, tool health, context hygiene, instruction-file adherence, session continuity)
2. **The top issues PRISM found**: retry loops, instruction-file context costs, rule violations, truncated sessions, with severity
3. **One agent at a time**: switch between Claude, Codex and Antigravity with the host's own agent names and logos, then pick "All sessions" or a single session (listed with its title, model and age)
4. **An all-projects overview when nothing is selected**: every project sorted worst first, so the sessions that need attention surface immediately

Remote sessions write the same transcripts as local ones, so everything PRISM scores locally works the same when your sessions run through CloudCLI.

### Supported agents

| Agent | Status | What is scored | Instruction file checked |
| --- | --- | --- | --- |
| **Claude Code** | Supported | `~/.claude/projects/` transcripts, read by PRISM directly | `CLAUDE.md` |
| **Codex** (`@openai/codex`) | Supported, adapted | `~/.codex/sessions/` rollouts (or `$CODEX_HOME`), rewritten into PRISM's input format | `AGENTS.override.md`, else `AGENTS.md`, in the session's working directory |
| **Antigravity** (`agy`) | Not supported yet | — | — |
| Cursor, OpenCode | Not shown | — | — |

**How Codex is scored.** PRISM only reads Claude Code transcripts, so the plugin maps each Codex rollout onto them before PRISM runs: prompts become turns, `shell_command` / `exec_command` (and the commands inside a code-mode `exec` script) become `Bash` calls, `apply_patch` becomes one `Edit` or `Write` per file, a tool output's exit code becomes its error flag, `context_compacted` becomes a compaction boundary, spawned sub-agent threads are merged into their parent like Claude's sub-agents, and a rollout cut off mid-write stays truncated. PRISM's own rules then score the result, with the project's `AGENTS.md` in place of `CLAUDE.md` (a Codex project is never checked against its `CLAUDE.md`). Differences worth knowing:

- **Token figures are estimates.** Claude transcripts carry real output-token counts; Codex stores its reasoning encrypted, so PRISM estimates from text length (about four characters per token). No prices are applied to either agent: PRISM scores token *proportions*, not cost.
- **Resumed sessions.** Codex appends a resumed session to the same rollout, so PRISM's "context lost after resume" check is not applied to Codex.
- **Forked threads** are scored on their own rows, not their parent's.

The report says this under every Codex score.

**Why Antigravity isn't supported.** CloudCLI talks to `agy` over ACP and only gets a conversation back by asking `agy` to replay it (`session/load`); there is no transcript on disk to read, and the replay has no compaction or truncation markers. Scoring it would mean guessing, so the tab shows a clear "not supported yet" state for Antigravity instead of a score.

**Model names** in the session picker follow the host's model menus: Fable 5.2, Opus 5.5, Sonnet 5.5, Haiku 5.5 and the older pinned Claude versions; GPT-6.3 Astra, GPT-6.2 Sol, GPT-6.1 Terra, GPT-6 Luna and older Codex models. Model ids the plugin doesn't know are named by the same pattern (`claude-opus-4-1` reads "Opus 4.1").

---

## Quick start

[PRISM](https://github.com/jakeefr/prism) needs to be installed and on PATH (Python 3.11+):

```bash
# Install PRISM
pip install prism-cc

# Or isolated
pipx install prism-cc
```

If `prism --version` fails with `unexpected keyword argument 'click_type'`, your typer is too new for prism-cc 0.4.1: `pip install 'typer<0.29'` (or `pipx inject prism-cc 'typer<0.29'`). The tab shows the same hint.

Then install the plugin: open **Settings > Plugins** in CloudCLI, paste this repository's URL, and click **Install**. The repo is cloned, dependencies are installed, TypeScript is compiled, and the plugin is ready to enable.

Manual install works too:

```bash
git clone https://github.com/jakeefr/cloudcli-plugin-prism.git ~/.claude-code-ui/plugins/prism
cd ~/.claude-code-ui/plugins/prism
npm install
npm run build
```

Enable "Prism" in **Settings > Plugins** and a new tab appears.

---

## What you'll see

With a project selected:

```
 Prism                                                [refresh]
 Session health for ~/projects/my-project
 [Claude] [Codex] [Antigravity]   [All sessions (12)        v]

 B+   overall health        83.8 / 100 · 12 sessions

 dimensions
   token efficiency      ████████░░   75   B
   tool health           ████████░░   75   B
   context hygiene       █████████░   90   A
   claude.md adherence   █████████░   85   A-
   session continuity    ██████████  100   A+

 top issues
   HIGH    token_efficiency   CLAUDE.md re-reads consume >200% of session tokens
   MEDIUM  tool_health        Retry loop detected on npm test
```

With no project selected, a table of every project, worst first, for the chosen agent. Select a project for the full report, and a session in the picker to score just that one. Refresh re-runs the analysis on demand; results are cached per agent, project and session until you refresh. The tab remembers the agent you last looked at.

For deeper digging (session replay, CLAUDE.md fix recommendations, the interactive TUI), run `prism` directly in a terminal. This tab is the at-a-glance view.

---

## How it works

The frontend renders into the plugin tab and talks to a small backend through the host's RPC proxy. The backend spawns `prism analyze --json` (scoped with `--project <path>` when a project is selected), parses the JSON report, and returns it. For a single session, or for Codex, it first writes the transcripts PRISM should read into a scratch directory under the system temp directory, points PRISM at that, and deletes it afterwards.

```
plugin tab (dist/index.js)
    |  api.rpc('GET', 'sessions?agent=codex&path=...')
    |  api.rpc('GET', 'report?agent=codex&path=...&session=...')
    v
plugin backend (dist/server.js)
    |  Claude, whole project:  prism analyze --project <path> --json
    |  one session / Codex:    rewrite into <tmp>/cloudcli-prism-*/, then
    |                          prism analyze --project <scratch dir> --json
    v
prism CLI -> ~/.claude/projects/<encoded>/[...].jsonl
             ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl  (via src/codex.ts)
```

If `prism` is installed somewhere unusual, point the plugin at it with the `PRISM_BIN` environment variable.

---

## Trust & Safety

<details>
<summary><b>Does this plugin send any data anywhere?</b></summary>

No. The backend only talks to the locally installed prism CLI, and PRISM itself never makes network calls. All analysis runs locally against files already on your machine.
</details>

<details>
<summary><b>Can it hurt my sessions?</b></summary>

No. The plugin never writes to your sessions. It reads your own session files under `~/.claude/projects/` and `~/.codex/sessions/` (plus each project's `CLAUDE.md` or `AGENTS.md`); the only files it writes are the scratch copies PRISM reads, in a `cloudcli-prism-*` directory under the system temp directory, removed as soon as the report is made.
</details>

---

## Development

```bash
npm install
npm run build   # compile TypeScript to dist/
npm test        # build + node --test against the compiled helpers
```

`src/types.ts` is the plugin API definition from the [plugin starter](https://github.com/cloudcli-ai/cloudcli-plugin-starter), brought up to date with the host. `src/codex.ts` is the Codex rollout adapter, `src/sources.ts` finds and stages each agent's sessions, and `src/models.ts` names models. The tests drive the backend against a fake `prism` that reports what it was given, so they need no Python.

## Credits

- [PRISM](https://github.com/jakeefr/prism) and the original [cloudcli-plugin-prism](https://github.com/jakeefr/cloudcli-plugin-prism) by [jakeefr](https://github.com/jakeefr): the scoring engine and the plugin this fork builds on.
- [CloudCLI](https://github.com/siteboon/claudecodeui) by siteboon; this fork follows the theme, motion and agent logos of [ango-dev/claudecodeui](https://github.com/ango-dev/claudecodeui).
- The Codex support reads [OpenAI Codex](https://github.com/openai/codex) rollouts in the shapes CloudCLI's own Codex history reader handles (shell, patch and code-mode `exec` calls, paginated prompts, sub-agent threads).

## License

MIT
