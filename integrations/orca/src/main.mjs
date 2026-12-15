// CEO Crew: opens an Orca terminal that starts Claude Code as CEO (bin/orca-ceo).
// The CEO then delegates to OpenCode workers through `orca orchestration worker-start`.
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { readdir, readFile, stat, unlink } from 'node:fs/promises'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`

let disposables = []

// orca-crew drops a marker right before `worker-start`; the hook consumes it so that only the
// CEO's OpenCode launches are changed, never the ones you open yourself.
const pendingDir = join(homedir(), '.cache', 'ceo-crew', 'pending')
const MAX_AGE_MS = 180_000

async function takePending(workspaceId) {
  let names = []
  try { names = (await readdir(pendingDir)).filter((n) => n.endsWith('.json')).sort() } catch { return null }
  for (const name of names) {
    const file = join(pendingDir, name)
    try {
      const age = Date.now() - (await stat(file)).mtimeMs
      const data = JSON.parse(await readFile(file, 'utf8'))
      if (age > MAX_AGE_MS) { await unlink(file).catch(() => {}); continue }
      const want = String(data.worktree || '')
      if (want.startsWith('id:') && workspaceId && want.slice(3) !== workspaceId) continue
      await unlink(file)
      return data
    } catch { await unlink(file).catch(() => {}) }
  }
  return null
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
    workerModel: s.workerModel || 'opencode-go/deepseek-v4.1-flash',
    ceoModel: s.ceoModel || '',
    maxWorkers: Number(s.maxWorkers) || 3,
    workerAgent: s.workerAgent || 'build'
  }
}

export default function activate(orca) {
  deactivate()
  disposables.push(
    orca.hooks.on('agent.launch.before', async (event, next) => {
      if (!String(event.agent || '').startsWith('opencode')) return next()
      const pending = await takePending(event.workspaceId)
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
    orca.commands.register('crew.launchCeo', async () => {
      const ws = await focusedWorkspace(orca)
      const s = await settings(orca)
      const command =
        `CREW_WORKTREE=${q('id:' + ws.id)} CREW_WORKER_AGENT=${q(s.workerAgent)} CREW_MODEL=${q(s.workerModel)} CEO_MODEL=${q(s.ceoModel)} CREW_MAX=${q(s.maxWorkers)} ` +
        `${q(join(root, 'bin', 'orca-ceo'))}`
      const { terminalId } = await orca.host.call('terminal.create', {
        workspaceId: ws.id,
        title: 'Claude CEO',
        command
      })
      orca.log(`CEO started in ${ws.name} (${terminalId}), workers: ${s.workerModel}`)
      return `Claude CEO started in "${ws.name}". Workers: ${s.workerModel}`
    }),
    orca.commands.register('crew.launchWorker', async () => {
      const ws = await focusedWorkspace(orca)
      const s = await settings(orca)
      await orca.host.call('terminal.create', {
        workspaceId: ws.id,
        title: `OpenCode (${s.workerModel.split('/').pop()})`,
        command: `opencode --model ${q(s.workerModel)}`
      })
      return `OpenCode opened with ${s.workerModel}`
    })
  )
}

export function deactivate() {
  for (const d of disposables) d.dispose()
  disposables = []
}
