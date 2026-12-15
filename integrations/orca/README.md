# CEO Crew (Orca plugin)

Claude Code as **CEO** and **OpenCode Go** agents (DeepSeek V4.1 Flash by default) as **workers**,
through [Orca](https://github.com/stablyai/orca)'s orchestration. Full documentation:
[docs/orca.md](../../docs/orca.md).

| File | Role |
|---|---|
| `orca-plugin.json` | Manifest: commands, `Mod+Alt+C`, `CEO` status bar item, settings, launch hook |
| `src/main.mjs` | Worker: opens the CEO terminal; `agent.launch.before` hook for the workers |
| `bin/orca-ceo` | Starts `claude` with the CEO prompt |
| `bin/orca-crew` | Hands one brief to a supervised OpenCode worker |
| `prompts/ceo.md` | CEO system prompt appended to Claude Code |
