# Orca: a CEO and its workers, Claude Code or OpenCode Go

`integrations/orca/` is an [Orca](https://github.com/stablyai/orca) plugin, **CEO Crew**. A CEO
plans and reviews; workers do the execution work. Both roles can be Claude Code or OpenCode Go
(`opencode-go/deepseek-v4.1-flash` for workers and `opencode-go/deepseek-v4-pro` for the CEO by
default, any `opencode models` id works), in every combination:

| Combination | CEO | Workers |
|---|---|---|
| Claude → DeepSeek (default) | Claude Code | OpenCode Go |
| DeepSeek → Claude | OpenCode Go | Claude Code |
| Claude → Claude | Claude Code | Claude Code |
| DeepSeek → DeepSeek | OpenCode Go | OpenCode Go |
 Each tool keeps its own MCP servers
(`~/.claude` / `.mcp.json` for Claude Code, `~/.config/opencode` for OpenCode).

Orca supervises the workers: `orca orchestration worker-start` starts each one in its own
terminal, and the worker reports back with `worker_done`. The plugin and two scripts wire the
CEO to that loop.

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
  "CEO Crew: start the CEO (from settings)". It opens a "CEO <agent> → <agent>" terminal in the
  focused workspace.
- One palette command per combination, whatever the settings: "CEO Crew: Claude → DeepSeek",
  "DeepSeek → Claude", "Claude → Claude", "DeepSeek → DeepSeek". They reuse the configured models
  when they fit the agent, otherwise that agent's default.
- In an Orca terminal: `orca-ceo` (extra arguments go to `claude` or `opencode`), for example
  `CEO_AGENT=opencode CREW_AGENT=claude orca-ceo`.
- The CEO delegates with `orca-crew "<title>" "<brief>"` (or `-` to read the brief on stdin),
  waits with `orca orchestration check --wait`, reads with `orca orchestration worker-read`.
  Every start and retry goes through `orca-crew` (a retry is a corrected brief with a new title);
  the CEO prompt never tells it to call `orca orchestration worker-start` directly.

Settings (Orca > Settings > Plugins > CEO Crew), or environment variables for the scripts:

| Setting | Variable | Default |
|---|---|---|
| CEO agent (`claude` / `opencode`) | `CEO_AGENT` | `claude` |
| CEO model | `CEO_MODEL` | Claude Code default, or `opencode-go/deepseek-v4-pro` |
| Worker agent (`opencode` / `claude`) | `CREW_AGENT` | `opencode` (Orca agent id) |
| Worker model | `CREW_MODEL` | `opencode-go/deepseek-v4.1-flash`, or Claude Code default |
| Parallel workers | `CREW_MAX` | `3` |
| Worker OpenCode agent | `CREW_WORKER_AGENT` | `build` |
| - | `CREW_WORKTREE` | `id:<workspace>` from `ORCA_WORKSPACE_ID` (or `ORCA_WORKTREE_ID`); `current` if neither is set. The plugin passes `id:<workspaceId>` |

Models: OpenCode Go ids contain a `/` (`opencode-go/...`), Claude ids do not (`opus`, `sonnet`,
`haiku`, `claude-opus-5-5`). Bare `deepseek*`, `kimi*`, `glm*` and `qwen*` ids are normalized to
`opencode-go/<id>`. OpenCode ids are never passed to Claude: a model that does not fit the chosen
agent is replaced by that agent's default, so switching agents never sends `--model sonnet` to
OpenCode or an OpenCode id to Claude.

## OpenCode as CEO

The kit's `ceo` agent has `bash: deny`, so it could not run `orca-crew`. `orca-ceo` with
`CEO_AGENT=opencode` defines an inline primary agent instead and starts `opencode --standalone`:

```json
{"default_agent": "crew-ceo",
 "agent": {"crew-ceo": {"mode": "primary", "prompt": "<prompts/ceo.md, substituted>",
   "model": "<CEO_MODEL>", "permission": {"bash": "allow", "edit": "allow"}}}}
```

passed in `OPENCODE_CONFIG_CONTENT` (highest-priority config after managed settings; it only
applies with `--standalone`). The prompt is neutral ("You are the CEO") and names the workers'
agent and model. It also tells the CEO to delegate only through `orca-crew`, not through its own
`task` subagents, and to wait in calls under two minutes (`check --wait --timeout-ms 110000`).

Known limit: with `opencode --standalone --prompt "..."` the TUI can submit the message before
the inline `default_agent` is loaded, and that first session then runs as `build`. Started
without `--prompt` (as the plugin does), it opens on `crew-ceo`.

## Other AIs: Gemini, ChatGPT, Grok, Kimi, GLM, Qwen

Every AI other than Claude runs as OpenCode on its OpenCode Go model, so the OpenCode Go
subscription is the only account needed. Pick them with the **CEO AI** (`ceoAi`) and **Worker AI**
(`crewAi`) settings, which override the agent settings, or with the palette commands
"Claude → Gemini", "Claude → ChatGPT", "Claude → Grok", "Gemini → Claude", "ChatGPT → Claude" and
"Gemini → DeepSeek".

| AI | CEO model | Worker model |
|---|---|---|
| DeepSeek | `opencode-go/deepseek-v4-pro` | `opencode-go/deepseek-v4.1-flash` |
| Gemini | `opencode-go/gemini-4-argon` | `opencode-go/gemini-4-argon` |
| ChatGPT | `opencode-go/gpt-6-luna` | `opencode-go/gpt-5.6-luna` |
| Grok | `opencode-go/grok-4.7` | `opencode-go/grok-4.7` |
| Kimi | `opencode-go/kimi-k3.1-pro` | `opencode-go/kimi-k3` |
| GLM | `opencode-go/glm-5.4` | `opencode-go/glm-5.3-flash` |
| Qwen | `opencode-go/qwen4-max` | `opencode-go/qwen3.8-flash` |

Bare ids starting with `deepseek`, `kimi`, `glm`, `qwen`, `gemini`, `gpt`, `grok`, `minimax` or
`mimo` get the `opencode-go/` prefix in `ceoModel`, `workerModel`, `CEO_MODEL` and `CREW_MODEL`.
The native Codex and Antigravity CLIs are not used: OpenCode Go already reaches these models.

## Your own server (local Qwen, vLLM, llama.cpp, Ollama...)

Any OpenAI-compatible server can lead or work: choose **Local server** in `ceoAi` or `crewAi` and
set `localUrl` (with `/v1`, for example `http://192.168.1.20:8000/v1`) and `localModel` (the id
the server lists in `GET /v1/models`, for example `qwen3.8`). It becomes the OpenCode provider
`crew-local` (`@ai-sdk/openai-compatible`), model `crew-local/<localModel>`.
`localContext` and `localOutput` (tokens, optional) become the model's `limit`, so OpenCode compacts
long sessions in time.

The API key never goes into a config file. Store it once with the kit's secret store:

```bash
oc-secrets set CREW_LOCAL_API_KEY
```

The OpenCode config only references it (`"apiKey": "{env:CREW_LOCAL_API_KEY}"`).
`orca-ceo` reads it for a local CEO; for a local worker, the launch hook reads it
(`CREW_LOCAL_API_KEY` from the launch environment, else `oc-secrets get`, one 1.2 s attempt) and
adds it to that launch's environment only. A server without a key works with the key unset.
`orca-crew` does not pass `--model` for a local model, because Orca cannot verify a provider that
only exists in the launch config: the model and the address travel in the launch marker.

The server must be reachable from this machine (same network, VPN or tunnel) and must support
tool calls for workers: a worker reports back with `orca orchestration` commands.

## Choosing the AI per task

`orca-crew --ai <name> "<title>" "<brief>"` overrides the default workers for one task: `claude`
(model `CREW_CLAUDE_MODEL`), `deepseek`, `gemini`, `chatgpt`, `grok`, `kimi`, `glm`, `qwen` (their
worker models in the table above) or `local`. The CEO prompt lists them, with `local` only when a
local server is set, and tells the CEO to keep `local` for routine work since it costs no quota.

## Supervision: reminders and the local-server relay

Unless `CREW_WATCH=0`, `orca-crew` starts `orca-crew-watch` in the background for each worker
(log: `~/.cache/ceo-crew/watch/<dispatchId>.log`). Every 10 s it reads `worker-show`:

- A worker idle for about 40 s without having settled is reminded, in its own terminal, to send its
  `worker_done` or to ask if it is blocked (twice at most; not while it waits on a person).
- An OpenCode Go worker whose screen shows "usage limit reached": the time goes into
  `~/.cache/ceo-crew/go-limit`; with a local server set, the worker is stopped and the same brief
  restarted on it as "<title> (relay: local server)". For the next hour (`CREW_GO_LIMIT_TTL`),
  `orca-crew` sends OpenCode Go tasks straight to the local server.

The watcher stops when the worker settles, or after two hours (`CREW_WATCH_MAX`).

## Sidebar panel

The **CEO Crew** panel lists the last 12 workers `orca-crew` started: title, AI and model, state
(working, idle, done, stopped), the `worker_done` report, and buttons to show the worker's terminal
or stop it. It warns when OpenCode Go ran out and shows the local server in use. It reads the
watch logs and `orca orchestration worker-list` / `inbox` / `worker-show`.

## Claude Code as workers

`orca-crew` with `CREW_AGENT=claude` runs `worker-start --agent claude`, with `--model` only when
a Claude model is given.

Orca starts Claude workers with `--dangerously-skip-permissions` when its new-agent setting says
so. Claude Code then shows a one-time "Bypass Permissions mode" warning, and without it Orca fails
the start with `agent_readiness: Agent startup blocked: agent-startup-menu-prompt`. The plugin
handles that first time for the CEO's Claude workers (`orca-crew` writes a `"kind":"claude"`
marker bound to the workspace id, `"worktree":"id:<workspaceId>"`):

1. The `agent.launch.before` hook checks the launch's Claude config dir (`CLAUDE_CONFIG_DIR`, else
   `~/.claude`) for the consent: `skipDangerousModePermissionPrompt` in `settings.json`, or
   `bypassPermissionsModeAccepted` in `.claude.json` (`~/.claude.json` for the default dir).
2. Without it, the hook refuses that launch with "Claude consent needed", opens an Orca terminal
   titled "Claude consent" running `claude --dangerously-skip-permissions` with the same config dir,
   and shows a desktop notification. At most one terminal every 2 minutes per Claude config dir,
   counted only once the consent terminal was actually created: if opening it fails, the launch is
   still refused and an immediate retry tries again.
3. The user chooses "Yes, I accept" there and types `/exit`; the CEO prompt tells the CEO to wait for
   the user's confirmation and run `orca-crew` again. Later launches pass straight through.

Only a Claude launch whose command contains `--dangerously-skip-permissions` may consume a
Claude marker and be gated. An earlier unrelated Claude launch in the same workspace passes
through untouched and leaves the marker for the real worker (bounded by its 3-minute TTL).
The plugin never answers the warning itself. Claude sessions you start yourself are not touched.

## Why the launch hook

Orca does not hand `worker-start --model` to OpenCode: the worker gets only Orca's own config and
runs on the kit's default model. `orca-crew` therefore also writes the model into the launch
marker, and the hook sets it as `model` in the launch's `OPENCODE_CONFIG_CONTENT`.

The kit's default primary agent is `ceo`, which has `bash: deny`. A worker started as `ceo`
cannot run commands, so it cannot send `worker_done` and Orca reports "Worker stopped without
reporting". `orca-crew` drops a marker in `${XDG_CACHE_HOME:-~/.cache}/ceo-crew/pending/` right
before `worker-start`, bound to the workspace id (`"worktree":"id:<workspaceId>"`). `orca-ceo`
and `orca-crew` derive that id from `ORCA_WORKSPACE_ID` (or `ORCA_WORKTREE_ID`) when
`CREW_WORKTREE` is unset or `current`, and keep an explicit value. The hook consumes a marker
only when its `worktree` is exactly `id:<launch workspaceId>` and it is under 3 minutes old.
The launch workspace id comes only from event-scoped data: `event.workspaceId`, else
`ORCA_WORKSPACE_ID` or `ORCA_WORKTREE_ID` from the launch env; never from the focused
workspace. A launch with none passes through untouched and consumes no marker. Non-id legacy
markers are never consumed. Markers older than 3 minutes are removed, while fresh unreadable
or partial markers are skipped and left for a later attempt. It merges `default_agent` into
any existing `OPENCODE_CONFIG_CONTENT` (invalid JSON or an array falls back to
`{"default_agent":...}`) and keeps the other env vars. If reading settings fails or lacks
`workerAgent`, it falls back to `build`, never `ceo`. OpenCode launches you start yourself keep
their default, and `crew.launchWorker` passes both the model and `default_agent` inline with
`opencode --standalone`.

Orca starts OpenCode with `--standalone`, so the worker gets its own server and sees the
terminal's environment. Through the shared background service (`opencode` without
`--standalone`), `OPENCODE_CONFIG_CONTENT` is ignored and commands see the
`ORCA_TERMINAL_HANDLE` of whichever terminal started the service: orchestration messages would
reach the wrong mailbox.

## Verification

- `node scripts/test-orca.mjs`: manifest, worker commands (generic and the four combinations),
  hook (workspace binding, config merge, settings and consent failures, XDG cache) with a fake
  host, `orca-crew` and `orca-ceo` with fake `orca`, `claude` and `opencode` (168 checks, no Orca
  needed).
- Checked by hand on Orca 1.4.258 / OpenCode 2.2.7 (Linux), brief "run `uname -r`, change no file":
  - Claude → DeepSeek: a Claude Code CEO (haiku, `-p`) started the worker with `orca-crew`, the
    worker ran as `build` on DeepSeek V4.1 Flash and the CEO read its `worker_done`.
  - DeepSeek → DeepSeek: an OpenCode CEO (`crew-ceo`, DeepSeek V4.1 Flash) ran `orca-crew` and
    read the worker's `worker_done` with `orca orchestration check --wait`.
  - DeepSeek → Claude and Claude → Claude: the CEO side worked (`worker-start --agent claude
    --model haiku` accepted, failure reported back), but the Claude worker stopped on Claude
    Code's one-time Bypass Permissions warning (see "Claude Code as workers").
  - Consent flow (plugin 0.2.1): `CREW_AGENT=claude orca-crew` without the consent was refused
    with "Claude consent needed" and the consent terminal opened on the Bypass Permissions warning.
    A Claude worker started after accepting it was not run end to end.
- Not verified: macOS and Windows, SSH/remote Orca hosts, a long multi-worker session.
