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
check("manifest: two commands", cmdIds.includes("crew.launchCeo") && cmdIds.includes("crew.launchWorker"))
check("manifest: agent.launch.before hook, fails open", m.contributes.hooks.some((h) => h.event === "agent.launch.before" && h.onError === "pass"))
const caps = m.capabilities.map((c) => c.kind)
check("manifest: capabilities", ["workspace:read", "terminal:send", "settings:own"].every((k) => caps.includes(k)))
const setting = (k) => m.contributes.settings.find((s) => s.key === k)
check("manifest: DeepSeek V4.1 Flash is the default worker model", setting("workerModel")?.default === "opencode-go/deepseek-v4.1-flash")
check("manifest: default worker agent is build", setting("workerAgent")?.default === "build")

// --- worker (fake host) ---
const home = path.join(tmp, "home"); fs.mkdirSync(home)
process.env.HOME = home
const pending = path.join(home, ".cache", "ceo-crew", "pending")
const { default: activate, deactivate } = await import(pathToFileURL(path.join(DIR, m.main)).href)
const commands = {}; const hooks = {}; const calls = []
const ws = { id: "repo::/p", kind: "worktree", name: "proj", path: "/p", branch: "main", hostId: "local" }
const orca = {
  commands: { register: (id, fn) => { commands[id] = fn; return { dispose() { delete commands[id] } } } },
  hooks: { on: (name, fn) => { hooks[name] = fn; return { dispose() { delete hooks[name] } } } },
  settings: { get: async () => ({}) },
  log: () => {},
  host: {
    call: async (method, params) => {
      calls.push({ method, params })
      if (method === "workspace.readContext") return { branch: "main", displayName: "proj", terminals: [] }
      if (method === "workspace.list") return { workspaces: [{ ...ws, id: "other::/q", name: "other" }, ws], truncated: false }
      if (method === "terminal.create") return { terminalId: "t1" }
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
  const f = mark("1.json", { worktree: "id:repo::/p", agent: "build" })
  const { out, passed } = await run(ev("claude"))
  check("hook: another agent is untouched and keeps the marker", out === NEXT && passed === undefined && fs.existsSync(f))
  const r = await run(ev("opencode"))
  const cfg = JSON.parse(r.passed?.env?.OPENCODE_CONFIG_CONTENT ?? "{}")
  check("hook: marked OpenCode launch runs as build", cfg.default_agent === "build" && r.passed.env.A === "1" && r.passed.command === "opencode '--standalone'", JSON.stringify(r.passed))
  check("hook: marker consumed", !fs.existsSync(f))
}
{
  const f = mark("2.json", { worktree: "id:elsewhere::/x", agent: "build" })
  const { passed } = await run(ev("opencode"))
  check("hook: marker for another workspace is not used", passed === undefined && fs.existsSync(f))
  fs.unlinkSync(f)
}
{
  const f = mark("3.json", { worktree: "current", agent: "build" }, 10 * 60_000)
  const { passed } = await run(ev("opencode"))
  check("hook: stale marker ignored and removed", passed === undefined && !fs.existsSync(f))
}
deactivate()
check("worker: deactivate disposes everything", Object.keys(commands).length === 0 && Object.keys(hooks).length === 0)

// --- orca-crew and orca-ceo with fake CLIs ---
const fakeBin = path.join(tmp, "bin"); fs.mkdirSync(fakeBin)
const log = path.join(tmp, "orca.log")
fs.writeFileSync(path.join(fakeBin, "orca"), `#!/usr/bin/env bash
printf '%s\\n' "$@" > "${log}"
spec=""; prev=""; for a in "$@"; do [ "$prev" = --spec-file ] && spec=$a; prev=$a; done
cp "$spec" "${log}.spec"; ls "$HOME/.cache/ceo-crew/pending" > "${log}.pending"
echo '{"ok":true}'
`, { mode: 0o755 })
fs.writeFileSync(path.join(fakeBin, "claude"), `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${log}.claude"\n`, { mode: 0o755 })
fs.writeFileSync(path.join(fakeBin, "opencode"), "#!/usr/bin/env bash\n", { mode: 0o755 })
const env = { ...process.env, HOME: home, PATH: `${fakeBin}:${process.env.PATH}`, XDG_CACHE_HOME: "" }
delete env.XDG_CACHE_HOME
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
  check("orca-crew: worker-start with opencode, model and current worktree",
    args[0] === "orchestration" && args[1] === "worker-start" && at("--agent") === "opencode" &&
    at("--model") === "opencode-go/deepseek-v4.1-flash" && at("--worktree") === "current" && at("--task-title") === "Fix X")
  const spec = fs.readFileSync(`${log}.spec`, "utf8")
  check("orca-crew: brief from stdin plus the worker footer", spec.startsWith("Do the thing") && spec.includes("do not delegate"))
  check("orca-crew: marker present during the start, removed after", fs.readFileSync(`${log}.pending`, "utf8").trim().endsWith(".json") && fs.readdirSync(pending).length === 0)
}
{
  const r = spawnSync(path.join(DIR, "bin", "orca-crew"), ["T", "b"], { env: { ...env, CREW_AGENT: "claude" }, encoding: "utf8" })
  const args = fs.readFileSync(log, "utf8").split("\n")
  check("orca-crew: no --model for a non-OpenCode agent", r.status === 0 && !args.includes("--model"))
}
{
  const r = spawnSync(path.join(DIR, "bin", "orca-ceo"), ["--resume"], { env: { ...env, CEO_MODEL: "opus", CREW_MAX: "5" }, encoding: "utf8" })
  const args = fs.readFileSync(`${log}.claude`, "utf8")
  check("orca-ceo: starts claude with the appended CEO prompt", r.status === 0 && args.startsWith("--append-system-prompt\n# Role: CEO"), r.stderr)
  check("orca-ceo: placeholders substituted", !args.includes("{{") && args.includes("opencode-go/deepseek-v4.1-flash") && args.includes("At most **5**"))
  check("orca-ceo: --model and extra arguments passed", args.includes("\n--model\nopus\n") && args.trimEnd().endsWith("--resume"))
}

fs.rmSync(tmp, { recursive: true, force: true })
console.log(failed ? `\n${failed} check(s) failed` : "\nAll Orca integration checks passed")
process.exit(failed ? 1 : 0)
