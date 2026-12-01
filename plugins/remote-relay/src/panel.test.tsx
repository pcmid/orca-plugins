import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panelModule from './panel.tsx'
import type { RelayStateDto } from './protocol.ts'

let panel: TestPanel | undefined
afterEach(() => panel?.unmount())

function sampleState(overrides: Partial<RelayStateDto> = {}): RelayStateDto {
  return {
    relayUrl: 'wss://relay.example.com/ws',
    autoStartHost: false,
    autoStartTunnels: true,
    localPortRangeStart: 16768,
    host: {
      status: 'stopped',
      relayUrl: 'wss://relay.example.com/ws',
      serverId: 'ServerId_Example_123456',
      localOrcaEndpoint: 'ws://127.0.0.1:6768',
      activeConnections: 0,
      totalConnections: 0,
      bytesUp: 0,
      bytesDown: 0,
      connectedAt: null,
      lastError: null,
      shareCode: null,
      shareCodeCreatedAt: null
    },
    tunnels: [],
    ...overrides
  }
}

test('renders connect tab empty state and connects via share code', async () => {
  const connectedState = sampleState({
    tunnels: [
      {
        id: 'tun_1',
        name: 'office-mac',
        relayUrl: 'wss://relay.example.com/ws',
        serverId: 'RemoteServer_987654321',
        localPort: 16768,
        localEndpoint: 'ws://127.0.0.1:16768',
        environmentName: 'office-mac',
        autoStart: true,
        status: 'listening',
        activeConnections: 1,
        totalConnections: 2,
        bytesUp: 4096,
        bytesDown: 8192,
        lastError: null,
        createdAt: 1_700_000_000_000
      }
    ]
  })

  const host = mockHost({
    requests: {
      'relay.state': () => sampleState(),
      'relay.tunnel.connect': () => ({
        tunnel: connectedState.tunnels[0]!,
        registered: true,
        state: connectedState
      })
    }
  })

  panel = await mount(panelModule, { host })
  assert.ok(panel.find({ type: 'EmptyState' }))
  assert.ok(panel.summary().some((line) => line.includes('No remote tunnels yet')))

  await panel.type({ type: 'Textarea', label: 'Relay share code' }, 'orca-relay://connect?code=demo')
  await panel.press({ text: 'Connect via Relay' })

  assert.ok(panel.find({ text: 'listening' }), `Expected listening badge; summary=${JSON.stringify(panel.summary())}`)
  assert.ok(panel.find({ type: 'Card', text: /office-mac/ }) || JSON.stringify(panel.tree()).includes('office-mac'))
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})

test('switches to host tab and generates a share code', async () => {
  const withShare = sampleState({
    host: {
      ...sampleState().host,
      status: 'connected',
      connectedAt: 1_700_000_000_000,
      shareCode: 'orca-relay://connect?code=generated_demo'
    }
  })

  const host = mockHost({
    requests: {
      'relay.state': () => sampleState(),
      'relay.host.generateShare': () => ({
        shareCode: 'orca-relay://connect?code=generated_demo',
        state: withShare
      })
    }
  })

  panel = await mount(panelModule, { host })
  await panel.select({ label: 'Remote Relay mode' }, 'host')
  await panel.press({ text: 'Generate Share Code' })

  assert.ok(panel.find({ text: /Host: connected/ }))
  assert.deepEqual(panel.errors, [])
  assert.deepEqual(panel.warnings, [])
  assert.deepEqual(panel.refusals, [])
})
