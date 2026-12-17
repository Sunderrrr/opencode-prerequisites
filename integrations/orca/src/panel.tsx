// CEO Crew sidebar panel: the workers CEO Crew started, their AI, state and last report.
// No build step: Orca strips the types and compiles the JSX when the panel loads.
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  EmptyState,
  Heading,
  plugin,
  read,
  Row,
  set,
  Stack,
  Text,
  type PanelContext
} from 'orca'

type Worker = {
  dispatch: string
  title: string
  ai: string
  model: string
  state: string
  liveness: string
  activity: string
  terminal: string
  report: string
  relay: boolean
  at: number
}
type Status = {
  workers: Worker[]
  goLimitAt: number
  local: { url: string; model: string }
  error?: string
}

const status = atom<Status | null>(null)
const busy = atom<string>('')

async function refresh(): Promise<void> {
  try {
    set(status, (await plugin.request('crew.status')) as Status)
  } catch (e) {
    set(status, { workers: [], goLimitAt: 0, local: { url: '', model: '' }, error: String((e as Error)?.message || e) })
  }
}

async function act(name: 'crew.stop' | 'crew.show', w: Worker): Promise<void> {
  set(busy, w.dispatch)
  try {
    await plugin.request(name, { dispatch: w.dispatch, terminal: w.terminal })
  } finally {
    set(busy, '')
    await refresh()
  }
}

export function setup(ctx: PanelContext): void {
  void refresh()
  const timer = setInterval(() => { if (read(ctx.visible)) void refresh() }, 5000)
  ctx.subscriptions.push({ dispose: () => clearInterval(timer) })
}

const tone = (w: Worker) =>
  w.state === 'succeeded' ? 'success'
    : w.state === 'failed' || w.state === 'stopped' ? 'danger'
      : w.activity === 'idle' ? 'warning' : 'accent'

const label = (w: Worker) =>
  w.state === 'succeeded' ? 'done'
    : w.state === 'failed' ? 'failed'
      : w.state === 'stopped' ? 'stopped'
        : w.activity === 'idle' ? 'idle' : w.activity === 'working' ? 'working' : w.state || '?'

export default function Panel() {
  const s = read(status)
  const working = read(busy)
  if (!s) return <Text muted>Loading…</Text>
  const goLimitRecent = s.goLimitAt > 0 && Date.now() / 1000 - s.goLimitAt < 3600
  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>CEO Crew</Heading>
        <Button variant="ghost" size="sm" onPress={refresh}>Refresh</Button>
      </Row>
      {s.error ? <Callout tone="danger" title="Orca did not answer">{s.error}</Callout> : null}
      {goLimitRecent ? (
        <Callout tone="warning" title="OpenCode Go usage limit reached">
          {s.local.url
            ? `OpenCode Go tasks go to the local server (${s.local.model || 'no model set'}) for the next hour.`
            : 'Set a local server in the plugin settings to keep workers running.'}
        </Callout>
      ) : null}
      <Text muted size="xs">
        Local server: {s.local.url ? `${s.local.model || '(no model set)'} on ${s.local.url}` : 'not set'}
      </Text>
      {s.workers.length === 0 ? (
        <EmptyState title="No workers yet" description="Workers started with orca-crew show up here." icon="bot" />
      ) : (
        s.workers.map((w) => (
          <Card key={w.dispatch} title={w.title} description={`${w.ai}${w.model ? ` · ${w.model}` : ''}${w.relay ? ' · relay' : ''}`}>
            <Stack gap="xs">
              <Row justify="between">
                <Badge tone={tone(w)}>{label(w)}</Badge>
                <Row gap="xs">
                  {w.liveness === 'live' && w.terminal ? (
                    <Button size="sm" variant="ghost" disabled={working === w.dispatch} onPress={() => act('crew.show', w)}>Show</Button>
                  ) : null}
                  {w.liveness === 'live' && w.state !== 'succeeded' ? (
                    <Button size="sm" variant="outline" tone="danger" disabled={working === w.dispatch} onPress={() => act('crew.stop', w)}>Stop</Button>
                  ) : null}
                </Row>
              </Row>
              {w.report ? <Text size="xs">{w.report}</Text> : null}
            </Stack>
          </Card>
        ))
      )}
    </Stack>
  )
}
