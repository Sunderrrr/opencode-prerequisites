// CEO Crew: opens an Orca terminal that starts the CEO (Claude Code, or OpenCode on DeepSeek,
// Gemini, ChatGPT, Grok... through OpenCode Go; bin/orca-ceo). The CEO then delegates to workers through `orca-crew`
// (`orca orchestration worker-start`).
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { readdir, readFile, stat, unlink } from 'node:fs/promises'
import { execFile } from 'node:child_process'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`

const DEFAULT_OC_CEO = 'opencode-go/deepseek-v4-pro'
const DEFAULT_OC_WORKER = 'opencode-go/deepseek-v4.1-flash'
// OpenCode Go models are provider/model; Claude models (opus, sonnet, claude-opus-5-5...)
// have no "/". Bare DeepSeek/Kimi/GLM/Qwen/Gemini/GPT/Grok/MiniMax/MiMo ids are OpenCode Go too
// and get the provider prefix.
const OC_FAMILY = /^(?:deepseek|kimi|glm|qwen|gemini|gpt|grok|minimax|mimo)/i
const isOcModel = (m) => {
  const v = String(m || '').trim()
  return v.includes('/') || OC_FAMILY.test(v)
}
const normalizeOcModel = (m) => {
  const v = String(m || '').trim()
  if (!v || v.includes('/') || !OC_FAMILY.test(v)) return v
  return `opencode-go/${v}`
}
// AI choices (settings `ceoAi` / `crewAi`, presets): Claude runs as Claude Code; every other AI
// runs as OpenCode on its OpenCode Go model. CEOs get the larger model, workers the cheaper one.
const AIS = {
  claude: { name: 'Claude', agent: 'claude' },
  deepseek: { name: 'DeepSeek', agent: 'opencode', ceo: 'opencode-go/deepseek-v4-pro', worker: 'opencode-go/deepseek-v4.1-flash' },
  gemini: { name: 'Gemini', agent: 'opencode', ceo: 'opencode-go/gemini-4-argon', worker: 'opencode-go/gemini-4-argon' },
  chatgpt: { name: 'ChatGPT', agent: 'opencode', ceo: 'opencode-go/gpt-6-luna', worker: 'opencode-go/gpt-5.6-luna' },
  grok: { name: 'Grok', agent: 'opencode', ceo: 'opencode-go/grok-4.7', worker: 'opencode-go/grok-4.7' },
  kimi: { name: 'Kimi', agent: 'opencode', ceo: 'opencode-go/kimi-k3.1-pro', worker: 'opencode-go/kimi-k3' },
  glm: { name: 'GLM', agent: 'opencode', ceo: 'opencode-go/glm-5.4', worker: 'opencode-go/glm-5.3-flash' },
  qwen: { name: 'Qwen', agent: 'opencode', ceo: 'opencode-go/qwen4-max', worker: 'opencode-go/qwen3.8-flash' },
  // Your own OpenAI-compatible server (settings localUrl / localModel), as OpenCode provider crew-local.
  local: { name: 'Local server', agent: 'opencode', local: true }
}

// Local OpenAI-compatible server (vLLM, llama.cpp, Ollama, LM Studio...): OpenCode provider
// "crew-local", model crew-local/<localModel>. The API key never lives in a config file: it is
// read from the environment or from the kit's secret store (`oc-secrets set CREW_LOCAL_API_KEY`)
// and OpenCode reads it as {env:CREW_LOCAL_API_KEY}.
const LOCAL_PROVIDER = 'crew-local'
const LOCAL_KEY_ENV = 'CREW_LOCAL_API_KEY'
const isLocalModel = (m) => String(m || '').startsWith(LOCAL_PROVIDER + '/')
// Token limits (settings localContext / localOutput) tell OpenCode when to compact; 0 = unset.
const posInt = (v) => { const n = Number(v); return Number.isInteger(n) && n > 0 ? n : 0 }
function localProviderConfig(url, model, context = 0, output = 0) {
  const id = String(model || '').replace(LOCAL_PROVIDER + '/', '')
  const limit = posInt(context) ? { limit: { context: posInt(context), output: posInt(output) || Math.min(posInt(context), 32768) } } : {}
  return {
    [LOCAL_PROVIDER]: {
      npm: '@ai-sdk/openai-compatible',
      name: 'CEO Crew local server',
      options: { baseURL: url, apiKey: `{env:${LOCAL_KEY_ENV}}` },
      models: { [id]: { name: id, ...limit } }
    }
  }
}
// Reads the key for one launch; empty when unset (servers without a key still work).
function readLocalKey(env) {
  if (env?.[LOCAL_KEY_ENV] || process.env[LOCAL_KEY_ENV]) return Promise.resolve(env?.[LOCAL_KEY_ENV] || process.env[LOCAL_KEY_ENV])
  // One short attempt: the whole hook must answer within Orca's 2 s budget.
  const local = join(homedir(), '.local', 'bin', 'oc-secrets')
  return stat(local).then(() => local, () => 'oc-secrets').then((bin) => new Promise((done) => {
    execFile(bin, ['get', LOCAL_KEY_ENV], { timeout: 1200 }, (err, out) => done(err ? '' : String(out).trim()))
  }))
}
// --- Sidebar panel data: workers started by orca-crew (logs of orca-crew-watch) ---
const crewCache = () => join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'ceo-crew')
function orcaCli(args, timeout = 5000) {
  const local = join(homedir(), '.local', 'bin', 'orca')
  return stat(local).then(() => local, () => 'orca').then((bin) => new Promise((done, fail) => {
    // The plugin host runs as Electron-as-Node: the orca CLI (Electron too) must not inherit that.
    const env = { ...process.env }
    for (const k of Object.keys(env)) if (k === 'ELECTRON_RUN_AS_NODE' || k.startsWith('NODE_CHANNEL_')) delete env[k]
    execFile(bin, args, { timeout, env, maxBuffer: 4 << 20 }, (err, out, errOut) => (err ? fail(Object.assign(err, { message: `${err.message.split('\n')[0]}: ${String(out || errOut).slice(0, 300)}` })) : done(String(out))))
  }))
}
const field = (line, key) => (String(line).match(new RegExp(`${key}=(\\S+)`)) || [])[1] || ''
export async function crewStatus(settingsValue, cli = orcaCli, limit = 12, log = () => {}) {
  const dir = join(crewCache(), 'watch')
  let logs = []
  try {
    const names = (await readdir(dir)).filter((n) => n.endsWith('.log'))
    logs = await Promise.all(names.map(async (n) => {
      const file = join(dir, n)
      const [text, st] = await Promise.all([readFile(file, 'utf8'), stat(file)])
      const first = text.split('\n').find((l) => l.includes(' watching ')) || ''
      const m = first.match(/watching "(.*)" \((.*)\)$/) || []
      return { dispatch: n.slice(0, -4), title: m[1] || n.slice(0, -4), model: m[2] === 'default model' ? '' : (m[2] || ''), at: st.mtimeMs }
    }))
  } catch {}
  logs.sort((a, b) => b.at - a.at)
  logs = logs.slice(0, limit)
  let listed = []
  try { listed = JSON.parse(await cli(['orchestration', 'worker-list', '--json'])).result?.workers || [] } catch (e) { log(`panel: worker-list failed: ${e.message}`) }
  const byId = new Map(listed.map((w) => [w.dispatchId, w]))
  let reports = new Map()
  try {
    const msgs = JSON.parse(await cli(['orchestration', 'inbox', '--json'])).result
    for (const m of (Array.isArray(msgs) ? msgs : msgs?.messages || [])) {
      const d = m?.payload?.dispatchId
      if (d && (m.type === 'worker_done' || !reports.has(d))) reports.set(d, String(m.body || m.subject || '').slice(0, 300))
    }
  } catch {}
  const workers = await Promise.all(logs.map(async (l) => {
    const w = byId.get(l.dispatch) || {}
    let activity = ''
    if (w.liveness === 'live') {
      try { activity = field((await cli(['orchestration', 'worker-show', '--dispatch', l.dispatch])).split('\n')[0], 'activity') } catch {}
    }
    const isLocal = isLocalModel(l.model)
    return {
      dispatch: l.dispatch, title: l.title, model: l.model,
      ai: l.model ? (l.model.includes('/') ? aiName('opencode', l.model) : 'Claude') : 'Claude',
      state: w.state || '', liveness: w.liveness || '', activity, terminal: w.terminal || '',
      report: reports.get(l.dispatch) || '', relay: isLocal && / \(relay: local server\)$/.test(l.title), at: l.at
    }
  }))
  // A worker replaced by a relay: say so instead of Orca's "ended its turn" escalation.
  const titles = new Set(workers.map((w) => w.title))
  for (const w of workers) {
    if (!w.relay && titles.has(`${w.title} (relay: local server)`)) w.report = 'OpenCode Go usage limit reached: handed to the local server.'
  }
  let goLimitAt = 0
  try { goLimitAt = Number((await readFile(join(crewCache(), 'go-limit'), 'utf8')).trim()) || 0 } catch {}
  return { workers, goLimitAt, local: { url: settingsValue.localUrl || '', model: settingsValue.localModel || '' } }
}

const AI_BY_PREFIX = [
  [/^deepseek/i, 'DeepSeek'], [/^gemini/i, 'Gemini'], [/^gpt/i, 'ChatGPT'], [/^grok/i, 'Grok'],
  [/^kimi/i, 'Kimi'], [/^glm/i, 'GLM'], [/^qwen/i, 'Qwen'], [/^minimax/i, 'MiniMax'], [/^mimo/i, 'MiMo'],
  [/^claude/i, 'Claude']
]
// Display name of the AI behind an agent and its model ("Gemini", "Claude", "OpenCode"...).
const aiName = (agent, model) => {
  if (agent !== 'opencode') return 'Claude'
  if (isLocalModel(model)) return 'Local server'
  const id = String(model || '').split('/').pop()
  return AI_BY_PREFIX.find(([re]) => re.test(id))?.[1] ?? 'OpenCode'
}
const agentName = (a) => (a === 'opencode' ? 'OpenCode' : 'Claude')

let disposables = []

// orca-crew drops a marker right before `worker-start`; the hook consumes it so that only the
// CEO's worker launches are touched, never the agents you start yourself.
// `kind`: opencode (default, older markers) or claude.
const cacheRoot = process.env.XDG_CACHE_HOME || join(homedir(), '.cache')
const pendingDir = join(cacheRoot, 'ceo-crew', 'pending')
const MAX_AGE_MS = 180_000

async function takePending(workspaceId, kind = 'opencode') {
  let names = []
  try { names = (await readdir(pendingDir)).filter((n) => n.endsWith('.json')).sort() } catch { return null }
  for (const name of names) {
    const file = join(pendingDir, name)
    let age
    try {
      age = Date.now() - (await stat(file)).mtimeMs
    } catch {
      // Stat failure (vanished file, permissions): skip without deleting.
      continue
    }
    // Stale markers are cleaned up, even if partial or unreadable.
    if (age > MAX_AGE_MS) { await unlink(file).catch(() => {}); continue }
    let data
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
      data = parsed
    } catch {
      // A marker being written concurrently can be partial/unreadable; leave it in place
      // for a later attempt instead of deleting a fresh marker.
      continue
    }
    if ((data.kind || 'opencode') !== kind) continue
    const want = String(data.worktree || '')
    // Only a marker bound to the exact workspace id is valid. Legacy non-id markers
    // (worktree "current", a branch...) are ignored, never consumed.
    if (!workspaceId || !want.startsWith('id:') || want.slice(3) !== workspaceId) continue
    try { await unlink(file) } catch { continue }
    return data
  }
  return null
}

// Only event-scoped data identifies the launch workspace. Never fall back to the focused
// workspace: a non-focused launch could consume another workspace's marker.
const eventWorkspaceId = (event) =>
  event.workspaceId || event.env?.ORCA_WORKSPACE_ID || event.env?.ORCA_WORKTREE_ID || null

// Claude Code's Bypass Permissions consent: Orca starts Claude workers with
// --dangerously-skip-permissions, and Claude Code asks once to accept a warning. Without that
// consent the worker is stuck on the menu. The plugin never accepts it itself: it notifies the
// user and opens a terminal where they accept it.
const readJson = async (f) => { try { return JSON.parse(await readFile(f, 'utf8')) } catch { return null } }

async function bypassAccepted(configDir) {
  // Normalize so equivalent default paths ($HOME/.claude/, $HOME/.claude/., paths with ..)
  // still read ~/.claude.json.
  const dir = resolve(configDir)
  const settings = await readJson(join(dir, 'settings.json'))
  if (settings?.skipDangerousModePermissionPrompt === true) return true
  const globals = [join(dir, '.claude.json')]
  if (dir === resolve(join(homedir(), '.claude'))) globals.push(join(homedir(), '.claude.json'))
  for (const f of globals) if ((await readJson(f))?.bypassPermissionsModeAccepted === true) return true
  return false
}

const CONSENT_COOLDOWN_MS = 120_000
// One cooldown/in-flight reservation per normalized Claude config dir: consent is asked per
// directory, so a launch for another dir must not be blocked by this dir's cooldown.
const consentByDir = new Map()

async function askClaudeConsent(orca, workspaceId, configDir, custom) {
  const key = resolve(configDir)
  let state = consentByDir.get(key)
  if (!state) {
    state = { lastAt: 0, inFlight: false }
    consentByDir.set(key, state)
  }
  // Reserve before the first await so concurrent launches for the same dir cannot all pass
  // the cooldown check while a consent terminal is still being created.
  if (state.inFlight || Date.now() - state.lastAt < CONSENT_COOLDOWN_MS) return
  state.inFlight = true
  try {
    const prefix = custom ? `CLAUDE_CONFIG_DIR=${q(key)} ` : ''
    await orca.host.call('terminal.create', {
      workspaceId,
      title: 'Claude consent',
      // The shell rewrites the tab title: set it again (OSC sequence) before starting Claude.
      command:
        `printf '\\033]0;Claude consent\\007'; ` +
        `printf '\\n%s\\n\\n' ${q('CEO Crew: accept the Claude Code warning ("Yes, I accept") to allow Claude workers, then type /exit.')}; ` +
        `${prefix}claude --dangerously-skip-permissions`
    })
    // Only a consent terminal that actually opened starts the cooldown, so a failed
    // terminal.create does not suppress an immediate retry.
    state.lastAt = Date.now()
  } finally {
    state.inFlight = false
  }
  await orca.host.call('notifications.show', {
    title: 'CEO Crew: Claude consent needed',
    body: 'A Claude worker needs your consent (once). Open the "Claude consent" tab in Orca (Bypass Permissions warning), choose "Yes, I accept", then type /exit.'
  }).catch(() => {})
}

async function focusedWorkspace(orca) {
  const ctx = await orca.host.call('workspace.readContext', {})
  if (!ctx) throw new Error('No Orca workspace is focused.')
  const listed = (await orca.host.call('workspace.list', {})) || {}
  const workspaces = Array.isArray(listed.workspaces) ? listed.workspaces : []
  const truncated = Boolean(listed.truncated)
  const ctxId = ctx.id ?? ctx.workspaceId
  let ws = ctxId ? workspaces.find((w) => w.id === ctxId) : undefined
  if (!ws && ctx.path) ws = workspaces.find((w) => w.path === ctx.path)
  if (!ws && ctx.displayName) {
    ws = workspaces.find((w) => w.name === ctx.displayName && (w.branch ?? null) === (ctx.branch || null))
  }
  if (!ws) {
    const label = ctx.displayName || ctxId || ctx.path || 'focused'
    if (truncated) {
      throw new Error(`Workspace "${label}" not found in Orca's truncated workspace list; use a matching workspace id or path.`)
    }
    if (ctx.displayName) ws = workspaces.find((w) => w.name === ctx.displayName)
    if (!ws) throw new Error(`Workspace "${label}" not found.`)
  }
  return ws
}

async function settings(orca) {
  let raw
  try {
    raw = await orca.settings.get()
  } catch (err) {
    orca.log?.(`CEO Crew: settings unavailable (${err?.message || err}); using defaults`)
    raw = {}
  }
  const s = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    ceoAi: typeof s.ceoAi === 'string' && AIS[s.ceoAi] ? s.ceoAi : '',
    crewAi: typeof s.crewAi === 'string' && AIS[s.crewAi] ? s.crewAi : '',
    ceoAgent: s.ceoAgent === 'opencode' ? 'opencode' : 'claude',
    crewAgent: s.crewAgent === 'claude' ? 'claude' : 'opencode',
    workerModel: s.workerModel ?? DEFAULT_OC_WORKER,
    ceoModel: s.ceoModel || '',
    maxWorkers: Number(s.maxWorkers) || 3,
    workerAgent: typeof s.workerAgent === 'string' && s.workerAgent.trim() ? s.workerAgent.trim() : 'build',
    localUrl: typeof s.localUrl === 'string' ? s.localUrl.trim() : '',
    localModel: typeof s.localModel === 'string' ? s.localModel.trim() : '',
    localContext: posInt(s.localContext),
    localOutput: posInt(s.localOutput)
  }
}

// Keeps the configured model when it fits the chosen agent, otherwise that agent's default.
function pickModel(agent, model, ocDefault) {
  const m = String(model || '').trim()
  if (agent === 'opencode') return isOcModel(m) ? normalizeOcModel(m) : ocDefault
  return isOcModel(m) ? '' : m
}

function mergeOpenCodeConfig(raw, agent) {
  let cfg = {}
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) cfg = parsed
    } catch { /* invalid JSON is replaced by a minimal config */ }
  }
  return { ...cfg, default_agent: agent }
}

// An AI choice (setting or preset) overrides the agent and, for OpenCode AIs, the model. The
// configured Claude model is kept for Claude, since Claude has no single default here.
function applyAi(s) {
  const out = { ...s }
  const local = `${LOCAL_PROVIDER}/${s.localModel || 'default'}`
  const ceo = AIS[s.ceoAi]
  if (ceo) { out.ceoAgent = ceo.agent; if (ceo.local) out.ceoModel = local; else if (ceo.ceo) out.ceoModel = ceo.ceo }
  const crew = AIS[s.crewAi]
  if (crew) { out.crewAgent = crew.agent; if (crew.local) out.workerModel = local; else if (crew.worker) out.workerModel = crew.worker }
  if ((ceo?.local || crew?.local) && !s.localUrl) {
    throw new Error('Local server: set its address in Settings > Plugins > CEO Crew (localUrl, e.g. http://192.168.1.20:8000/v1).')
  }
  return out
}

async function launchCeo(orca, override = {}) {
  const ws = await focusedWorkspace(orca)
  const s = applyAi({ ...(await settings(orca)), ...override })
  const ceoModel = pickModel(s.ceoAgent, s.ceoModel, DEFAULT_OC_CEO)
  const workerModel = pickModel(s.crewAgent, s.workerModel, DEFAULT_OC_WORKER)
  const env = {
    CREW_WORKTREE: 'id:' + ws.id,
    CEO_AGENT: s.ceoAgent,
    CEO_MODEL: ceoModel,
    CREW_AGENT: s.crewAgent,
    CREW_MODEL: workerModel,
    CREW_WORKER_AGENT: s.workerAgent,
    CREW_MAX: s.maxWorkers,
    CREW_LOCAL_URL: s.localUrl,
    CREW_LOCAL_MODEL: s.localModel,
    CREW_LOCAL_CONTEXT: String(s.localContext || ''),
    CREW_LOCAL_OUTPUT: String(s.localOutput || '')
  }
  const command =
    Object.entries(env).map(([k, v]) => `${k}=${q(v)}`).join(' ') + ' ' + q(join(root, 'bin', 'orca-ceo'))
  const ceoAiName = aiName(s.ceoAgent, ceoModel)
  const crewAiName = aiName(s.crewAgent, workerModel)
  const label = `${ceoAiName} → ${crewAiName}`
  const { terminalId } = await orca.host.call('terminal.create', {
    workspaceId: ws.id,
    title: `CEO ${label}`,
    command
  })
  const crewDesc = `${crewAiName} (${agentName(s.crewAgent)}${workerModel ? ', ' + workerModel : ''})`
  orca.log(`CEO ${label} started in ${ws.name} (${terminalId}), CEO ${ceoModel || 'default'}, workers ${crewDesc}`)
  return `CEO ${ceoAiName}${ceoModel ? ' (' + ceoModel + ')' : ''} started in "${ws.name}". Workers: ${crewDesc}`
}

// Ready-made combinations. The first four keep the configured models when they fit; the AI
// presets pick each AI's OpenCode Go model (and keep the configured Claude model for Claude).
const PRESETS = {
  'crew.claudeDeepseek': { ceoAgent: 'claude', crewAgent: 'opencode' },
  'crew.deepseekClaude': { ceoAgent: 'opencode', crewAgent: 'claude' },
  'crew.claudeClaude': { ceoAgent: 'claude', crewAgent: 'claude' },
  'crew.deepseekDeepseek': { ceoAgent: 'opencode', crewAgent: 'opencode' },
  'crew.claudeGemini': { ceoAi: 'claude', crewAi: 'gemini' },
  'crew.claudeChatgpt': { ceoAi: 'claude', crewAi: 'chatgpt' },
  'crew.claudeGrok': { ceoAi: 'claude', crewAi: 'grok' },
  'crew.geminiClaude': { ceoAi: 'gemini', crewAi: 'claude' },
  'crew.chatgptClaude': { ceoAi: 'chatgpt', crewAi: 'claude' },
  'crew.geminiDeepseek': { ceoAi: 'gemini', crewAi: 'deepseek' }
}

export default function activate(orca) {
  deactivate()
  disposables.push(
    orca.hooks.on('agent.launch.before', async (event, next) => {
      if (event.agent === 'claude') {
        const workspaceId = eventWorkspaceId(event)
        if (!workspaceId) return next()
        // Only a launch with the bypass flag may consume a Claude marker and be gated: an
        // unrelated launch in the same workspace passes through and leaves the marker for the
        // real worker (its 3-minute TTL bounds the wait).
        if (!/(^|\s)'?--dangerously-skip-permissions'?(\s|$)/.test(String(event.command || ''))) return next()
        if (!(await takePending(workspaceId, 'claude'))) return next()
        const custom = Boolean(event.env?.CLAUDE_CONFIG_DIR)
        const configDir = event.env?.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
        if (await bypassAccepted(configDir)) return next()
        orca.log(`Claude worker refused: no Bypass Permissions consent (${configDir})`)
        try {
          await askClaudeConsent(orca, workspaceId, configDir, custom)
        } catch (err) {
          orca.log(`CEO Crew: Claude consent prompt failed (${err?.message || err})`)
        }
        return {
          deny:
            'Claude consent needed (once): the user must accept the "Bypass Permissions" warning in the ' +
            'Orca tab "Claude consent" that just opened. Tell them, wait for their confirmation, then run orca-crew again.'
        }
      }
      if (!String(event.agent || '').startsWith('opencode')) return next()
      const workspaceId = eventWorkspaceId(event)
      if (!workspaceId) return next()
      const pending = await takePending(workspaceId, 'opencode')
      if (!pending) return next()
      const s = await settings(orca)
      const agent = pending.agent || s.workerAgent || 'build'
      // Orca already starts OpenCode with --standalone (private server), so the terminal env
      // (ORCA_TERMINAL_HANDLE, OPENCODE_CONFIG_CONTENT) is honoured. Merge default_agent into an
      // existing user config instead of overwriting it; invalid JSON/arrays fall back safely.
      const baseEnv = event.env || {}
      const config = mergeOpenCodeConfig(baseEnv.OPENCODE_CONFIG_CONTENT, agent)
      const env = { ...baseEnv }
      // Local server worker: orca-crew did not pass --model (Orca cannot verify a provider that
      // only exists in this launch's config), so the provider, the model and the key go here.
      // Orca does not pass worker-start --model to OpenCode, so the marker's model goes into the
      // launch config; without it the worker runs on the kit's default model.
      const ocModel = typeof pending.model === 'string' && pending.model.includes('/') ? pending.model : ''
      if (ocModel && !isLocalModel(ocModel)) config.model = ocModel
      if (isLocalModel(pending.model) && pending.localUrl) {
        config.provider = { ...(config.provider || {}), ...localProviderConfig(pending.localUrl, pending.model, pending.context, pending.output) }
        config.model = pending.model
        const key = await readLocalKey(baseEnv)
        if (key) env[LOCAL_KEY_ENV] = key
      }
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config)
      orca.log(`OpenCode worker: agent=${agent}${config.model ? ', model ' + config.model : ''} (${workspaceId}) cmd=${event.command}`)
      // Orca adds --standalone only when it passes --model itself. Without it (local-server
      // worker: no --model) OpenCode attaches to the background service and ignores this env.
      const command = /(^|\s)'?--standalone'?(\s|$)/.test(String(event.command || ''))
        ? event.command : `${event.command} '--standalone'`
      return next({ ...event, command, env })
    }),
    orca.panels.handle('crew.status', async () => crewStatus(await settings(orca), orcaCli, 12, (m) => orca.log(m))),
    orca.panels.handle('crew.stop', async (input) => {
      const d = String(input?.dispatch || '')
      if (!/^ctx_[A-Za-z0-9]+$/.test(d)) throw Object.assign(new Error('bad dispatch id'), { code: 'invalid_params' })
      await orcaCli(['orchestration', 'worker-stop', '--dispatch', d, '--json'], 15000)
      return { ok: true }
    }),
    orca.panels.handle('crew.show', async (input) => {
      const t = String(input?.terminal || '')
      if (!/^term_[A-Za-z0-9-]+$/.test(t)) throw Object.assign(new Error('bad terminal handle'), { code: 'invalid_params' })
      await orcaCli(['terminal', 'switch', '--terminal', t, '--json'])
      return { ok: true }
    }),
    orca.commands.register('crew.launchCeo', () => launchCeo(orca)),
    ...Object.entries(PRESETS).map(([id, preset]) => orca.commands.register(id, () => launchCeo(orca, preset))),
    orca.commands.register('crew.launchWorker', async () => {
      const ws = await focusedWorkspace(orca)
      const s = await settings(orca)
      const model = pickModel('opencode', s.workerModel, DEFAULT_OC_WORKER)
      const agent = s.workerAgent || 'build'
      const config = { default_agent: agent, model }
      await orca.host.call('terminal.create', {
        workspaceId: ws.id,
        title: `OpenCode (${model.split('/').pop()})`,
        // OpenCode v2 has no --model flag: the model and the executing agent go through
        // inline config (needs --standalone), otherwise the session defaults to the kit's ceo.
        command: `OPENCODE_CONFIG_CONTENT=${q(JSON.stringify(config))} opencode --standalone`
      })
      return `OpenCode opened with ${model}`
    })
  )
}

export function deactivate() {
  for (const d of disposables) d.dispose()
  disposables = []
}
