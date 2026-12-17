#!/usr/bin/env node
// Hermetic test of the Orca "CEO Crew" integration (integrations/orca): manifest, worker
// (commands + agent.launch.before hook, fake host), orca-crew and orca-ceo with fake CLIs.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const DIR = path.join(ROOT, "integrations", "orca")
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "oc-orcatest-"))
let failed = 0
const check = (name, cond, detail = "") => { if (!cond) failed++; console.log(`${cond ? "✅" : "❌"} ${name}${cond || !detail ? "" : ` — ${detail}`}`) }

// --- manifest ---
const m = JSON.parse(fs.readFileSync(path.join(DIR, "orca-plugin.json"), "utf8"))
check("manifest: version 2, trusted-worker, main exists", m.manifestVersion === 2 && m.execution === "trusted-worker" && fs.existsSync(path.join(DIR, m.main)))
check("manifest: id not reserved", !m.id.startsWith("orca-"))
const cmdIds = m.contributes.commands.map((c) => c.id)
const PRESETS = ["crew.claudeDeepseek", "crew.deepseekClaude", "crew.claudeClaude", "crew.deepseekDeepseek"]
check("manifest: generic, worker and four combination commands", ["crew.launchCeo", "crew.launchWorker", ...PRESETS].every((id) => cmdIds.includes(id)))
check("manifest: agent.launch.before hook, fails open", m.contributes.hooks.some((h) => h.event === "agent.launch.before" && h.onError === "pass"))
const caps = m.capabilities.map((c) => c.kind)
check("manifest: capabilities", ["workspace:read", "terminal:send", "settings:own"].every((k) => caps.includes(k)))
const setting = (k) => m.contributes.settings.find((s) => s.key === k)
check("manifest: DeepSeek V4.1 Flash is the default worker model", setting("workerModel")?.default === "opencode-go/deepseek-v4.1-flash")
check("manifest: default worker agent is build", setting("workerAgent")?.default === "build")
check("manifest: ceoAgent claude|opencode, default claude", setting("ceoAgent")?.default === "claude" && setting("ceoAgent").enum.join() === "claude,opencode")
check("manifest: crewAgent opencode|claude, default opencode", setting("crewAgent")?.default === "opencode" && setting("crewAgent").enum.includes("claude"))
check("manifest: workerModel accepts Claude models (no enum)", !setting("workerModel").enum)

// --- worker (fake host) ---
const home = path.join(tmp, "home"); fs.mkdirSync(home)
process.env.HOME = home
const xdgCache = path.join(tmp, "xdg-cache")
process.env.XDG_CACHE_HOME = xdgCache
const pending = path.join(xdgCache, "ceo-crew", "pending")
const legacyPending = path.join(home, ".cache", "ceo-crew", "pending")
const { default: activate, deactivate } = await import(pathToFileURL(path.join(DIR, m.main)).href)
const commands = {}; const hooks = {}; const calls = []; const logs = []
let settingsValue = {}
let settingsThrow = false
let failTerminalCreate = false
let readContextValue = { branch: "main", displayName: "proj", terminals: [] }
const ws = { id: "repo::/p", kind: "worktree", name: "proj", path: "/p", branch: "main", hostId: "local" }
let workspaceListValue = { workspaces: [{ ...ws, id: "other::/q", name: "other" }, ws], truncated: false }
const orca = {
  commands: { register: (id, fn) => { commands[id] = fn; return { dispose() { delete commands[id] } } } },
  hooks: { on: (name, fn) => { hooks[name] = fn; return { dispose() { delete hooks[name] } } } },
  settings: { get: async () => { if (settingsThrow) throw new Error("settings unavailable"); return settingsValue } },
  log: (message) => { logs.push(String(message)) },
  host: {
    call: async (method, params) => {
      calls.push({ method, params })
      if (method === "workspace.readContext") return readContextValue
      if (method === "workspace.list") return workspaceListValue
      if (method === "terminal.create") {
        if (failTerminalCreate) throw new Error("terminal.create failed")
        return { terminalId: "t1" }
      }
      if (method === "notifications.show") return { delivered: true }
      throw new Error(`unexpected ${method}`)
    }
  }
}
await activate(orca)
check("worker: registers both manifest commands", cmdIds.every((id) => typeof commands[id] === "function"))
check("worker: registers the launch hook", typeof hooks["agent.launch.before"] === "function")

const res = await commands["crew.launchCeo"]()
const create = calls.find((c) => c.method === "terminal.create")
check("launchCeo: terminal in the focused workspace", create?.params.workspaceId === ws.id, JSON.stringify(create?.params))
check("launchCeo: runs orca-ceo with the exact workspace and defaults",
  /bin\/orca-ceo'$/.test(create.params.command) && create.params.command.includes("CREW_WORKTREE='id:repo::/p'") &&
  create.params.command.includes("CREW_MODEL='opencode-go/deepseek-v4.1-flash'") && create.params.command.includes("CREW_WORKER_AGENT='build'"),
  create.params.command)
check("launchCeo: returns a message", typeof res === "string" && res.includes("proj"))
check("launchCeo: defaults to a Claude CEO with OpenCode workers",
  create.params.command.includes("CEO_AGENT='claude'") && create.params.command.includes("CREW_AGENT='opencode'") && create.params.command.includes("CEO_MODEL=''"))

const launch = async (id, settings = {}) => {
  settingsValue = settings; calls.length = 0
  await commands[id](); settingsValue = {}
  return calls.find((c) => c.method === "terminal.create").params.command
}
{
  const c = await launch("crew.deepseekClaude")
  check("preset DeepSeek → Claude: OpenCode CEO on deepseek-v4-pro, Claude workers without an OpenCode model",
    c.includes("CEO_AGENT='opencode'") && c.includes("CEO_MODEL='opencode-go/deepseek-v4-pro'") && c.includes("CREW_AGENT='claude'") && c.includes("CREW_MODEL=''"), c)
}
{
  const c = await launch("crew.claudeClaude", { workerModel: "haiku", ceoModel: "opus" })
  check("preset Claude → Claude: keeps Claude models from settings",
    c.includes("CEO_AGENT='claude'") && c.includes("CEO_MODEL='opus'") && c.includes("CREW_AGENT='claude'") && c.includes("CREW_MODEL='haiku'"), c)
}
{
  const c = await launch("crew.deepseekDeepseek", { ceoModel: "opus", workerModel: "opencode-go/glm-5.4" })
  check("preset DeepSeek → DeepSeek: Claude CEO model replaced, OpenCode worker model kept",
    c.includes("CEO_AGENT='opencode'") && c.includes("CEO_MODEL='opencode-go/deepseek-v4-pro'") && c.includes("CREW_AGENT='opencode'") && c.includes("CREW_MODEL='opencode-go/glm-5.4'"), c)
}
{
  const c = await launch("crew.claudeDeepseek", { workerModel: "haiku" })
  check("preset Claude → DeepSeek: Claude worker model replaced by the OpenCode default",
    c.includes("CEO_AGENT='claude'") && c.includes("CREW_AGENT='opencode'") && c.includes("CREW_MODEL='opencode-go/deepseek-v4.1-flash'"), c)
}
{
  const c = await launch("crew.launchCeo", { ceoAgent: "opencode", crewAgent: "claude", workerModel: "sonnet" })
  check("launchCeo: follows the agent settings", c.includes("CEO_AGENT='opencode'") && c.includes("CREW_AGENT='claude'") && c.includes("CREW_MODEL='sonnet'"), c)
}
{
  const c = await launch("crew.launchCeo", { ceoAgent: "opencode", crewAgent: "opencode", ceoModel: "deepseek-v4-pro", workerModel: "kimi-k3.1-pro" })
  check("launchCeo: unprefixed OpenCode ids are normalized for OpenCode agents",
    c.includes("CEO_MODEL='opencode-go/deepseek-v4-pro'") && c.includes("CREW_MODEL='opencode-go/kimi-k3.1-pro'"), c)
}
{
  const c = await launch("crew.launchCeo", { ceoAgent: "claude", crewAgent: "claude", ceoModel: "deepseek-v4-pro", workerModel: "qwen4-max" })
  check("launchCeo: unprefixed OpenCode ids are dropped for Claude agents",
    c.includes("CEO_AGENT='claude'") && c.includes("CEO_MODEL=''") && c.includes("CREW_AGENT='claude'") && c.includes("CREW_MODEL=''"), c)
}
// --- AI choices (Gemini, ChatGPT, Grok... through OpenCode Go) ---
{
  const c = await launch("crew.claudeGemini")
  check("preset Claude → Gemini: Claude CEO, OpenCode workers on gemini-4-argon",
    c.includes("CEO_AGENT='claude'") && c.includes("CREW_AGENT='opencode'") && c.includes("CREW_MODEL='opencode-go/gemini-4-argon'"), c)
  check("preset Claude → Gemini: terminal titled with the AI names", calls.find((x) => x.method === "terminal.create")?.params.title === "CEO Claude → Gemini")
}
{
  const c = await launch("crew.chatgptClaude", { workerModel: "haiku" })
  check("preset ChatGPT → Claude: OpenCode CEO on gpt-6-luna, Claude workers keep their model",
    c.includes("CEO_AGENT='opencode'") && c.includes("CEO_MODEL='opencode-go/gpt-6-luna'") && c.includes("CREW_AGENT='claude'") && c.includes("CREW_MODEL='haiku'"), c)
}
{
  const c = await launch("crew.geminiDeepseek")
  check("preset Gemini → DeepSeek", c.includes("CEO_MODEL='opencode-go/gemini-4-argon'") && c.includes("CREW_MODEL='opencode-go/deepseek-v4.1-flash'"), c)
}
{
  const c = await launch("crew.claudeGrok")
  check("preset Claude → Grok", c.includes("CREW_AGENT='opencode'") && c.includes("CREW_MODEL='opencode-go/grok-4.7'"), c)
}
{
  const c = await launch("crew.launchCeo", { ceoAi: "grok", crewAi: "chatgpt", ceoAgent: "claude", crewAgent: "claude" })
  check("settings ceoAi/crewAi override the agent settings",
    c.includes("CEO_AGENT='opencode'") && c.includes("CEO_MODEL='opencode-go/grok-4.7'") && c.includes("CREW_AGENT='opencode'") && c.includes("CREW_MODEL='opencode-go/gpt-5.6-luna'"), c)
}
{
  const c = await launch("crew.launchCeo", { ceoAi: "nope", ceoAgent: "claude", crewAgent: "opencode", workerModel: "gemini-4-argon" })
  check("unknown ceoAi is ignored; bare gemini id gets the opencode-go/ prefix",
    c.includes("CEO_AGENT='claude'") && c.includes("CREW_MODEL='opencode-go/gemini-4-argon'"), c)
}
{
  const c = await launch("crew.launchCeo", { ceoAi: "claude", crewAi: "local", localUrl: "http://10.0.0.5:8000/v1", localModel: "qwen3.8" })
  check("local server workers: crew-local model and the server address passed to the CEO terminal",
    c.includes("CREW_AGENT='opencode'") && c.includes("CREW_MODEL='crew-local/qwen3.8'") && c.includes("CREW_LOCAL_URL='http://10.0.0.5:8000/v1'") && c.includes("CREW_LOCAL_MODEL='qwen3.8'"), c)
  check("local server: terminal title names it", calls.find((x) => x.method === "terminal.create")?.params.title === "CEO Claude → Local server")
}
{
  let err = ""
  settingsValue = { crewAi: "local", localModel: "qwen3.8" }; calls.length = 0
  try { await commands["crew.launchCeo"]() } catch (e) { err = String(e.message) }
  settingsValue = {}
  check("local server without an address: clear error, no terminal", /localUrl/.test(err) && !calls.some((x) => x.method === "terminal.create"), err)
}
{
  const c = await launch("crew.launchWorker")
  check("launchWorker: standalone OpenCode with model and worker agent as inline config",
    c.includes("opencode --standalone") && c.includes('"default_agent":"build"') &&
    c.includes('"model":"opencode-go/deepseek-v4.1-flash"') && !c.includes("--model"), c)
}
{
  const c = await launch("crew.launchWorker", { workerModel: "glm-5.4", workerAgent: "plan" })
  check("launchWorker: uses workerAgent and normalizes an unprefixed model",
    c.includes("opencode --standalone") && c.includes('"default_agent":"plan"') &&
    c.includes('"model":"opencode-go/glm-5.4"'), c)
}
// --- focusedWorkspace resolution ---
{
  const dup = { ...ws, id: "dup::/r", name: "proj", branch: "main", path: "/r" }
  workspaceListValue = { workspaces: [dup, ws], truncated: true }
  readContextValue = { id: ws.id, displayName: "proj", branch: "main", path: dup.path, terminals: [] }
  settingsValue = {}; calls.length = 0
  await commands["crew.launchCeo"]()
  const c = calls.find((x) => x.method === "terminal.create")
  check("focusedWorkspace: ctx.id wins over duplicate names (even in a truncated list)",
    c?.params?.workspaceId === ws.id, JSON.stringify(c?.params))

  readContextValue = { workspaceId: ws.id, displayName: "proj", branch: "main", path: dup.path, terminals: [] }
  calls.length = 0
  await commands["crew.launchCeo"]()
  const c2 = calls.find((x) => x.method === "terminal.create")
  check("focusedWorkspace: ctx.workspaceId is used when ctx.id is absent",
    c2?.params?.workspaceId === ws.id, JSON.stringify(c2?.params))

  readContextValue = { displayName: "proj", branch: "main", path: ws.path, terminals: [] }
  calls.length = 0
  await commands["crew.launchCeo"]()
  const c3 = calls.find((x) => x.method === "terminal.create")
  check("focusedWorkspace: ctx.path wins over duplicate names when no id is given",
    c3?.params?.workspaceId === ws.id, JSON.stringify(c3?.params))

  workspaceListValue = { workspaces: [dup], truncated: true }
  readContextValue = { displayName: "missing", branch: "main", terminals: [] }
  calls.length = 0
  let err = null
  try { await commands["crew.launchCeo"]() } catch (e) { err = e }
  check("focusedWorkspace: a truncated workspace list without a match throws a clear error",
    /truncated/i.test(err?.message || "") && !calls.some((x) => x.method === "terminal.create"), err?.message)

  workspaceListValue = { workspaces: [{ ...ws, id: "other::/q", name: "other" }, ws], truncated: false }
  readContextValue = { branch: "main", displayName: "proj", terminals: [] }
  settingsValue = {}
}

const hook = hooks["agent.launch.before"]
const NEXT = Symbol("next")
const run = async (event) => { let passed; const out = await hook(event, (e) => { passed = e; return NEXT }); return { out, passed } }
const ev = (agent, workspaceId = ws.id) => ({ agent, workspaceId, workspaceKind: "worktree", command: "opencode '--standalone'", env: { A: "1" } })
const mark = (name, data, ageMs = 0) => {
  fs.mkdirSync(pending, { recursive: true }); const f = path.join(pending, name)
  fs.writeFileSync(f, JSON.stringify(data)); if (ageMs) { const t = new Date(Date.now() - ageMs); fs.utimesSync(f, t, t) }
  return f
}
{
  const { out, passed } = await run(ev("opencode"))
  check("hook: no marker leaves the launch unchanged", out === NEXT && passed === undefined)
}
{
  fs.mkdirSync(legacyPending, { recursive: true })
  const decoy = path.join(legacyPending, "decoy.json")
  fs.writeFileSync(decoy, JSON.stringify({ worktree: `id:${ws.id}`, agent: "build" }))
  const { out, passed } = await run(ev("opencode"))
  check("hook: pending markers are read from XDG_CACHE_HOME, not ~/.cache",
    out === NEXT && passed === undefined && fs.existsSync(decoy))
  fs.rmSync(legacyPending, { recursive: true, force: true })
}
{
  const f = mark("1.json", { worktree: "id:repo::/p", agent: "build" })
  const { out, passed } = await run(ev("claude"))
  check("hook: another agent is untouched and keeps the marker", out === NEXT && passed === undefined && fs.existsSync(f))
  const r = await run(ev("opencode"))
  const cfg = JSON.parse(r.passed?.env?.OPENCODE_CONFIG_CONTENT ?? "{}")
  check("hook: marked OpenCode launch runs as build", cfg.default_agent === "build" && r.passed.env.A === "1" && r.passed.command === "opencode '--standalone'", JSON.stringify(r.passed))
  check("hook: marker consumed", !fs.existsSync(f))
}
{
  const f = mark("merge.json", { worktree: `id:${ws.id}`, agent: "build" })
  const { out, passed } = await run({
    ...ev("opencode"),
    env: { A: "1", OPENCODE_CONFIG_CONTENT: JSON.stringify({ theme: "dark", default_agent: "ceo", model: "opencode-go/x" }) }
  })
  const cfg = JSON.parse(passed?.env?.OPENCODE_CONFIG_CONTENT ?? "{}")
  check("hook: merges default_agent into existing OPENCODE_CONFIG_CONTENT and keeps other env",
    out === NEXT && cfg.default_agent === "build" && cfg.theme === "dark" && cfg.model === "opencode-go/x" &&
    passed.env.A === "1" && !fs.existsSync(f), JSON.stringify(passed))
}
{
  mark("bad.json", { worktree: `id:${ws.id}`, agent: "build" })
  const { passed } = await run({ ...ev("opencode"), env: { OPENCODE_CONFIG_CONTENT: "{not json" } })
  const cfg = JSON.parse(passed?.env?.OPENCODE_CONFIG_CONTENT ?? "{}")
  check("hook: invalid OPENCODE_CONFIG_CONTENT falls back to default_agent only",
    cfg.default_agent === "build" && Object.keys(cfg).length === 1, JSON.stringify(cfg))
}
{
  mark("arr.json", { worktree: `id:${ws.id}`, agent: "build" })
  const { passed } = await run({ ...ev("opencode"), env: { OPENCODE_CONFIG_CONTENT: JSON.stringify(["x"]) } })
  const cfg = JSON.parse(passed?.env?.OPENCODE_CONFIG_CONTENT ?? "{}")
  check("hook: array OPENCODE_CONFIG_CONTENT falls back to default_agent only",
    cfg.default_agent === "build" && !Array.isArray(cfg) && Object.keys(cfg).length === 1, JSON.stringify(cfg))
}
{
  const f = mark("2.json", { worktree: "id:elsewhere::/x", agent: "build" })
  const { passed } = await run(ev("opencode"))
  check("hook: marker for another workspace is not used", passed === undefined && fs.existsSync(f))
  fs.unlinkSync(f)
}
{
  const f = mark("legacy.json", { worktree: "current", agent: "build" })
  const { out, passed } = await run(ev("opencode"))
  check("hook: a non-id legacy marker is not consumed", out === NEXT && passed === undefined && fs.existsSync(f), JSON.stringify(passed))
  fs.unlinkSync(f)
}
{
  const f = mark("3.json", { worktree: `id:${ws.id}`, agent: "build" }, 10 * 60_000)
  const { passed } = await run(ev("opencode"))
  check("hook: stale marker ignored and removed", passed === undefined && !fs.existsSync(f))
}
{
  settingsThrow = true
  const f = mark("4.json", { worktree: `id:${ws.id}` })
  const { out, passed } = await run(ev("opencode"))
  settingsThrow = false
  const cfg = JSON.parse(passed?.env?.OPENCODE_CONFIG_CONTENT ?? "{}")
  check("hook: settings.get failure still applies the worker agent (build), not ceo",
    out === NEXT && cfg.default_agent === "build" && !fs.existsSync(f), JSON.stringify(passed))
}
{
  settingsValue = { ceoAgent: "opencode" }
  const f = mark("5.json", { worktree: `id:${ws.id}` })
  const { out, passed } = await run(ev("opencode"))
  settingsValue = {}
  const cfg = JSON.parse(passed?.env?.OPENCODE_CONFIG_CONTENT ?? "{}")
  check("hook: settings without workerAgent still applies build",
    out === NEXT && cfg.default_agent === "build" && !fs.existsSync(f), JSON.stringify(passed))
}
// --- missing event.workspaceId, env workspace id and partial markers ---
{
  fs.rmSync(pending, { recursive: true, force: true })
  const f = mark("no-ws.json", { worktree: `id:${ws.id}`, agent: "plan" })
  // Even with a plausible focused workspace (duplicate names included), it must not be used.
  const savedList = workspaceListValue
  const savedCtx = readContextValue
  workspaceListValue = { workspaces: [{ ...ws, id: "dup::/r", name: "proj", branch: "main", path: "/r" }, ws], truncated: false }
  readContextValue = { displayName: "proj", branch: "main", path: ws.path, terminals: [] }
  calls.length = 0
  const { out, passed } = await run({ ...ev("opencode"), workspaceId: undefined })
  workspaceListValue = savedList
  readContextValue = savedCtx
  check("hook: missing event.workspaceId and no env id passes through without reading the focused workspace or consuming the marker",
    out === NEXT && passed === undefined && fs.existsSync(f) &&
    !calls.some((c) => c.method === "workspace.readContext" || c.method === "workspace.list"),
    JSON.stringify({ out: typeof out, passed, calls: calls.map((c) => c.method), exists: fs.existsSync(f) }))
  fs.unlinkSync(f)
}
{
  const f = mark("env-ws.json", { worktree: `id:${ws.id}`, agent: "plan" })
  calls.length = 0
  const { out, passed } = await run({ ...ev("opencode"), workspaceId: undefined, env: { A: "1", ORCA_WORKSPACE_ID: ws.id } })
  const cfg = JSON.parse(passed?.env?.OPENCODE_CONFIG_CONTENT ?? "{}")
  check("hook: missing event.workspaceId uses ORCA_WORKSPACE_ID from the launch env for the marker match",
    out === NEXT && cfg.default_agent === "plan" && !fs.existsSync(f) &&
    !calls.some((c) => c.method === "workspace.readContext" || c.method === "workspace.list"),
    JSON.stringify({ out: typeof out, cfg, calls: calls.map((c) => c.method) }))
}
{
  // Duplicate names in the focused context must not redirect a launch that carries its own id.
  const dup = { ...ws, id: "dup::/r", name: "proj", branch: "main", path: "/r" }
  const savedList = workspaceListValue
  const savedCtx = readContextValue
  workspaceListValue = { workspaces: [dup, ws], truncated: false }
  readContextValue = { id: dup.id, displayName: "proj", branch: "main", path: dup.path, terminals: [] }
  const fw = mark("dup-ws.json", { worktree: `id:${ws.id}`, agent: "build" })
  const fd = mark("dup-other.json", { worktree: `id:${dup.id}`, agent: "plan" })
  calls.length = 0
  const { out, passed } = await run({ ...ev("opencode"), workspaceId: ws.id })
  const cfg = JSON.parse(passed?.env?.OPENCODE_CONFIG_CONTENT ?? "{}")
  check("hook: duplicate workspace names in the focused context do not override the launch event id",
    out === NEXT && cfg.default_agent === "build" && !fs.existsSync(fw) && fs.existsSync(fd) &&
    !calls.some((c) => c.method === "workspace.readContext" || c.method === "workspace.list"),
    JSON.stringify({ out: typeof out, cfg, calls: calls.map((c) => c.method) }))
  workspaceListValue = savedList
  readContextValue = savedCtx
  fs.unlinkSync(fd)
}
{
  fs.rmSync(pending, { recursive: true, force: true })
  fs.mkdirSync(pending, { recursive: true })
  const partial = path.join(pending, "0-partial.json")
  fs.writeFileSync(partial, '{"worktree":"id:')
  const good = mark("1-good.json", { worktree: `id:${ws.id}`, agent: "build" })
  let r = await run(ev("opencode"))
  const cfg = JSON.parse(r.passed?.env?.OPENCODE_CONFIG_CONTENT ?? "{}")
  check("hook: a fresh partial marker is skipped without deletion and does not block a valid marker",
    r.out === NEXT && cfg.default_agent === "build" && fs.existsSync(partial) && !fs.existsSync(good),
    JSON.stringify({ existsPartial: fs.existsSync(partial), existsGood: fs.existsSync(good), passed: r.passed }))
  const old = new Date(Date.now() - 10 * 60_000)
  fs.utimesSync(partial, old, old)
  r = await run(ev("opencode"))
  check("hook: a stale partial marker is deleted and ignored",
    r.out === NEXT && r.passed === undefined && !fs.existsSync(partial))
  const broken = path.join(pending, "broken.json")
  fs.symlinkSync(path.join(tmp, "does-not-exist"), broken)
  r = await run(ev("opencode"))
  let stillThere = false
  try { stillThere = fs.lstatSync(broken).isSymbolicLink() } catch {}
  check("hook: an unreadable marker (stat failure) is skipped without deletion",
    r.out === NEXT && r.passed === undefined && stillThere)
  fs.unlinkSync(broken)
  fs.rmSync(pending, { recursive: true, force: true })
}
// --- Claude worker: Bypass Permissions consent ---
{
  const cfg = path.join(tmp, "claude-cfg"); fs.mkdirSync(cfg)
  const cev = { agent: "claude", workspaceId: ws.id, workspaceKind: "worktree", command: "claude '--dangerously-skip-permissions'", env: { CLAUDE_CONFIG_DIR: cfg } }
  calls.length = 0
  let r = await run(cev)
  check("consent: Claude launch without a marker is untouched", r.out === NEXT && r.passed === undefined && calls.length === 0)
  mark("c0.json", { kind: "opencode", worktree: `id:${ws.id}`, agent: "build" })
  r = await run(cev)
  check("consent: an OpenCode marker is not used for Claude", r.out === NEXT && calls.length === 0)
  fs.rmSync(pending, { recursive: true, force: true })
  mark("c0b.json", { kind: "claude", worktree: `id:${ws.id}` })
  failTerminalCreate = true
  calls.length = 0
  r = await run(cev)
  failTerminalCreate = false
  check("consent: terminal.create failure is logged, still refuses the launch and never falls through",
    typeof r.out?.deny === "string" && /Claude consent needed/.test(r.out.deny) && r.passed === undefined &&
    calls.some((c) => c.method === "terminal.create") && logs.some((l) => /consent prompt failed/i.test(l)),
    JSON.stringify({ out: r.out, logs }))
  mark("c1.json", { kind: "claude", worktree: `id:${ws.id}` })
  calls.length = 0
  r = await run(cev)
  check("consent: retry right after a failed consent terminal opens a terminal (no cooldown)",
    calls.some((c) => c.method === "terminal.create"), JSON.stringify(calls.map((c) => c.method)))
  check("consent: no consent yet, the launch is refused with a clear reason", typeof r.out?.deny === "string" && /Claude consent needed/.test(r.out.deny), JSON.stringify(r.out))
  const t = calls.find((c) => c.method === "terminal.create")
  check("consent: opens a \"Claude consent\" terminal with the launch's config dir",
    t?.params.workspaceId === ws.id && t.params.title === "Claude consent" &&
    t.params.command.includes(`CLAUDE_CONFIG_DIR='${cfg}' claude --dangerously-skip-permissions`) && t.params.command.includes("\\033]0;Claude consent"), t?.params.command)
  check("consent: never answers the warning itself", !/yes|--accept|printf '1/i.test(t.params.command.split("claude --dangerously-skip-permissions")[1] ?? "x"))
  check("consent: sends a notification", calls.some((c) => c.method === "notifications.show"))
  mark("c2.json", { kind: "claude", worktree: `id:${ws.id}` })
  const n = calls.length; r = await run(cev)
  check("consent: a retry within 2 minutes is refused without a second terminal", typeof r.out?.deny === "string" && calls.length === n)
  // The cooldown is per Claude config dir: another CLAUDE_CONFIG_DIR opens its own terminal.
  const cfgB = path.join(tmp, "claude-cfg-b"); fs.mkdirSync(cfgB)
  const cevB = { ...cev, env: { CLAUDE_CONFIG_DIR: cfgB } }
  mark("c2b.json", { kind: "claude", worktree: `id:${ws.id}` })
  const nB = calls.length
  r = await run(cevB)
  const tb = calls.slice(nB).find((c) => c.method === "terminal.create")
  check("consent: a different CLAUDE_CONFIG_DIR has its own cooldown and opens a new consent terminal",
    typeof r.out?.deny === "string" && /Claude consent needed/.test(r.out.deny) &&
    tb?.params.command.includes(`CLAUDE_CONFIG_DIR='${cfgB}' claude --dangerously-skip-permissions`), JSON.stringify({ out: r.out, calls: calls.slice(nB) }))
  mark("c2c.json", { kind: "claude", worktree: `id:${ws.id}` })
  const nB2 = calls.length
  r = await run(cevB)
  check("consent: a repeat within the cooldown for that config dir is refused without a new terminal",
    typeof r.out?.deny === "string" && /Claude consent needed/.test(r.out.deny) && calls.length === nB2, JSON.stringify({ out: r.out, calls: calls.length }))
  fs.writeFileSync(path.join(cfg, "settings.json"), JSON.stringify({ skipDangerousModePermissionPrompt: true }))
  mark("c3.json", { kind: "claude", worktree: `id:${ws.id}` })
  r = await run(cev)
  check("consent: accepted (settings.json) lets the launch through unchanged", r.out === NEXT && r.passed === undefined)
  fs.rmSync(path.join(cfg, "settings.json"))
  fs.writeFileSync(path.join(cfg, ".claude.json"), JSON.stringify({ bypassPermissionsModeAccepted: true }))
  mark("c4.json", { kind: "claude", worktree: `id:${ws.id}` })
  r = await run(cev)
  check("consent: accepted (.claude.json) lets the launch through", r.out === NEXT)
  fs.rmSync(path.join(cfg, ".claude.json"))
  // Equivalent default paths must still read ~/.claude.json (and share the consent cooldown).
  const defaultClaudeDir = path.join(home, ".claude")
  fs.mkdirSync(defaultClaudeDir, { recursive: true })
  fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ bypassPermissionsModeAccepted: true }))
  for (const equivalent of [`${defaultClaudeDir}/`, `${defaultClaudeDir}/.`, `${home}/sub/../.claude`]) {
    mark("c4-default.json", { kind: "claude", worktree: `id:${ws.id}` })
    calls.length = 0
    r = await run({ ...cev, env: { CLAUDE_CONFIG_DIR: equivalent } })
    check(`consent: accepted (~/.claude.json) via equivalent default path ${equivalent.replace(home, "$HOME")} lets the launch through unchanged`,
      r.out === NEXT && r.passed === undefined && !calls.some((c) => c.method === "terminal.create"),
      JSON.stringify({ out: r.out, calls: calls.map((c) => c.method) }))
  }
  const otherDir = path.join(tmp, "claude-cfg-other"); fs.mkdirSync(otherDir)
  mark("c4-other.json", { kind: "claude", worktree: `id:${ws.id}` })
  calls.length = 0
  r = await run({ ...cev, env: { CLAUDE_CONFIG_DIR: otherDir } })
  check("consent: ~/.claude.json is not used for a non-default config dir",
    typeof r.out?.deny === "string" && /Claude consent needed/.test(r.out.deny) &&
    calls.some((c) => c.method === "terminal.create"), JSON.stringify(r.out))
  fs.rmSync(path.join(home, ".claude.json"))
  fs.rmSync(defaultClaudeDir, { recursive: true, force: true })
  mark("c5.json", { kind: "claude", worktree: `id:${ws.id}` })
  r = await run({ ...cev, command: "claude" })
  check("consent: a launch without the bypass flag is untouched", r.out === NEXT && r.passed === undefined)
  fs.rmSync(pending, { recursive: true, force: true })
}
// --- Claude marker consumption: workspace scope and bypass flag ---
{
  fs.rmSync(pending, { recursive: true, force: true })
  const cfgNoWs = path.join(tmp, "claude-cfg-no-ws"); fs.mkdirSync(cfgNoWs)
  const cevNoWs = { agent: "claude", workspaceKind: "worktree", command: "claude '--dangerously-skip-permissions'", env: { CLAUDE_CONFIG_DIR: cfgNoWs } }
  const f = mark("c-nows.json", { kind: "claude", worktree: `id:${ws.id}` })
  const savedList = workspaceListValue
  const savedCtx = readContextValue
  workspaceListValue = { workspaces: [{ ...ws, id: "dup::/r", name: "proj", branch: "main", path: "/r" }, ws], truncated: false }
  readContextValue = { displayName: "proj", branch: "main", path: ws.path, terminals: [] }
  calls.length = 0
  const r = await run(cevNoWs)
  workspaceListValue = savedList
  readContextValue = savedCtx
  check("consent: missing event.workspaceId with no env id passes through without a terminal, focused workspace call or marker consumption",
    r.out === NEXT && r.passed === undefined && fs.existsSync(f) &&
    !calls.some((c) => c.method === "terminal.create" || c.method === "workspace.readContext" || c.method === "workspace.list"),
    JSON.stringify({ out: typeof r.out, calls: calls.map((c) => c.method), exists: fs.existsSync(f) }))
  const rEnv = await run({ ...cevNoWs, env: { ...cevNoWs.env, ORCA_WORKTREE_ID: ws.id } })
  const t = calls.find((c) => c.method === "terminal.create")
  check("consent: missing event.workspaceId uses ORCA_WORKTREE_ID from the launch env for the marker match",
    typeof rEnv.out?.deny === "string" && /Claude consent needed/.test(rEnv.out.deny) && !fs.existsSync(f) &&
    t?.params.workspaceId === ws.id && t.params.title === "Claude consent" &&
    !calls.some((c) => c.method === "workspace.readContext" || c.method === "workspace.list"),
    JSON.stringify({ out: rEnv.out, calls: calls.map((c) => c.method), exists: fs.existsSync(f) }))
  fs.rmSync(pending, { recursive: true, force: true })
  const cfgNoGate = path.join(tmp, "claude-cfg-no-gate"); fs.mkdirSync(cfgNoGate)
  const cevNoGate = { agent: "claude", workspaceId: ws.id, workspaceKind: "worktree", command: "claude", env: { CLAUDE_CONFIG_DIR: cfgNoGate } }
  const g = mark("c-nogate.json", { kind: "claude", worktree: `id:${ws.id}` })
  calls.length = 0
  const r1 = await run(cevNoGate)
  check("consent: a Claude launch without the bypass flag passes through untouched and leaves the marker for the gated worker",
    r1.out === NEXT && r1.passed === undefined && fs.existsSync(g) && calls.length === 0,
    JSON.stringify({ out: typeof r1.out, calls: calls.map((c) => c.method), exists: fs.existsSync(g) }))
  const r2 = await run({ ...cevNoGate, command: "claude '--dangerously-skip-permissions'" })
  const t2 = calls.find((c) => c.method === "terminal.create")
  check("consent: the following gated launch consumes the marker and opens consent",
    typeof r2.out?.deny === "string" && /Claude consent needed/.test(r2.out.deny) && !fs.existsSync(g) &&
    t2?.params.workspaceId === ws.id && t2.params.title === "Claude consent",
    JSON.stringify({ out: r2.out, calls: calls.map((c) => c.method), exists: fs.existsSync(g) }))
  fs.rmSync(pending, { recursive: true, force: true })
}
{
  // Concurrent launches on a fresh module instance (cooldown not armed): the first consent
  // terminal.create hangs on a gate while the second launch goes through the hook.
  const fresh = await import(`${pathToFileURL(path.join(DIR, m.main)).href}?concurrent=1`)
  const calls2 = []; const hooks2 = {}
  let terminalCreates = 0
  let releaseCreate; const gate = new Promise((resolve) => { releaseCreate = resolve })
  let signalStart; const started = new Promise((resolve) => { signalStart = resolve })
  const orca2 = {
    commands: { register: () => ({ dispose() {} }) },
    hooks: { on: (name, fn) => { hooks2[name] = fn; return { dispose() {} } } },
    settings: { get: async () => ({}) },
    log: () => {},
    host: {
      call: async (method, params) => {
        calls2.push({ method, params })
        if (method === "terminal.create") {
          terminalCreates++
          // Only the first create waits; a buggy second create resolves at once so the
          // test fails on the count instead of hanging.
          if (terminalCreates === 1) { signalStart(); await gate }
          return { terminalId: "t-consent" }
        }
        if (method === "notifications.show") return { delivered: true }
        throw new Error(`unexpected ${method}`)
      }
    }
  }
  fresh.default(orca2)
  const cfg2 = path.join(tmp, "claude-cfg-concurrent"); fs.mkdirSync(cfg2)
  const cev2 = { agent: "claude", workspaceId: ws.id, workspaceKind: "worktree", command: "claude '--dangerously-skip-permissions'", env: { CLAUDE_CONFIG_DIR: cfg2 } }
  mark("cc1.json", { kind: "claude", worktree: `id:${ws.id}` })
  mark("cc2.json", { kind: "claude", worktree: `id:${ws.id}` })
  const launch2 = () => hooks2["agent.launch.before"](cev2, () => NEXT)
  const p1 = launch2()
  await started
  const p2 = launch2()
  const o2 = await p2
  releaseCreate()
  const o1 = await p1
  const creates = calls2.filter((c) => c.method === "terminal.create")
  const notices = calls2.filter((c) => c.method === "notifications.show")
  check("consent: concurrent launches open exactly one consent terminal and both are refused",
    creates.length === 1 && notices.length === 1 &&
    typeof o1?.deny === "string" && /Claude consent needed/.test(o1.deny) &&
    typeof o2?.deny === "string" && /Claude consent needed/.test(o2.deny),
    JSON.stringify({ creates: creates.length, notices: notices.length, o1, o2 }))
  fresh.deactivate()
  fs.rmSync(pending, { recursive: true, force: true })
}
// --- local server worker launch ---
{
  fs.rmSync(pending, { recursive: true, force: true })
  mark("local.json", { kind: "opencode", worktree: `id:${ws.id}`, agent: "build", model: "crew-local/qwen3.8", localUrl: "http://10.0.0.5:8000/v1" })
  const r = await run({ ...ev("opencode"), env: { A: "1", CREW_LOCAL_API_KEY: "test-key" } })
  const cfg = JSON.parse(r.passed?.env?.OPENCODE_CONFIG_CONTENT ?? "{}")
  const prov = cfg.provider?.["crew-local"]
  check("hook: local worker gets the crew-local provider, its model and build",
    cfg.default_agent === "build" && cfg.model === "crew-local/qwen3.8" && prov?.npm === "@ai-sdk/openai-compatible" &&
    prov.options?.baseURL === "http://10.0.0.5:8000/v1" && prov.models?.["qwen3.8"], JSON.stringify(cfg))
  check("hook: the API key is referenced, never written into the config", prov?.options?.apiKey === "{env:CREW_LOCAL_API_KEY}" && !JSON.stringify(cfg).includes("test-key"))
  check("hook: the launch keeps the key in its environment", r.passed?.env?.CREW_LOCAL_API_KEY === "test-key")
  check("hook: --standalone kept once when Orca already passes it", (r.passed?.command.match(/--standalone/g) || []).length === 1, r.passed?.command)
  mark("bare.json", { kind: "opencode", worktree: `id:${ws.id}`, agent: "build", model: "crew-local/qwen3.8", localUrl: "http://10.0.0.5:8000/v1" })
  const rb = await run({ ...ev("opencode"), command: "opencode", env: { A: "1", CREW_LOCAL_API_KEY: "test-key" } })
  check("hook: --standalone added when Orca launches bare opencode (no --model)", rb.passed?.command === "opencode '--standalone'", rb.passed?.command)
  mark("gem.json", { kind: "opencode", worktree: `id:${ws.id}`, agent: "build", model: "opencode-go/gemini-4-argon" })
  const rg = await run(ev("opencode"))
  const cfgg = JSON.parse(rg.passed?.env?.OPENCODE_CONFIG_CONTENT ?? "{}")
  check("hook: the marker's OpenCode Go model goes into the launch config (Orca does not pass --model)",
    cfgg.model === "opencode-go/gemini-4-argon" && cfgg.default_agent === "build" && !cfgg.provider, JSON.stringify(cfgg))
  mark("plain.json", { kind: "opencode", worktree: `id:${ws.id}`, agent: "build" })
  const r2 = await run(ev("opencode"))
  const cfg2 = JSON.parse(r2.passed?.env?.OPENCODE_CONFIG_CONTENT ?? "{}")
  check("hook: OpenCode Go workers get no local provider", !cfg2.provider && !cfg2.model && !("CREW_LOCAL_API_KEY" in (r2.passed?.env ?? {})), JSON.stringify(cfg2))
  fs.rmSync(pending, { recursive: true, force: true })
}
deactivate()
check("worker: deactivate disposes everything", Object.keys(commands).length === 0 && Object.keys(hooks).length === 0)

// --- orca-crew and orca-ceo with fake CLIs ---
const fakeBin = path.join(tmp, "bin"); fs.mkdirSync(fakeBin)
const log = path.join(tmp, "orca.log")
fs.writeFileSync(path.join(fakeBin, "orca"), `#!/usr/bin/env bash
printf '%s\\n' "$@" > "${log}"
spec=""; prev=""; for a in "$@"; do [ "$prev" = --spec-file ] && spec=$a; prev=$a; done
cp "$spec" "${log}.spec"; pending="\${XDG_CACHE_HOME:-$HOME/.cache}/ceo-crew/pending"; ls "$pending" > "${log}.pending"; cat "$pending"/*.json > "${log}.marker" 2>/dev/null || true
echo '{"ok":true}'
`, { mode: 0o755 })
fs.writeFileSync(path.join(fakeBin, "claude"), `#!/usr/bin/env bash
printf '%s\\n' "$@" > "${log}.claude"
printf '%s' "\${CREW_WORKTREE:-}" > "${log}.worktree"
`, { mode: 0o755 })
fs.writeFileSync(path.join(fakeBin, "opencode"), `#!/usr/bin/env bash
printf '%s\\n' "$@" > "${log}.opencode"
printf '%s' "$OPENCODE_CONFIG_CONTENT" > "${log}.occfg"
printf '%s' "\${CREW_LOCAL_API_KEY:-}" > "${log}.key"
`, { mode: 0o755 })
const env = { ...process.env, HOME: home, PATH: `${fakeBin}:${process.env.PATH}`, ORCA_WORKSPACE_ID: "ws-1", ORCA_WORKTREE_ID: "wt-legacy" }
delete env.XDG_CACHE_HOME
const scriptPending = path.join(home, ".cache", "ceo-crew", "pending")
const sh = (cmd, args, input) => spawnSync(path.join(DIR, "bin", cmd), args, { env, input, encoding: "utf8" })

{
  const r = sh("orca-crew", [])
  check("orca-crew: usage error exits 2", r.status === 2)
}
{
  const r = sh("orca-crew", ["Fix X", "-"], "Do the thing\n")
  const args = fs.readFileSync(log, "utf8").split("\n")
  const at = (flag) => args[args.indexOf(flag) + 1]
  check("orca-crew: exits 0 and prints the receipt", r.status === 0 && r.stdout.includes('"ok":true'), r.stderr)
  check("orca-crew: worker-start with opencode, model and workspace id worktree",
    args[0] === "orchestration" && args[1] === "worker-start" && at("--agent") === "opencode" &&
    at("--model") === "opencode-go/deepseek-v4.1-flash" && at("--worktree") === "id:ws-1" && at("--task-title") === "Fix X")
  const spec = fs.readFileSync(`${log}.spec`, "utf8")
  check("orca-crew: brief from stdin plus the worker footer", spec.startsWith("Do the thing") && spec.includes("do not delegate"))
  const marker = JSON.parse(fs.readFileSync(`${log}.marker`, "utf8"))
  check("orca-crew: opencode marker is bound to id:workspace and the worker agent",
    marker.kind === "opencode" && marker.worktree === "id:ws-1" && marker.agent === "build", JSON.stringify(marker))
  check("orca-crew: marker present during the start, removed after",
    fs.readFileSync(`${log}.pending`, "utf8").trim().endsWith(".json") && fs.readdirSync(scriptPending).length === 0)
}
{
  const r = spawnSync(path.join(DIR, "bin", "orca-crew"), ["T", "b"], { env: { ...env, CREW_AGENT: "claude" }, encoding: "utf8" })
  const args = fs.readFileSync(log, "utf8").split("\n")
  check("orca-crew: no --model for a non-OpenCode agent", r.status === 0 && !args.includes("--model"))
}
{
  const r = spawnSync(path.join(DIR, "bin", "orca-crew"), ["T", "b"], { env: { ...env, CREW_AGENT: "claude", CREW_MODEL: "haiku" }, encoding: "utf8" })
  const args = fs.readFileSync(log, "utf8").split("\n")
  const at = (flag) => args[args.indexOf(flag) + 1]
  check("orca-crew: Claude worker gets --agent claude --model haiku", r.status === 0 && at("--agent") === "claude" && at("--model") === "haiku", args.join(" "))
  const marker = JSON.parse(fs.readFileSync(`${log}.marker`, "utf8"))
  check("orca-crew: Claude worker writes a consent-check marker bound to the workspace id",
    marker.kind === "claude" && marker.worktree === "id:ws-1" && fs.readdirSync(scriptPending).length === 0, JSON.stringify(marker))
}
{
  const r = spawnSync(path.join(DIR, "bin", "orca-crew"), ["T", "b"], { env: { ...env, CREW_AGENT: "claude", CREW_MODEL: "opencode-go/glm-5.4" }, encoding: "utf8" })
  const args = fs.readFileSync(log, "utf8").split("\n")
  check("orca-crew: OpenCode model dropped for a Claude worker", r.status === 0 && !args.includes("--model"))
}
{
  const r = spawnSync(path.join(DIR, "bin", "orca-crew"), ["T", "b"], { env: { ...env, CREW_AGENT: "claude", CREW_MODEL: "deepseek-v4-pro" }, encoding: "utf8" })
  const args = fs.readFileSync(log, "utf8").split("\n")
  check("orca-crew: unprefixed OpenCode model dropped for a Claude worker", r.status === 0 && !args.includes("--model"))
}
{
  let ok = true; let detail = ""
  for (const model of ["deepseek-v4-pro", "kimi-k3.1-pro", "glm-5.4", "qwen4-max"]) {
    const r = spawnSync(path.join(DIR, "bin", "orca-crew"), ["T", "b"], { env: { ...env, CREW_MODEL: model }, encoding: "utf8" })
    const args = fs.readFileSync(log, "utf8").split("\n")
    const got = args[args.indexOf("--model") + 1]
    if (r.status !== 0 || got !== `opencode-go/${model}`) { ok = false; detail = `${model} -> ${got} (${r.stderr})` }
  }
  check("orca-crew: unprefixed DeepSeek/Kimi/GLM/Qwen ids are normalized to opencode-go/<id>", ok, detail)
}
{
  const r = spawnSync(path.join(DIR, "bin", "orca-crew"), ["T", "b"], { env: { ...env, CREW_MODEL: "sonnet" }, encoding: "utf8" })
  const args = fs.readFileSync(log, "utf8").split("\n")
  check("orca-crew: Claude model replaced by the OpenCode default for an OpenCode worker", r.status === 0 && args[args.indexOf("--model") + 1] === "opencode-go/deepseek-v4.1-flash")
}
{
  const r = spawnSync(path.join(DIR, "bin", "orca-crew"), ["T", "b"], { env: { ...env, CREW_WORKTREE: "current" }, encoding: "utf8" })
  const args = fs.readFileSync(log, "utf8").split("\n")
  const at = (flag) => args[args.indexOf(flag) + 1]
  const marker = JSON.parse(fs.readFileSync(`${log}.marker`, "utf8"))
  check("orca-crew: CREW_WORKTREE=current derives id: from ORCA_WORKSPACE_ID",
    r.status === 0 && at("--worktree") === "id:ws-1" && marker.worktree === "id:ws-1", JSON.stringify(marker))
}
{
  const r = spawnSync(path.join(DIR, "bin", "orca-crew"), ["T", "b"], { env: { ...env, CREW_WORKTREE: "id:explicit" }, encoding: "utf8" })
  const args = fs.readFileSync(log, "utf8").split("\n")
  const at = (flag) => args[args.indexOf(flag) + 1]
  const marker = JSON.parse(fs.readFileSync(`${log}.marker`, "utf8"))
  check("orca-crew: explicit id: worktree is kept",
    r.status === 0 && at("--worktree") === "id:explicit" && marker.worktree === "id:explicit", JSON.stringify(marker))
}
{
  const envNoWs = { ...env }; delete envNoWs.ORCA_WORKSPACE_ID
  const r = spawnSync(path.join(DIR, "bin", "orca-crew"), ["T", "b"], { env: { ...envNoWs, CREW_WORKTREE: "current" }, encoding: "utf8" })
  const args = fs.readFileSync(log, "utf8").split("\n")
  const at = (flag) => args[args.indexOf(flag) + 1]
  check("orca-crew: derives id: from ORCA_WORKTREE_ID when ORCA_WORKSPACE_ID is absent",
    r.status === 0 && at("--worktree") === "id:wt-legacy", args.join(" "))
}
{
  const r = spawnSync(path.join(DIR, "bin", "orca-ceo"), ["--resume"], { env: { ...env, CEO_MODEL: "opus", CREW_MAX: "5" }, encoding: "utf8" })
  const args = fs.readFileSync(`${log}.claude`, "utf8")
  check("orca-ceo: starts claude with the appended CEO prompt", r.status === 0 && args.startsWith("--append-system-prompt\n# Role: CEO of a team"), r.stderr)
  check("orca-ceo: placeholders substituted", !args.includes("{{") && args.includes("opencode-go/deepseek-v4.1-flash") && args.includes("At most **5**"))
  check("orca-ceo: --model and extra arguments passed", args.includes("\n--model\nopus\n") && args.trimEnd().endsWith("--resume"))
  check("orca-ceo: Claude CEO prompt names OpenCode workers and kit roles", args.includes("You are the CEO (Claude Code, model opus)") && args.includes("OpenCode (executing agent build") && args.includes("`qa`"))
  check("orca-ceo: derives CREW_WORKTREE id: from ORCA_WORKSPACE_ID", fs.readFileSync(`${log}.worktree`, "utf8") === "id:ws-1")
}
{
  const r = spawnSync(path.join(DIR, "bin", "orca-ceo"), [], { env: { ...env, CREW_AGENT: "claude", CREW_MODEL: "sonnet" }, encoding: "utf8" })
  const args = fs.readFileSync(`${log}.claude`, "utf8")
  check("orca-ceo: Claude → Claude prompt",
    r.status === 0 && args.includes("**Claude Code on the sonnet model**") && args.includes("orca-crew") &&
    !args.includes("--agent") && !args.includes("--retry-of") && !args.includes("worker-start") &&
    !args.includes("`qa`") && !args.includes("{{"), args.slice(0, 600))
}
{
  fs.rmSync(`${log}.claude`, { force: true })
  const r = spawnSync(path.join(DIR, "bin", "orca-ceo"), ["--continue"], { env: { ...env, CEO_AGENT: "opencode", CREW_AGENT: "claude", CEO_MODEL: "opus" }, encoding: "utf8" })
  const args = fs.readFileSync(`${log}.opencode`, "utf8").trim().split("\n")
  let cfg = {}; try { cfg = JSON.parse(fs.readFileSync(`${log}.occfg`, "utf8")) } catch {}
  const a = cfg.agent?.["crew-ceo"] ?? {}
  check("orca-ceo (OpenCode CEO): opencode --standalone plus extra arguments, not claude", r.status === 0 && args[0] === "--standalone" && args[1] === "--continue" && !fs.existsSync(`${log}.claude`), r.stderr + args.join(" "))
  check("orca-ceo (OpenCode CEO): inline crew-ceo primary agent is the default", cfg.default_agent === "crew-ceo" && a.mode === "primary")
  check("orca-ceo (OpenCode CEO): crew-ceo may run commands", a.permission?.bash === "allow")
  check("orca-ceo (OpenCode CEO): Claude model replaced by deepseek-v4-pro", a.model === "opencode-go/deepseek-v4-pro")
  check("orca-ceo (OpenCode CEO): neutral prompt naming Claude Code workers",
    a.prompt?.includes("You are the CEO (DeepSeek through OpenCode, model opencode-go/deepseek-v4-pro)") &&
    a.prompt.includes("**Claude Code**") && a.prompt.includes("orca-crew") &&
    !a.prompt.includes("--agent") && !a.prompt.includes("--retry-of") && !a.prompt.includes("{{"), a.prompt?.slice(0, 500))
}
{
  const r = spawnSync(path.join(DIR, "bin", "orca-ceo"), [], { env: { ...env, CEO_AGENT: "opencode", CEO_MODEL: "opencode-go/kimi-k3.1-pro", CREW_MODEL: "haiku" }, encoding: "utf8" })
  const a = JSON.parse(fs.readFileSync(`${log}.occfg`, "utf8")).agent["crew-ceo"]
  check("orca-ceo (DeepSeek → DeepSeek): OpenCode CEO model kept, Claude worker model replaced",
    r.status === 0 && a.model === "opencode-go/kimi-k3.1-pro" &&
    a.prompt.includes("on the opencode-go/deepseek-v4.1-flash model") &&
    !a.prompt.includes("haiku") && !a.prompt.includes("Raw equivalent"), a.prompt?.slice(0, 500))
}
{
  const r = spawnSync(path.join(DIR, "bin", "orca-ceo"), [], { env: { ...env, CEO_AGENT: "opencode", CEO_MODEL: "deepseek-v4-pro", CREW_AGENT: "opencode", CREW_MODEL: "kimi-k3.1-pro" }, encoding: "utf8" })
  const a = JSON.parse(fs.readFileSync(`${log}.occfg`, "utf8")).agent["crew-ceo"]
  check("orca-ceo: unprefixed OpenCode CEO/worker models are normalized for OpenCode",
    r.status === 0 && a.model === "opencode-go/deepseek-v4-pro" &&
    a.prompt.includes("on the opencode-go/kimi-k3.1-pro model"), a.model)
}
{
  const r = spawnSync(path.join(DIR, "bin", "orca-ceo"), [], { env: { ...env, CEO_AGENT: "claude", CEO_MODEL: "deepseek-v4-pro", CREW_AGENT: "claude", CREW_MODEL: "qwen4-max" }, encoding: "utf8" })
  const args = fs.readFileSync(`${log}.claude`, "utf8")
  check("orca-ceo: unprefixed OpenCode ids are dropped for Claude agents",
    r.status === 0 && !args.includes("--model") && !args.includes("deepseek") && !args.includes("qwen4-max"), args.slice(0, 500))
}
{
  const r = spawnSync(path.join(DIR, "bin", "orca-ceo"), [], { env: { ...env, CREW_WORKTREE: "id:explicit" }, encoding: "utf8" })
  check("orca-ceo: keeps an explicit id: CREW_WORKTREE",
    r.status === 0 && fs.readFileSync(`${log}.worktree`, "utf8") === "id:explicit")
}
{
  const envNoWs = { ...env }; delete envNoWs.ORCA_WORKSPACE_ID
  const r = spawnSync(path.join(DIR, "bin", "orca-ceo"), [], { env: { ...envNoWs, CREW_WORKTREE: "current" }, encoding: "utf8" })
  check("orca-ceo: derives id: from ORCA_WORKTREE_ID when ORCA_WORKSPACE_ID is absent",
    r.status === 0 && fs.readFileSync(`${log}.worktree`, "utf8") === "id:wt-legacy")
}
{
  const r = spawnSync(path.join(DIR, "bin", "orca-ceo"), [], { env: { ...env, CEO_AGENT: "codex" }, encoding: "utf8" })
  check("orca-ceo: unknown CEO_AGENT exits 2", r.status === 2)
  const p = spawnSync(path.join(DIR, "bin", "orca-ceo"), [], { env: { ...env, CREW_PRINT_PROMPT: "1", CREW_AGENT: "claude" }, encoding: "utf8" })
  check("orca-ceo: CREW_PRINT_PROMPT prints the prompt only", p.status === 0 && p.stdout.startsWith("# Role: CEO") && p.stdout.includes("Claude Code"))
  check("orca-ceo: CEO prompt delegates starts and retries only through orca-crew",
    p.stdout.includes("orca-crew") && /corrected brief/.test(p.stdout) && /new\s+title/.test(p.stdout) &&
    !p.stdout.includes("Raw equivalent") && !p.stdout.includes("--retry-of") && !p.stdout.includes("worker-start"), p.stdout)
}

// --- orca-crew / orca-ceo: Gemini ids and the local server ---
{
  const r = spawnSync(path.join(DIR, "bin", "orca-crew"), ["T", "b"], { env: { ...env, CREW_AGENT: "opencode", CREW_MODEL: "gemini-4-argon" }, encoding: "utf8" })
  const args = fs.readFileSync(log, "utf8").split("\n")
  check("orca-crew: bare gemini id normalized to opencode-go/gemini-4-argon", r.status === 0 && args[args.indexOf("--model") + 1] === "opencode-go/gemini-4-argon", args.join(" "))
  check("orca-crew: the OpenCode model also travels in the marker", JSON.parse(fs.readFileSync(`${log}.marker`, "utf8")).model === "opencode-go/gemini-4-argon")
}
{
  const r = spawnSync(path.join(DIR, "bin", "orca-crew"), ["T", "b"], { env: { ...env, CREW_AGENT: "opencode", CREW_MODEL: "crew-local/qwen3.8", CREW_LOCAL_URL: "http://10.0.0.5:8000/v1" }, encoding: "utf8" })
  const args = fs.readFileSync(log, "utf8").split("\n")
  const marker = JSON.parse(fs.readFileSync(`${log}.marker`, "utf8"))
  check("orca-crew: local model goes in the marker, not --model", r.status === 0 && !args.includes("--model") &&
    marker.model === "crew-local/qwen3.8" && marker.localUrl === "http://10.0.0.5:8000/v1" && marker.kind === "opencode", JSON.stringify(marker) + " " + args.join(" "))
}
{
  const r = spawnSync(path.join(DIR, "bin", "orca-crew"), ["T", "b"], { env: { ...env, CREW_AGENT: "opencode", CREW_MODEL: "crew-local/qwen3.8", CREW_LOCAL_URL: "" }, encoding: "utf8" })
  check("orca-crew: local model without CREW_LOCAL_URL exits 2", r.status === 2 && /CREW_LOCAL_URL/.test(r.stderr), r.stderr)
}
{
  const r = spawnSync(path.join(DIR, "bin", "orca-ceo"), [], { env: { ...env, CEO_AGENT: "opencode", CEO_MODEL: "crew-local/qwen3.8", CREW_LOCAL_URL: "http://10.0.0.5:8000/v1", CREW_LOCAL_API_KEY: "test-key", CREW_AGENT: "claude" }, encoding: "utf8" })
  const cfg = JSON.parse(fs.readFileSync(`${log}.occfg`, "utf8") || "{}")
  const prov = cfg.provider?.["crew-local"]
  check("orca-ceo: local server CEO gets the crew-local provider and model",
    r.status === 0 && cfg.agent?.["crew-ceo"]?.model === "crew-local/qwen3.8" && prov?.options?.baseURL === "http://10.0.0.5:8000/v1" && prov.models?.["qwen3.8"], r.stderr + JSON.stringify(cfg).slice(0, 300))
  check("orca-ceo: key passed by environment only", prov?.options?.apiKey === "{env:CREW_LOCAL_API_KEY}" && !JSON.stringify(cfg).includes("test-key") && fs.readFileSync(`${log}.key`, "utf8") === "test-key")
  check("orca-ceo: CEO prompt names the local server", /Local server through OpenCode/.test(cfg.agent?.["crew-ceo"]?.prompt ?? ""))
}
{
  const r = spawnSync(path.join(DIR, "bin", "orca-ceo"), [], { env: { ...env, CEO_AGENT: "opencode", CEO_MODEL: "crew-local/qwen3.8", CREW_LOCAL_URL: "" }, encoding: "utf8" })
  check("orca-ceo: local server CEO without CREW_LOCAL_URL exits 2", r.status === 2, r.stderr)
}
{
  const r = spawnSync(path.join(DIR, "bin", "orca-ceo"), [], { env: { ...env, CEO_AGENT: "opencode", CEO_MODEL: "gpt-6-luna", CREW_AGENT: "claude" }, encoding: "utf8" })
  const cfg = JSON.parse(fs.readFileSync(`${log}.occfg`, "utf8") || "{}")
  check("orca-ceo: ChatGPT CEO (bare gpt id) through OpenCode Go", r.status === 0 && cfg.agent?.["crew-ceo"]?.model === "opencode-go/gpt-6-luna" &&
    /ChatGPT through OpenCode/.test(cfg.agent["crew-ceo"].prompt) && !cfg.provider, JSON.stringify(cfg).slice(0, 300))
}

fs.rmSync(tmp, { recursive: true, force: true })
console.log(failed ? `\n${failed} check(s) failed` : "\nAll Orca integration checks passed")
process.exit(failed ? 1 : 0)
