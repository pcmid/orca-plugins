// Remote Relay sidebar panel built with Orca native TSX components.
import {
  atom,
  Badge,
  Button,
  Callout,
  Card,
  Checkbox,
  Code,
  CodeView,
  EmptyState,
  Field,
  Heading,
  Input,
  KeyValue,
  plugin,
  read,
  RelativeTime,
  Row,
  Separator,
  set,
  Spinner,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text,
  Textarea,
  type PanelContext
} from 'orca'
import type { HealthCheckResultDto, RelayStateDto, TunnelStatusDto } from './protocol.ts'

const relayState = atom<RelayStateDto | null>(null)
const activeTab = atom<'connect' | 'host'>('tab', 'connect', { persist: 'plugin' })
const relayUrlDraft = atom('relayUrlDraft', '', { persist: 'memory' })
const shareCodeInput = atom('shareCodeInput', '', { persist: 'memory' })
const tunnelNameInput = atom('tunnelNameInput', '', { persist: 'memory' })
const registerInOrca = atom('registerInOrca', true, { persist: 'plugin' })
const grantDesktopControl = atom('grantDesktopControl', false, { persist: 'plugin' })
const busy = atom<string | null>(null)
const notice = atom<{ tone: 'success' | 'danger' | 'accent'; text: string } | null>(null)
const healthResult = atom<HealthCheckResultDto | null>(null)

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`
}

function hostTone(
  status: RelayStateDto['host']['status']
): 'neutral' | 'accent' | 'success' | 'warning' | 'danger' {
  switch (status) {
    case 'connected':
      return 'success'
    case 'connecting':
    case 'reconnecting':
      return 'warning'
    case 'error':
      return 'danger'
    default:
      return 'neutral'
  }
}

function tunnelTone(
  status: TunnelStatusDto['status']
): 'neutral' | 'accent' | 'success' | 'warning' | 'danger' {
  switch (status) {
    case 'listening':
      return 'success'
    case 'error':
      return 'danger'
    default:
      return 'neutral'
  }
}

function applyState(next: RelayStateDto): void {
  const prev = read(relayState)
  set(relayState, next)
  if (prev === null || read(relayUrlDraft) === '') {
    set(relayUrlDraft, next.relayUrl)
  }
}

async function runAction(label: string, fn: () => Promise<void>): Promise<void> {
  if (read(busy) !== null) return
  set(busy, label)
  set(notice, null)
  try {
    await fn()
  } catch (err) {
    set(notice, {
      tone: 'danger',
      text: err instanceof Error ? err.message : String(err)
    })
  } finally {
    set(busy, null)
  }
}

async function handleSaveRelayUrl(): Promise<void> {
  await runAction('Saving relay URL...', async () => {
    const next = await plugin.request('relay.settings.save', {
      relayUrl: read(relayUrlDraft)
    })
    applyState(next)
    set(relayUrlDraft, next.relayUrl)
    set(notice, { tone: 'success', text: 'Relay URL saved.' })
  })
}

async function handleTestRelay(): Promise<void> {
  const url = read(relayUrlDraft).trim()
  if (!url) {
    set(notice, { tone: 'danger', text: 'Enter a Relay WebSocket URL first.' })
    return
  }
  await runAction('Checking relay health...', async () => {
    const res = await plugin.request('relay.health', { relayUrl: url })
    set(healthResult, res)
    set(notice, {
      tone: res.ok ? 'success' : 'danger',
      text: res.ok
        ? `Relay reachable (${res.service ?? 'openchamber-relay'}, ${res.latencyMs} ms).`
        : `Relay health check failed: ${res.error ?? 'unreachable'}`
    })
  })
}

async function handleStartHost(): Promise<void> {
  await runAction('Connecting host to relay...', async () => {
    const relayUrl = read(relayUrlDraft).trim()
    const next = await plugin.request(
      'relay.host.start',
      relayUrl ? { relayUrl } : {}
    )
    applyState(next)
    set(notice, { tone: 'success', text: 'Host sharing started.' })
  })
}

async function handleStopHost(): Promise<void> {
  await runAction('Stopping host sharing...', async () => {
    const next = await plugin.request('relay.host.stop')
    applyState(next)
    set(notice, { tone: 'accent', text: 'Host sharing stopped.' })
  })
}

async function handleGenerateShare(rotate: boolean): Promise<void> {
  await runAction(rotate ? 'Rotating share code...' : 'Generating share code...', async () => {
    const relayUrl = read(relayUrlDraft).trim()
    const res = await plugin.request('relay.host.generateShare', {
      rotate,
      grantDesktopControl: read(grantDesktopControl),
      ...(relayUrl ? { relayUrl } : {})
    })
    applyState(res.state)
    set(notice, {
      tone: 'success',
      text: rotate
        ? 'Rotated Orca pairing offer and generated a new share code.'
        : 'Share code ready — paste it on the controlling Orca.'
    })
  })
}

async function handleToggleAutoStartHost(checked: boolean): Promise<void> {
  await runAction('Updating auto-start...', async () => {
    const next = await plugin.request('relay.settings.save', { autoStartHost: checked })
    applyState(next)
  })
}

async function handleConnectTunnel(): Promise<void> {
  const code = read(shareCodeInput).trim()
  if (!code) {
    set(notice, { tone: 'danger', text: 'Paste an orca-relay:// share code first.' })
    return
  }
  await runAction('Starting local proxy & pairing...', async () => {
    const name = read(tunnelNameInput).trim()
    const res = await plugin.request('relay.tunnel.connect', {
      shareCode: code,
      ...(name ? { name } : {}),
      registerInOrca: read(registerInOrca)
    })
    applyState(res.state)
    set(shareCodeInput, '')
    set(tunnelNameInput, '')
    set(notice, {
      tone: 'success',
      text: res.registered
        ? `Connected "${res.tunnel.name}" on ${res.tunnel.localEndpoint} and added to Orca Remote Servers.`
        : `Tunnel "${res.tunnel.name}" listening on ${res.tunnel.localEndpoint}.`
    })
  })
}

async function handleToggleTunnel(tunnel: TunnelStatusDto): Promise<void> {
  const starting = tunnel.status !== 'listening'
  await runAction(starting ? `Starting ${tunnel.name}...` : `Stopping ${tunnel.name}...`, async () => {
    const next = starting
      ? await plugin.request('relay.tunnel.start', { id: tunnel.id })
      : await plugin.request('relay.tunnel.stop', { id: tunnel.id })
    applyState(next)
  })
}

async function handleRemoveTunnel(tunnel: TunnelStatusDto): Promise<void> {
  await runAction(`Removing ${tunnel.name}...`, async () => {
    const next = await plugin.request('relay.tunnel.remove', {
      id: tunnel.id,
      removeEnvironment: true
    })
    applyState(next)
    set(notice, { tone: 'accent', text: `Removed tunnel "${tunnel.name}".` })
  })
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('relay.changed', (next) => {
      applyState(next)
    })
  )
  void plugin
    .request('relay.state')
    .then((initial) => applyState(initial))
    .catch((err) => {
      set(notice, {
        tone: 'danger',
        text: err instanceof Error ? err.message : String(err)
      })
    })
}

export default function Panel() {
  const state = read(relayState)
  const currentBusy = read(busy)
  const currentNotice = read(notice)
  const currentHealth = read(healthResult)

  if (!state) {
    return (
      <Stack gap="sm">
        <Row gap="xs" align="center">
          <Spinner label="Loading Remote Relay" />
          <Text muted size="sm">
            Loading Remote Relay worker...
          </Text>
        </Row>
      </Stack>
    )
  }

  const host = state.host
  const isHostActive =
    host.status === 'connected' || host.status === 'connecting' || host.status === 'reconnecting'

  return (
    <Stack gap="md">
      <Row justify="between" align="center">
        <Heading level={2}>Remote Relay</Heading>
        <Badge tone={hostTone(host.status)}>Host: {host.status}</Badge>
      </Row>

      {currentBusy && (
        <Row gap="xs" align="center">
          <Spinner label={currentBusy} />
          <Text size="xs" muted>
            {currentBusy}
          </Text>
        </Row>
      )}

      {currentNotice && (
        <Callout tone={currentNotice.tone} icon={currentNotice.tone === 'danger' ? 'error' : 'info'}>
          <Text size="xs">{currentNotice.text}</Text>
        </Callout>
      )}

      <Tabs
        label="Remote Relay mode"
        value={read(activeTab)}
        onChange={(val) => set(activeTab, val === 'host' ? 'host' : 'connect')}
      >
        <Tab value="connect" label={`Connect (${state.tunnels.length})`} icon="plug">
          <Stack gap="md">
            <Card
              title="Connect to a remote Orca"
              description="Paste a share code generated on another Orca running Remote Relay."
            >
              <Stack gap="sm">
                <Field
                  label="Relay share code"
                  description="Format: orca-relay://connect?code=..."
                >
                  <Textarea
                    label="Relay share code"
                    labelHidden
                    rows={3}
                    value={read(shareCodeInput)}
                    placeholder="orca-relay://connect?code=..."
                    disabled={currentBusy !== null}
                    onChange={(v) => set(shareCodeInput, v)}
                  />
                </Field>

                <Field
                  label="Server name (optional)"
                  description="Defaults to the remote host's computer name."
                >
                  <Input
                    label="Server name"
                    labelHidden
                    value={read(tunnelNameInput)}
                    placeholder="e.g. office-mac"
                    disabled={currentBusy !== null}
                    onChange={(v) => set(tunnelNameInput, v)}
                    onSubmit={handleConnectTunnel}
                  />
                </Field>

                <Checkbox
                  label="Add to Orca Remote Servers automatically"
                  description="Runs `orca environment add` pointed at the local relay proxy."
                  checked={read(registerInOrca)}
                  disabled={currentBusy !== null}
                  onChange={(v) => set(registerInOrca, v)}
                />

                <Button
                  variant="solid"
                  tone="accent"
                  icon="plug"
                  disabled={currentBusy !== null}
                  onPress={handleConnectTunnel}
                >
                  Connect via Relay
                </Button>
              </Stack>
            </Card>

            <Separator />

            <Stack gap="sm">
              <Heading level={3}>Saved tunnels</Heading>
              {state.tunnels.length === 0 ? (
                <EmptyState
                  icon="globe"
                  title="No remote tunnels yet"
                  description="Paste a share code above to bridge a remote Orca through an OpenChamber relay."
                />
              ) : (
                state.tunnels.map((tunnel) => (
                  <Card
                    key={tunnel.id}
                    title={tunnel.name}
                    description={`Server ${tunnel.serverId.slice(0, 14)}…`}
                  >
                    <Stack gap="sm">
                      <Row justify="between" align="center">
                        <Badge tone={tunnelTone(tunnel.status)}>{tunnel.status}</Badge>
                        <Text size="xs" muted>
                          {tunnel.activeConnections} active · ↑{formatBytes(tunnel.bytesUp)} ↓
                          {formatBytes(tunnel.bytesDown)}
                        </Text>
                      </Row>

                      <KeyValue
                        items={[
                          { label: 'Local proxy', value: tunnel.localEndpoint, code: true },
                          { label: 'Relay', value: tunnel.relayUrl, code: true },
                          { label: 'Orca env', value: tunnel.environmentName }
                        ]}
                      />

                      {tunnel.lastError && (
                        <Callout tone="danger" icon="warning">
                          <Text size="xs">{tunnel.lastError}</Text>
                        </Callout>
                      )}

                      <Row gap="xs">
                        <Button
                          size="sm"
                          variant="outline"
                          icon={tunnel.status === 'listening' ? 'stop' : 'play'}
                          disabled={currentBusy !== null}
                          onPress={() => handleToggleTunnel(tunnel)}
                        >
                          {tunnel.status === 'listening' ? 'Stop' : 'Start'}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          tone="danger"
                          icon="delete"
                          disabled={currentBusy !== null}
                          onPress={() => handleRemoveTunnel(tunnel)}
                        >
                          Remove
                        </Button>
                      </Row>
                    </Stack>
                  </Card>
                ))
              )}
            </Stack>
          </Stack>
        </Tab>

        <Tab value="host" label="Share this Orca" icon="cloud">
          <Stack gap="md">
            <Card
              title="OpenChamber Relay endpoint"
              description="Self-hosted openchamber-relay (Cloudflare Worker, Docker, or Node)."
            >
              <Stack gap="sm">
                <Field label="Relay WebSocket URL">
                  <Input
                    label="Relay WebSocket URL"
                    labelHidden
                    value={read(relayUrlDraft)}
                    placeholder="wss://relay.example.com/ws"
                    disabled={currentBusy !== null}
                    onChange={(v) => set(relayUrlDraft, v)}
                    onSubmit={handleSaveRelayUrl}
                  />
                </Field>

                <Row gap="xs">
                  <Button
                    size="sm"
                    variant="outline"
                    icon="check"
                    disabled={currentBusy !== null}
                    onPress={handleSaveRelayUrl}
                  >
                    Save URL
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon="activity"
                    disabled={currentBusy !== null}
                    onPress={handleTestRelay}
                  >
                    Test /health
                  </Button>
                </Row>

                {currentHealth && (
                  <Text size="xs" tone={currentHealth.ok ? 'success' : 'danger'}>
                    {currentHealth.ok
                      ? `Healthy (${currentHealth.service ?? 'relay'}, ${currentHealth.latencyMs} ms)`
                      : `Unhealthy: ${currentHealth.error ?? 'failed'}`}
                  </Text>
                )}
              </Stack>
            </Card>

            <Card
              title="Host bridge"
              description="Dials outbound to the relay and forwards E2EE Orca frames to this machine's Orca."
            >
              <Stack gap="sm">
                <KeyValue
                  items={[
                    { label: 'Status', value: host.status, tone: hostTone(host.status) },
                    { label: 'Server ID', value: host.serverId ?? 'Not initialized', code: true },
                    {
                      label: 'Local Orca',
                      value: host.localOrcaEndpoint ?? 'Not detected',
                      code: true
                    },
                    {
                      label: 'Traffic',
                      value: `${host.activeConnections} active (${host.totalConnections} total) · ↑${formatBytes(host.bytesUp)} ↓${formatBytes(host.bytesDown)}`
                    }
                  ]}
                />

                {host.connectedAt !== null && (
                  <Text size="xs" muted>
                    Connected <RelativeTime at={host.connectedAt} />
                  </Text>
                )}

                {host.lastError && (
                  <Callout tone="danger" icon="warning">
                    <Text size="xs">{host.lastError}</Text>
                  </Callout>
                )}

                <Switch
                  label="Auto-start host sharing when Orca launches"
                  checked={state.autoStartHost}
                  disabled={currentBusy !== null}
                  onChange={handleToggleAutoStartHost}
                />

                <Checkbox
                  label="Grant desktop control (orca computer)"
                  description="Passed to `orca pair --grant-desktop-control` when generating a share code."
                  checked={read(grantDesktopControl)}
                  disabled={currentBusy !== null}
                  onChange={(v) => set(grantDesktopControl, v)}
                />

                <Row gap="xs" wrap>
                  {isHostActive ? (
                    <Button
                      size="sm"
                      variant="outline"
                      tone="danger"
                      icon="stop"
                      disabled={currentBusy !== null}
                      onPress={handleStopHost}
                    >
                      Stop Hosting
                    </Button>
                  ) : (
                    <Button
                      size="sm"
                      variant="solid"
                      tone="accent"
                      icon="play"
                      disabled={currentBusy !== null}
                      onPress={handleStartHost}
                    >
                      Start Hosting
                    </Button>
                  )}

                  <Button
                    size="sm"
                    variant="outline"
                    icon="link"
                    disabled={currentBusy !== null}
                    onPress={() => handleGenerateShare(false)}
                  >
                    Generate Share Code
                  </Button>

                  {host.shareCode && (
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="refresh"
                      disabled={currentBusy !== null}
                      onPress={() => handleGenerateShare(true)}
                    >
                      Rotate Offer
                    </Button>
                  )}
                </Row>
              </Stack>
            </Card>

            {host.shareCode && (
              <Card
                title="Share code"
                description="Copy and paste this into the Remote Relay panel on another Orca."
              >
                <Stack gap="xs">
                  <CodeView code={host.shareCode} label="Share code" wrap maxHeight="sm" />
                  {host.shareCodeCreatedAt !== null && (
                    <Text size="xs" muted>
                      Generated <RelativeTime at={host.shareCodeCreatedAt} /> · E2EE handled by
                      Orca (<Code>orca://pair</Code> embedded)
                    </Text>
                  )}
                </Stack>
              </Card>
            )}
          </Stack>
        </Tab>
      </Tabs>
    </Stack>
  )
}
