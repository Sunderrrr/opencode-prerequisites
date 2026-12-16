// CEO Crew: opens an Orca terminal that starts the CEO (Claude Code or OpenCode, bin/orca-ceo).
// The CEO then delegates to workers (OpenCode or Claude Code) through `orca-crew`
// (`orca orchestration worker-start`).
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { readdir, readFile, stat, unlink } from 'node:fs/promises'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`

const DEFAULT_OC_CEO = 'opencode-go/deepseek-v4-pro'
const DEFAULT_OC_WORKER = 'opencode-go/deepseek-v4.1-flash'
// OpenCode Go models are provider/model; Claude models (opus, sonnet, claude-opus-5-5...)
// have no "/". Bare DeepSeek/Kimi/GLM/Qwen ids are OpenCode Go too and get the provider prefix.
const OC_FAMILY = /^(?:deepseek|kimi|glm|qwen)/i
const isOcModel = (m) => {
  const v = String(m || '').trim()
  return v.includes('/') || OC_FAMILY.test(v)
}
const normalizeOcModel = (m) => {
  const v = String(m || '').trim()
  if (!v || v.includes('/') || !OC_FAMILY.test(v)) return v
  return `opencode-go/${v}`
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
    ceoAgent: s.ceoAgent === 'opencode' ? 'opencode' : 'claude',
    crewAgent: s.crewAgent === 'claude' ? 'claude' : 'opencode',
    workerModel: s.workerModel ?? DEFAULT_OC_WORKER,
    ceoModel: s.ceoModel || '',
    maxWorkers: Number(s.maxWorkers) || 3,
    workerAgent: typeof s.workerAgent === 'string' && s.workerAgent.trim() ? s.workerAgent.trim() : 'build'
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

async function launchCeo(orca, override = {}) {
  const ws = await focusedWorkspace(orca)
  const s = { ...(await settings(orca)), ...override }
  const ceoModel = pickModel(s.ceoAgent, s.ceoModel, DEFAULT_OC_CEO)
  const workerModel = pickModel(s.crewAgent, s.workerModel, DEFAULT_OC_WORKER)
  const env = {
    CREW_WORKTREE: 'id:' + ws.id,
    CEO_AGENT: s.ceoAgent,
    CEO_MODEL: ceoModel,
    CREW_AGENT: s.crewAgent,
    CREW_MODEL: workerModel,
    CREW_WORKER_AGENT: s.workerAgent,
    CREW_MAX: s.maxWorkers
  }
  const command =
    Object.entries(env).map(([k, v]) => `${k}=${q(v)}`).join(' ') + ' ' + q(join(root, 'bin', 'orca-ceo'))
  const label = `${agentName(s.ceoAgent)} → ${agentName(s.crewAgent)}`
  const { terminalId } = await orca.host.call('terminal.create', {
    workspaceId: ws.id,
    title: `CEO ${label}`,
    command
  })
  const crewDesc = `${agentName(s.crewAgent)}${workerModel ? ' ' + workerModel : ''}`
  orca.log(`CEO ${label} started in ${ws.name} (${terminalId}), CEO ${ceoModel || 'default'}, workers ${crewDesc}`)
  return `CEO ${agentName(s.ceoAgent)}${ceoModel ? ' (' + ceoModel + ')' : ''} started in "${ws.name}". Workers: ${crewDesc}`
}

// The four ready-made combinations. Configured models are kept when they fit.
const PRESETS = {
  'crew.claudeDeepseek': { ceoAgent: 'claude', crewAgent: 'opencode' },
  'crew.deepseekClaude': { ceoAgent: 'opencode', crewAgent: 'claude' },
  'crew.claudeClaude': { ceoAgent: 'claude', crewAgent: 'claude' },
  'crew.deepseekDeepseek': { ceoAgent: 'opencode', crewAgent: 'opencode' }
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
      orca.log(`OpenCode worker: agent=${agent} (${workspaceId}) cmd=${event.command}`)
      return next({
        ...event,
        env: { ...baseEnv, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) }
      })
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
