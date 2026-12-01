import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaCliAdapter } from './orca-runtime.ts'
import type { RelayStateDto } from './protocol.ts'
import { encodeOrcaPairingCode, encodeRelayShareCode } from './share-code.ts'
import { createWorkerActivation, deactivate } from './worker.ts'

afterEach(async () => {
  await deactivate()
})

function makeFakeCli(added: Array<{ name: string; pairingCode: string }> = []): OrcaCliAdapter {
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
    createPairingOffer: async () => ({
      pairingCode: sampleOffer,
      endpoint: 'ws://127.0.0.1:6768',
      raw: { pairingCode: sampleOffer }
    }),
    addEnvironment: async (name, pairingCode) => {
      added.push({ name, pairingCode })
      return { id: `env_${name}`, name }
    },
    removeEnvironment: async () => undefined,
    listEnvironments: async () => [],
    getHostDisplayName: () => 'test-mac'
  }
}

test('worker saves settings, tests health, and connects/stops/removes a client tunnel', async () => {
  const addedEnvs: Array<{ name: string; pairingCode: string }> = []
  const host = mockHost({
    capabilities: ['storage:own', 'secrets:own', 'settings:own', 'notifications:show'],
    settings: {
      relayUrl: '',
      autoStartHost: false,
      autoStartTunnels: false,
      localPortRangeStart: 26768
    }
  })

  const worker = await mountWorker(
    {
      default: createWorkerActivation({
        cli: makeFakeCli(addedEnvs),
        healthCheck: async () => ({ ok: true, service: 'openchamber-relay', status: 200, latencyMs: 12 })
      }),
      deactivate
    },
    { host }
  )

  const initial = (await worker.request('relay.state')) as RelayStateDto
  assert.equal(initial.host.status, 'stopped')
  assert.equal(initial.tunnels.length, 0)

  const updated = (await worker.request('relay.settings.save', {
    relayUrl: 'https://relay.example.com'
  })) as RelayStateDto
  assert.equal(updated.relayUrl, 'wss://relay.example.com/ws')

  const health = await worker.request('relay.health', { relayUrl: 'https://relay.example.com' })
  assert.equal((health as { ok: boolean }).ok, true)

  const shareCode = encodeRelayShareCode({
    v: 1,
    relayUrl: 'wss://relay.example.com/ws',
    serverId: 'RemoteServerId_123456',
    hostName: 'office-mac',
    orcaPairingCode: encodeOrcaPairingCode({
      v: 2,
      endpoint: 'ws://192.168.1.50:6768',
      deviceToken: 'tok_remote_999',
      publicKeyB64: 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=',
      scope: 'runtime'
    })
  })

  const connected = (await worker.request('relay.tunnel.connect', {
    shareCode,
    registerInOrca: true
  })) as { tunnel: RelayStateDto['tunnels'][number]; registered: boolean; state: RelayStateDto }

  assert.equal(connected.registered, true)
  assert.equal(connected.tunnel.name, 'office-mac')
  assert.equal(connected.tunnel.status, 'listening')
  assert.equal(addedEnvs.length, 1)
  assert.equal(addedEnvs[0]!.name, 'office-mac')
  assert.ok(addedEnvs[0]!.pairingCode.startsWith('orca://pair?code='))

  const statusText = await worker.command('relay.status')
  assert.match(String(statusText), /Tunnels: 1\/1 listening/)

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
