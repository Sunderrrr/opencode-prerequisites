// CEO Crew: opens an Orca terminal that starts the CEO (Claude Code or OpenCode, bin/orca-ceo).
// The CEO then delegates to workers (OpenCode or Claude Code) through `orca-crew`
// (`orca orchestration worker-start`).
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { readdir, readFile, stat, unlink } from 'node:fs/promises'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`

const DEFAULT_OC_CEO = 'opencode-go/deepseek-v4-pro'
const DEFAULT_OC_WORKER = 'opencode-go/deepseek-v4.1-flash'
// OpenCode Go models are provider/model; Claude models (opus, sonnet, claude-opus-5-5...)
// have no "/".
const isOcModel = (m) => String(m || '').includes('/')
const agentName = (a) => (a === 'opencode' ? 'OpenCode' : 'Claude')

let disposables = []

// orca-crew drops a marker right before `worker-start`; the hook consumes it so that only the
// CEO's worker launches are touched, never the agents you start yourself.
// `kind`: opencode (default, older markers) or claude.
const pendingDir = join(homedir(), '.cache', 'ceo-crew', 'pending')
const MAX_AGE_MS = 180_000

async function takePending(workspaceId, kind = 'opencode') {
  let names = []
  try { names = (await readdir(pendingDir)).filter((n) => n.endsWith('.json')).sort() } catch { return null }
  for (const name of names) {
    const file = join(pendingDir, name)
    try {
      const age = Date.now() - (await stat(file)).mtimeMs
      const data = JSON.parse(await readFile(file, 'utf8'))
      if (age > MAX_AGE_MS) { await unlink(file).catch(() => {}); continue }
      if ((data.kind || 'opencode') !== kind) continue
      const want = String(data.worktree || '')
      if (want.startsWith('id:') && workspaceId && want.slice(3) !== workspaceId) continue
      await unlink(file)
      return data
    } catch { await unlink(file).catch(() => {}) }
  }
  return null
}

// Claude Code's Bypass Permissions consent: Orca starts Claude workers with
// --dangerously-skip-permissions, and Claude Code asks once to accept a warning. Without that
// consent the worker is stuck on the menu. The plugin never accepts it itself: it notifies the
// user and opens a terminal where they accept it.
const readJson = async (f) => { try { return JSON.parse(await readFile(f, 'utf8')) } catch { return null } }

async function bypassAccepted(configDir) {
  const settings = await readJson(join(configDir, 'settings.json'))
  if (settings?.skipDangerousModePermissionPrompt === true) return true
  const globals = [join(configDir, '.claude.json')]
  if (configDir === join(homedir(), '.claude')) globals.push(join(homedir(), '.claude.json'))
  for (const f of globals) if ((await readJson(f))?.bypassPermissionsModeAccepted === true) return true
  return false
}

const CONSENT_COOLDOWN_MS = 120_000
let lastConsentAt = 0

async function askClaudeConsent(orca, workspaceId, configDir, custom) {
  if (Date.now() - lastConsentAt < CONSENT_COOLDOWN_MS) return
  lastConsentAt = Date.now()
  const wsId = workspaceId || (await focusedWorkspace(orca)).id
  const prefix = custom ? `CLAUDE_CONFIG_DIR=${q(configDir)} ` : ''
  await orca.host.call('terminal.create', {
    workspaceId: wsId,
    title: 'Claude consent',
    // The shell rewrites the tab title: set it again (OSC sequence) before starting Claude.
    command:
      `printf '\\033]0;Claude consent\\007'; ` +
      `printf '\\n%s\\n\\n' ${q('CEO Crew: accept the Claude Code warning ("Yes, I accept") to allow Claude workers, then type /exit.')}; ` +
      `${prefix}claude --dangerously-skip-permissions`
  })
  await orca.host.call('notifications.show', {
    title: 'CEO Crew: Claude consent needed',
    body: 'A Claude worker needs your consent (once). Open the "Claude consent" tab in Orca (Bypass Permissions warning), choose "Yes, I accept", then type /exit.'
  }).catch(() => {})
}

async function focusedWorkspace(orca) {
  const ctx = await orca.host.call('workspace.readContext', {})
  if (!ctx) throw new Error('No Orca workspace is focused.')
  const { workspaces } = await orca.host.call('workspace.list', {})
  const ws =
    workspaces.find((w) => w.name === ctx.displayName && (w.branch ?? null) === (ctx.branch || null)) ??
    workspaces.find((w) => w.name === ctx.displayName)
  if (!ws) throw new Error(`Workspace "${ctx.displayName}" not found.`)
  return ws
}

async function settings(orca) {
  const s = await orca.settings.get()
  return {
    ceoAgent: s.ceoAgent === 'opencode' ? 'opencode' : 'claude',
    crewAgent: s.crewAgent === 'claude' ? 'claude' : 'opencode',
    workerModel: s.workerModel ?? DEFAULT_OC_WORKER,
    ceoModel: s.ceoModel || '',
    maxWorkers: Number(s.maxWorkers) || 3,
    workerAgent: s.workerAgent || 'build'
  }
}

// Keeps the configured model when it fits the chosen agent, otherwise that agent's default.
function pickModel(agent, model, ocDefault) {
  if (agent === 'opencode') return isOcModel(model) ? model : ocDefault
  return isOcModel(model) ? '' : model || ''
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
        if (!/(^|\s)'?--dangerously-skip-permissions'?(\s|$)/.test(event.command)) return next()
        if (!(await takePending(event.workspaceId, 'claude'))) return next()
        const custom = Boolean(event.env?.CLAUDE_CONFIG_DIR)
        const configDir = event.env?.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
        if (await bypassAccepted(configDir)) return next()
        orca.log(`Claude worker refused: no Bypass Permissions consent (${configDir})`)
        await askClaudeConsent(orca, event.workspaceId, configDir, custom)
        return {
          deny:
            'Claude consent needed (once): the user must accept the "Bypass Permissions" warning in the ' +
            'Orca tab "Claude consent" that just opened. Tell them, wait for their confirmation, then run orca-crew again.'
        }
      }
      if (!String(event.agent || '').startsWith('opencode')) return next()
      const pending = await takePending(event.workspaceId, 'opencode')
      if (!pending) return next()
      const s = await settings(orca)
      // Orca already starts OpenCode with --standalone (private server), so the terminal env
      // (ORCA_TERMINAL_HANDLE, OPENCODE_CONFIG_CONTENT) is honoured. Only the agent changes.
      const agent = pending.agent || s.workerAgent
      orca.log(`OpenCode worker: agent=${agent} (${event.workspaceId}) cmd=${event.command}`)
      return next({
        ...event,
        env: { ...event.env, OPENCODE_CONFIG_CONTENT: JSON.stringify({ default_agent: agent }) }
      })
    }),
    orca.commands.register('crew.launchCeo', () => launchCeo(orca)),
    ...Object.entries(PRESETS).map(([id, preset]) => orca.commands.register(id, () => launchCeo(orca, preset))),
    orca.commands.register('crew.launchWorker', async () => {
      const ws = await focusedWorkspace(orca)
      const s = await settings(orca)
      const model = pickModel('opencode', s.workerModel, DEFAULT_OC_WORKER)
      await orca.host.call('terminal.create', {
        workspaceId: ws.id,
        title: `OpenCode (${model.split('/').pop()})`,
        // OpenCode v2 has no --model flag: the model goes through inline config (needs --standalone).
        command: `OPENCODE_CONFIG_CONTENT=${q(JSON.stringify({ model }))} opencode --standalone`
      })
      return `OpenCode opened with ${model}`
    })
  )
}

export function deactivate() {
  for (const d of disposables) d.dispose()
  disposables = []
}
