import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaCliAdapter } from './orca-runtime.ts'
import type { RelayStateDto } from './protocol.ts'
import { DEFAULT_SHARE_TTL_MS, encodeOrcaPairingCode, encodeRelayShareCode } from './share-code.ts'
import { __authorizeForTest, createWorkerActivation, deactivate } from './worker.ts'

afterEach(async () => {
  await deactivate()
})

function makeFakeCli(
  added: Array<{ name: string; pairingCode: string }> = [],
  pairCalls: Array<{ rotate?: boolean; grantDesktopControl?: boolean }> = []
): OrcaCliAdapter {
  const sampleOffer = encodeOrcaPairingCode({
    v: 2,
    endpoint: 'ws://127.0.0.1:6768',
    deviceToken: 'dev_tok_test',
    publicKeyB64: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    scope: 'runtime'
  })
  return {
    discoverLocalWsEndpoint: () => ({
      runtimeId: 'rt-local',
      wsEndpoint: 'ws://127.0.0.1:6768',
      runtimeFilePath: '/tmp/orca-runtime.json'
    }),
    createPairingOffer: async (opts) => {
      pairCalls.push(opts ?? {})
      return {
        pairingCode: sampleOffer,
        endpoint: 'ws://127.0.0.1:6768',
        raw: { pairingCode: sampleOffer }
      }
    },
    addEnvironment: async (name, pairingCode) => {
      added.push({ name, pairingCode })
      return { id: `env_${name}`, name }
    },
    removeEnvironment: async () => undefined,
    listEnvironments: async () => [],
    getHostDisplayName: () => 'test-mac'
  }
}

test('worker generates 10-min share & launcher links, deletes/revokes them, and manages client tunnels', async () => {
  const addedEnvs: Array<{ name: string; pairingCode: string }> = []
  const pairCalls: Array<{ rotate?: boolean; grantDesktopControl?: boolean }> = []
  let fakeNow = 1_700_000_000_000

  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    settings: {
      relayUrl: '',
      localPortRangeStart: 26768
    }
  })

  const remoteOrcaOffer = encodeOrcaPairingCode({
    v: 2,
    endpoint: 'ws://192.168.1.50:6768',
    deviceToken: 'tok_remote_999',
    publicKeyB64: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=',
    scope: 'runtime'
  })

  const worker = await mountWorker(
    {
      default: createWorkerActivation({
        cli: makeFakeCli(addedEnvs, pairCalls),
        healthCheck: async () => ({ ok: true, service: 'openchamber-relay', status: 200, latencyMs: 12 }),
        now: () => fakeNow,
        autoConnectHost: false,
        performInitialPairHandshake: async () => remoteOrcaOffer
      }),
      deactivate
    },
    { host }
  )

  const initial = (await worker.request('relay.state')) as RelayStateDto
  assert.equal(initial.host.status, 'stopped')
  assert.equal(initial.host.shareCode, null)
  assert.equal(initial.launcherUrl, '')

  const updated = (await worker.request('relay.settings.save', {
    relayUrl: 'https://relay.example.com',
    launcherUrl: 'https://orca-remote.example.com'
  })) as RelayStateDto
  assert.equal(updated.relayUrl, 'wss://relay.example.com/ws')
  assert.equal(updated.launcherUrl, 'https://orca-remote.example.com/')

  // With launcherUrl configured, generated share link is directly openable in phone browser
  const generated = (await worker.request('relay.host.generateShare', {})) as {
    shareCode: string
    expiresAt: number
    state: RelayStateDto
  }
  assert.ok(generated.shareCode.startsWith('https://orca-remote.example.com/#pair='))
  assert.ok(generated.shareCode.length < 280, `Compact QR share link expected (<280 chars), got ${generated.shareCode.length}`)
  assert.equal(generated.expiresAt, fakeNow + DEFAULT_SHARE_TTL_MS)
  assert.equal(pairCalls[0]?.grantDesktopControl, true)

  // Delete share code clears locally and rotates Orca pairing offer
  const afterDelete = (await worker.request('relay.host.deleteShare')) as RelayStateDto
  assert.equal(afterDelete.host.shareCode, null)
  assert.equal(afterDelete.host.shareCodeExpiresAt, null)
  assert.equal(pairCalls[1]?.rotate, true)

  const shareCode = encodeRelayShareCode({
    v: 1,
    relayUrl: 'wss://relay.example.com/ws',
    serverId: 'RemoteServerId_123456',
    hostName: 'office-mac',
    pairingSecret: 'pairing_secret_123456',
    orcaPairingCode: encodeOrcaPairingCode({
      v: 2,
      endpoint: 'ws://192.168.1.50:6768',
      deviceToken: 'tok_remote_999',
      publicKeyB64: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=',
      scope: 'runtime'
    }),
    nowMs: fakeNow
  })

  const connected = (await worker.request('relay.tunnel.connect', {
    shareCode
  })) as { tunnel: RelayStateDto['tunnels'][number]; registered: boolean; state: RelayStateDto }

  assert.equal(connected.registered, true)
  assert.equal(connected.tunnel.name, 'office-mac')
  assert.equal(connected.tunnel.status, 'listening')
  assert.equal(addedEnvs.length, 1)

  // Expired share code must be rejected
  fakeNow += DEFAULT_SHARE_TTL_MS + 1000
  await assert.rejects(() => worker.request('relay.tunnel.connect', { shareCode }), /expired/)

  const afterStop = (await worker.request('relay.tunnel.stop', {
    id: connected.tunnel.id
  })) as RelayStateDto
  assert.equal(afterStop.tunnels[0]!.status, 'stopped')

  const afterRemove = (await worker.request('relay.tunnel.remove', {
    id: connected.tunnel.id,
    removeEnvironment: true
  })) as RelayStateDto
  assert.equal(afterRemove.tunnels.length, 0)

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('a pairing link pairs exactly one device: concurrent and later attempts are refused', async () => {
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    settings: { relayUrl: 'wss://relay.example.com/ws', localPortRangeStart: 26768 }
  })
  const worker = await mountWorker(
    {
      default: createWorkerActivation({
        cli: makeFakeCli(),
        now: () => Date.now(),
        autoConnectHost: false
      }),
      deactivate
    },
    { host }
  )

  await worker.request('relay.host.generateShare', {})
  // The secret lives only on the host; read it the way a handshake does.
  const pre = await __authorizeForTest({
    phase: 'pre',
    deviceId: 'probe',
    devicePublicJwk: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' },
    pairing: true
  })
  assert.equal(pre.ok, true)
  const secret = (pre as { pairingSecret: string }).pairingSecret

  const attempt = (deviceId: string) =>
    __authorizeForTest({
      phase: 'final',
      deviceId,
      devicePublicJwk: { kty: 'EC', crv: 'P-256', x: deviceId, y: deviceId },
      deviceName: deviceId,
      pairing: true,
      pairingSecret: secret,
      wantOrcaOffer: false
    })

  // Two devices race with the same link.
  const [a, b] = await Promise.all([attempt('phone-a'), attempt('phone-b')])
  assert.equal([a, b].filter((v) => v.ok).length, 1, 'exactly one device may pair')
  const loser = (a.ok ? b : a) as { ok: false; code?: string }
  assert.equal(loser.code, 'pairing-invalid')

  // A later device with the same link is refused too, and the link is gone from the panel.
  const later = await attempt('phone-c')
  assert.equal(later.ok, false)
  const state = (await worker.request('relay.state')) as RelayStateDto
  assert.equal(state.host.shareCode, null)
  assert.equal(state.host.pairedDevices.length, 1)

  // The paired device keeps working without the link.
  const winner = a.ok ? 'phone-a' : 'phone-b'
  const reconnect = await __authorizeForTest({
    phase: 'final',
    deviceId: winner,
    devicePublicJwk: { kty: 'EC', crv: 'P-256', x: winner, y: winner },
    deviceName: winner,
    pairing: false,
    pairingSecret: null,
    wantOrcaOffer: false
  })
  assert.equal(reconnect.ok, true)
  await worker.deactivate()
})
