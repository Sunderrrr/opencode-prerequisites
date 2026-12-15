# Orca: Claude Code as CEO, OpenCode Go as workers

`integrations/orca/` is an [Orca](https://github.com/stablyai/orca) plugin, **CEO Crew**. Claude Code
plans and reviews; OpenCode Go agents (`opencode-go/deepseek-v4.1-flash` by default, any
`opencode models` id works) do the execution work. Each tool keeps its own MCP servers
(`~/.claude` / `.mcp.json` for Claude Code, `~/.config/opencode` for OpenCode).

Orca supervises the workers: `orca orchestration worker-start` starts each one in its own
terminal, and the worker reports back with `worker_done`. The plugin and two scripts wire Claude
Code to that loop.

## Prerequisites

- Orca 1.4.257+ with plugins turned on (Settings > Plugins), its `orca` CLI on `PATH`.
- `claude` (Claude Code) and `opencode` (v2, OpenCode Go connected, this kit installed) on `PATH`.

## Installation

```bash
orca plugin validate integrations/orca --json
orca plugin install "$PWD/integrations/orca" --json        # prints the access and a fingerprint
orca plugin install "$PWD/integrations/orca" --approve <fingerprint> --json
ln -sf "$PWD/integrations/orca/bin/orca-ceo" "$PWD/integrations/orca/bin/orca-crew" ~/.local/bin/
```

Approval grants: run its own Node code, read the focused workspace, open terminals and run
commands in them, read its own settings, and the `agent.launch.before` hook.

## Usage

- In Orca: the **CEO** status bar item, `Mod+Alt+C`, or the palette command
  "CEO Crew: start Claude CEO". It opens a "Claude CEO" terminal in the focused workspace.
- In an Orca terminal: `orca-ceo` (extra arguments go to `claude`).
- The CEO delegates with `orca-crew "<title>" "<brief>"` (or `-` to read the brief on stdin),
  waits with `orca orchestration check --wait`, reads with `orca orchestration worker-read`.

Settings (Orca > Settings > Plugins > CEO Crew), or environment variables for the scripts:

| Setting | Variable | Default |
|---|---|---|
| Worker model | `CREW_MODEL` | `opencode-go/deepseek-v4.1-flash` |
| Claude CEO model | `CEO_MODEL` | Claude Code default |
| Parallel workers | `CREW_MAX` | `3` |
| Worker OpenCode agent | `CREW_WORKER_AGENT` | `build` |
| - | `CREW_AGENT` | `opencode` (Orca agent id) |
| - | `CREW_WORKTREE` | `current` (the plugin passes the exact workspace id) |

## Why the launch hook

The kit's default primary agent is `ceo`, which has `bash: deny`. A worker started as `ceo`
cannot run commands, so it cannot send `worker_done` and Orca reports "Worker stopped without
reporting". `orca-crew` drops a marker in `~/.cache/ceo-crew/pending/` right before
`worker-start`; the hook consumes it (same workspace, under 3 minutes old) and adds
`OPENCODE_CONFIG_CONTENT={"default_agent":"build"}` to that launch only. OpenCode launches you
start yourself keep the `ceo` default.

Orca starts OpenCode with `--standalone`, so the worker gets its own server and sees the
terminal's environment. Through the shared background service (`opencode` without
`--standalone`), `OPENCODE_CONFIG_CONTENT` is ignored and commands see the
`ORCA_TERMINAL_HANDLE` of whichever terminal started the service: orchestration messages would
reach the wrong mailbox.

## Verification

- `node scripts/test-orca.mjs`: manifest, worker commands and hook with a fake host, `orca-crew`
  and `orca-ceo` with fake CLIs (28 checks, no Orca needed).
- Checked by hand on Orca 1.4.258 / OpenCode 2.2.7 (Linux): a worker started by `orca-crew` ran as
  `build` on DeepSeek V4.1 Flash, ran `uname -r` and settled its task with `worker_done`.
- Not verified: macOS and Windows, SSH/remote Orca hosts, a long multi-worker session.
