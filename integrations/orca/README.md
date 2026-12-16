# CEO Crew (Orca plugin)

A **CEO** and its **workers**, each Claude Code or OpenCode Go (DeepSeek by default), in every
combination, through [Orca](https://github.com/stablyai/orca)'s orchestration. Full documentation:
[docs/orca.md](../../docs/orca.md).

| File | Role |
|---|---|
| `orca-plugin.json` | Manifest: generic and per-combination commands, `Mod+Alt+C`, `CEO` status bar item, settings, launch hook |
| `src/main.mjs` | Worker: opens the CEO terminal; `agent.launch.before` hook for OpenCode workers |
| `bin/orca-ceo` | Starts `claude` (appended prompt) or `opencode --standalone` (inline `crew-ceo` agent) as CEO |
| `bin/orca-crew` | Hands one brief to a supervised OpenCode or Claude Code worker |
| `prompts/ceo.md` | Neutral CEO prompt, substituted with the CEO and worker agents and models |
