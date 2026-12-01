import { assert, test } from 'orca/testing'
import {
  buildClientWsUrl,
  buildHostWsUrl,
  buildSignaturePayload,
  deriveServerId,
  generateHostIdentity,
  importHostIdentity,
  normalizeRelayWsUrl,
  parseControlMessage,
  parseRelayRetire,
  relayHealthUrl,
  serializeHostIdentity,
  verifyRelayPayload
} from './relay-protocol.ts'
import {
  decodeOrcaPairingCode,
  decodeRelayShareCode,
  encodeOrcaPairingCode,
  encodeRelayShareCode,
  rewriteOrcaPairingEndpoint
} from './share-code.ts'

test('ECDSA P-256 host identity derives stable serverId and signs OpenChamber handshake', async () => {
  const id = await generateHostIdentity()
  assert.match(id.serverId, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(await deriveServerId(id.publicJwk), id.serverId)

  const restored = await importHostIdentity(serializeHostIdentity(id))
  assert.equal(restored.serverId, id.serverId)

  const ts = 1_700_000_000_000
  const controlUrl = new URL(
    await buildHostWsUrl('wss://relay.example.com', restored, 'host-control', undefined, ts)
  )
  assert.equal(controlUrl.pathname, '/ws')
  assert.equal(controlUrl.searchParams.get('v'), '1')
  assert.equal(controlUrl.searchParams.get('role'), 'host-control')
  assert.equal(controlUrl.searchParams.get('serverId'), id.serverId)
  assert.equal(controlUrl.searchParams.get('ts'), String(ts))
  assert.equal(controlUrl.searchParams.get('connectionId'), null)

  const controlSig = controlUrl.searchParams.get('sig')!
  const controlPayload = buildSignaturePayload(ts, id.serverId, 'host-control')
  assert.equal(await verifyRelayPayload(id.publicJwk, controlPayload, controlSig), true)
  assert.equal(await verifyRelayPayload(id.publicJwk, `${controlPayload}.tampered`, controlSig), false)

  const dataUrl = new URL(
    await buildHostWsUrl('https://relay.example.com/', restored, 'host-data', 'conn_abc123', ts)
  )
  assert.equal(dataUrl.protocol, 'wss:')
  assert.equal(dataUrl.searchParams.get('role'), 'host-data')
  assert.equal(dataUrl.searchParams.get('connectionId'), 'conn_abc123')
  const dataPayload = buildSignaturePayload(ts, id.serverId, 'host-data', 'conn_abc123')
  assert.equal(
    await verifyRelayPayload(id.publicJwk, dataPayload, dataUrl.searchParams.get('sig')!),
    true
  )
})

test('normalizes relay URLs and constructs client WS and health URLs', () => {
  assert.equal(normalizeRelayWsUrl('wss://relay.example.com'), 'wss://relay.example.com/ws')
  assert.equal(normalizeRelayWsUrl('wss://relay.example.com/ws'), 'wss://relay.example.com/ws')
  assert.equal(normalizeRelayWsUrl('https://relay.example.com/'), 'wss://relay.example.com/ws')
  assert.equal(normalizeRelayWsUrl('http://127.0.0.1:8788'), 'ws://127.0.0.1:8788/ws')
  assert.equal(relayHealthUrl('wss://relay.example.com/ws'), 'https://relay.example.com/health')
  assert.equal(relayHealthUrl('ws://127.0.0.1:8788'), 'http://127.0.0.1:8788/health')

  const clientUrl = new URL(buildClientWsUrl('wss://relay.example.com', 'srv_123', 'conn_456'))
  assert.equal(clientUrl.pathname, '/ws')
  assert.equal(clientUrl.searchParams.get('role'), 'client')
  assert.equal(clientUrl.searchParams.get('serverId'), 'srv_123')
  assert.equal(clientUrl.searchParams.get('connectionId'), 'conn_456')
})

test('parses OpenChamber control and Cloudflare relay-retire frames', () => {
  assert.deepEqual(parseControlMessage('{"type":"sync","connectionIds":["conn_1","conn_2"]}'), {
    type: 'sync',
    connectionIds: ['conn_1', 'conn_2']
  })
  assert.deepEqual(parseControlMessage('{"type":"connected","connectionId":"conn_1"}'), {
    type: 'connected',
    connectionId: 'conn_1'
  })
  assert.deepEqual(parseRelayRetire('{"type":"relay-retire","code":1012,"reason":"Host went away"}'), {
    type: 'relay-retire',
    code: 1012,
    reason: 'Host went away'
  })
  assert.equal(parseRelayRetire('{"type":"rpc","id":1}'), null)
  assert.equal(parseRelayRetire('not json'), null)
})

test('rewrites Orca pairing endpoint and encodes/decodes both orca-relay:// and HTTPS launcher links with 10-min expiry', () => {
  const originalOffer = {
    v: 2,
    endpoint: 'ws://192.168.1.42:6768',
    deviceToken: 'tok_secret_123',
    publicKeyB64: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
    pairedDeviceId: 'dev_1',
    scope: 'runtime',
    hostDescriptor: { installationId: '11111111-1111-4111-8111-111111111111' }
  }
  const orcaCode = encodeOrcaPairingCode(originalOffer)
  const rewrittenCode = rewriteOrcaPairingEndpoint(orcaCode, 'ws://127.0.0.1:16768')
  const rewritten = decodeOrcaPairingCode(rewrittenCode)

  assert.equal(rewritten.endpoint, 'ws://127.0.0.1:16768')
  assert.equal(rewritten.deviceToken, originalOffer.deviceToken)
  assert.equal(rewritten.publicKeyB64, originalOffer.publicKeyB64)

  const now = 1_700_000_000_000
  const shareCode = encodeRelayShareCode({
    v: 1,
    relayUrl: 'https://relay.example.com',
    serverId: 'server_abc_123',
    hostName: 'office-mac',
    pairingSecret: 'secret_pairing_token_1234',
    orcaPairingCode: orcaCode,
    nowMs: now
  })
  assert.ok(shareCode.startsWith('orca-relay://connect?code='))

  const decoded = decodeRelayShareCode(shareCode, { nowMs: now + 60_000 })
  assert.equal(decoded.relayUrl, 'wss://relay.example.com/ws')
  assert.equal(decoded.serverId, 'server_abc_123')
  assert.equal(decoded.pairingSecret, 'secret_pairing_token_1234')
  assert.equal(decoded.expiresAt, now + 10 * 60 * 1000)

  // Launcher HTTPS URL format (#pair=...)
  const launcherLink = encodeRelayShareCode({
    v: 1,
    relayUrl: 'wss://relay.example.com/ws',
    serverId: 'server_abc_123',
    hostName: 'office-mac',
    pairingSecret: 'secret_pairing_token_1234',
    orcaPairingCode: orcaCode,
    launcherUrl: 'https://orca-remote.example.com',
    nowMs: now
  })
  assert.ok(launcherLink.startsWith('https://orca-remote.example.com/#pair='))
  const decodedLauncher = decodeRelayShareCode(launcherLink, { nowMs: now + 1000 })
  assert.equal(decodedLauncher.serverId, 'server_abc_123')
  assert.equal(decodedLauncher.pairingSecret, 'secret_pairing_token_1234')

  // Expired after 10 minutes
  assert.throws(
    () => decodeRelayShareCode(shareCode, { nowMs: now + 10 * 60 * 1000 + 1 }),
    /expired/
  )

  const mobileCode = encodeOrcaPairingCode({ ...originalOffer, scope: 'mobile' })
  assert.throws(() => decodeOrcaPairingCode(mobileCode), /Mobile pairing codes/)
})
