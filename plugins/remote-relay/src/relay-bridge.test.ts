// End-to-end integration test covering the full 3-layer stack:
// Layer 1: OpenChamber relay (ECDSA P-256 auth, host-control/host-data/client, buffering)
// Layer 2: E2EE authenticated handshake (ECDH + ECDSA serverId check + AES-256-GCM + device pairing/revocation)
// Layer 3: Multiplexed HTTP (serving Orca web-index.html) + concurrent WebSocket streams (>64 KiB binary chunking) + RTT ping.

import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { assert, test } from 'orca/testing'
import {
  connectClientTunnel,
  generateIdentity,
  type AuthorizeDeviceContext
} from '../launcher/tunnel.js'
import { LocalWsConnection, LocalWsServer, type LocalWsConnection as WsConn } from './local-ws-server.ts'
import { RelayClientTunnel, RelayHostBridge } from './relay-bridge.ts'
import {
  base64UrlToText,
  buildSignaturePayload,
  deriveServerId,
  generateHostIdentity,
  verifyRelayPayload,
  type PublicKeyJwk
} from './relay-protocol.ts'

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

class TestOpenChamberRelay {
  private server: LocalWsServer
  private control: WsConn | null = null
  private dataSockets = new Map<string, WsConn>()
  private clients = new Map<string, WsConn>()
  private pending = new Map<string, Array<{ isBinary: boolean; data: string | Uint8Array }>>()

  constructor() {
    this.server = new LocalWsServer({
      port: 0,
      host: '127.0.0.1',
      onConnection: (conn) => {
        void this.handleConnection(conn)
      }
    })
  }

  async start(): Promise<string> {
    const port = await this.server.listen()
    return `ws://127.0.0.1:${port}/ws`
  }

  async stop(): Promise<void> {
    await this.server.close()
  }

  private async handleConnection(conn: WsConn): Promise<void> {
    const url = new URL(conn.req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname !== '/ws' || url.searchParams.get('v') !== '1') {
      conn.close(1008, 'Invalid path or version')
      return
    }
    const role = url.searchParams.get('role')
    const serverId = url.searchParams.get('serverId') ?? ''
    const connectionId = url.searchParams.get('connectionId') ?? ''

    if (role === 'host-control' || role === 'host-data') {
      const ts = Number(url.searchParams.get('ts'))
      const sig = url.searchParams.get('sig') ?? ''
      const pkRaw = url.searchParams.get('pk') ?? ''
      let jwk: PublicKeyJwk
      try {
        jwk = JSON.parse(base64UrlToText(pkRaw)) as PublicKeyJwk
      } catch {
        conn.close(1008, 'Bad pk')
        return
      }
      if ((await deriveServerId(jwk)) !== serverId) {
        conn.close(1008, 'serverId mismatch')
        return
      }
      const payload = buildSignaturePayload(ts, serverId, role, connectionId || null)
      if (!(await verifyRelayPayload(jwk, payload, sig))) {
        conn.close(1008, 'Invalid signature')
        return
      }

      if (role === 'host-control') {
        this.control = conn
        conn.sendText(JSON.stringify({ type: 'sync', connectionIds: [...this.clients.keys()] }))
        conn.onClose(() => {
          if (this.control === conn) this.control = null
        })
        return
      }

      this.dataSockets.set(connectionId, conn)
      conn.onMessage((data, isBinary) => {
        const client = this.clients.get(connectionId)
        if (!client) return
        if (isBinary) client.sendBinary(data as Uint8Array)
        else client.sendText(data as string)
      })
      conn.onClose(() => {
        this.dataSockets.delete(connectionId)
        this.clients.get(connectionId)?.close(1012, 'Host went away')
      })

      const queued = this.pending.get(connectionId)
      if (queued) {
        this.pending.delete(connectionId)
        for (const frame of queued) {
          if (frame.isBinary) conn.sendBinary(frame.data as Uint8Array)
          else conn.sendText(frame.data as string)
        }
      }
      return
    }

    if (role === 'client' && connectionId) {
      this.clients.set(connectionId, conn)
      conn.onMessage((data, isBinary) => {
        const hostData = this.dataSockets.get(connectionId)
        if (!hostData) {
          const list = this.pending.get(connectionId) ?? []
          list.push({ isBinary, data })
          this.pending.set(connectionId, list)
          return
        }
        if (isBinary) hostData.sendBinary(data as Uint8Array)
        else hostData.sendText(data as string)
      })
      conn.onClose(() => {
        this.clients.delete(connectionId)
        this.pending.delete(connectionId)
        const hostData = this.dataSockets.get(connectionId)
        if (hostData) {
          this.dataSockets.delete(connectionId)
          hostData.close(1001, 'Client disconnected')
        }
        this.control?.sendText(JSON.stringify({ type: 'disconnected', connectionId }))
      })
      this.control?.sendText(JSON.stringify({ type: 'connected', connectionId }))
      return
    }

    conn.close(1008, 'Unknown role')
  }
}

function waitForOpen(ws: WebSocket, timeoutMs = 4000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('WS open timeout')), timeoutMs)
    ws.addEventListener('open', () => {
      clearTimeout(timer)
      resolve()
    })
    ws.addEventListener('error', () => {
      clearTimeout(timer)
      reject(new Error('WS error before open'))
    })
  })
}

function waitForCondition(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const check = () => {
      if (predicate()) {
        resolve()
        return
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error('Condition timeout'))
        return
      }
      setTimeout(check, 20)
    }
    check()
  })
}

test('E2EE multiplexed tunnel handles pairing auth, Orca Web HTTP serving, and concurrent large WS streams', async () => {
  const relay = new TestOpenChamberRelay()
  const relayUrl = await relay.start()

  // Simulated local Orca runtime: serves BOTH HTTP (/web-index.html, /assets/app.js) AND WebSocket on the same port.
  const fakeRemoteOrca = createServer((req, res) => {
    if (req.url === '/web-index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end('<!doctype html><html><head><title>Orca Web</title></head><body>ok</body></html>')
      return
    }
    if (req.url === '/assets/app.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' })
      res.end('console.log("orca-web");')
      return
    }
    res.writeHead(404)
    res.end('not found')
  })
  fakeRemoteOrca.on('upgrade', (req, socket, head) => {
    const key = String(req.headers['sec-websocket-key'] ?? '')
    const accept = createHash('sha1').update(key + WS_MAGIC_GUID).digest('base64')
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    )
    const conn = new LocalWsConnection(req, socket, head)
    conn.onMessage((data, isBinary) => {
      if (!isBinary) {
        conn.sendText(`orca-ack:${data as string}`)
      } else {
        const src = data as Uint8Array
        const inverted = new Uint8Array(src.byteLength)
        for (let i = 0; i < src.byteLength; i += 1) inverted[i] = src[i]! ^ 0xff
        conn.sendBinary(inverted)
      }
    })
  })
  const remoteOrcaPort = await new Promise<number>((resolve, reject) => {
    fakeRemoteOrca.once('error', reject)
    fakeRemoteOrca.listen(0, '127.0.0.1', () => {
      const addr = fakeRemoteOrca.address()
      resolve(typeof addr === 'object' && addr ? addr.port : 0)
    })
  })

  const hostIdentity = await generateHostIdentity()
  const desktopDeviceIdentity = await generateIdentity()
  const phoneDeviceIdentity = await generateIdentity()
  const activePairingSecret = 'valid_10min_pairing_secret_xyz'
  const authorizedDevices = new Set<string>()

  const authorizeDevice = (ctx: AuthorizeDeviceContext) => {
    if (ctx.phase === 'pre') {
      if (!ctx.pairing) {
        return authorizedDevices.has(ctx.deviceId)
          ? { ok: true as const }
          : { ok: false as const, code: 'unknown-device', message: 'Not paired' }
      }
      return { ok: true as const, pairingSecret: activePairingSecret }
    }
    if (ctx.pairing) {
      if (ctx.pairingSecret !== activePairingSecret) {
        return { ok: false as const, code: 'pairing-invalid', message: 'Bad pairing secret' }
      }
      authorizedDevices.add(ctx.deviceId)
      return { ok: true as const }
    }
    return authorizedDevices.has(ctx.deviceId)
      ? { ok: true as const }
      : { ok: false as const, code: 'unknown-device', message: 'Revoked' }
  }

  const hostBridge = new RelayHostBridge({
    relayUrl,
    identity: hostIdentity,
    hostName: 'office-mac',
    getLocalOrcaWsEndpoint: () => `ws://127.0.0.1:${remoteOrcaPort}`,
    authorizeDevice
  })

  const clientTunnel = new RelayClientTunnel({
    id: 'tun_e2e',
    name: 'office-mac',
    relayUrl,
    serverId: hostIdentity.serverId,
    localPort: 0,
    environmentName: 'office-mac',
    deviceIdentity: desktopDeviceIdentity,
    deviceName: 'travel-mac'
  })

  let phoneTunnel: Awaited<ReturnType<typeof connectClientTunnel>> | null = null

  try {
    await hostBridge.start()
    await waitForCondition(() => hostBridge.snapshot().status === 'connected')

    // 1. Unpaired device with wrong pairing secret is rejected.
    await assert.rejects(
      () =>
        connectClientTunnel({
          relayUrl,
          serverId: hostIdentity.serverId,
          deviceIdentity: phoneDeviceIdentity,
          pairingSecret: 'wrong_secret_000',
          keepalive: false
        }),
      /pairing|decrypt|invalid/i
    )

    // 2. Phone browser pairs with valid secret, loads Orca Web HTML over HTTP tunnel, and runs RTT ping.
    phoneTunnel = await connectClientTunnel({
      relayUrl,
      serverId: hostIdentity.serverId,
      deviceIdentity: phoneDeviceIdentity,
      deviceName: 'iPhone Safari',
      pairingSecret: activePairingSecret,
      keepalive: false
    })
    assert.equal(phoneTunnel.meta.hostName, 'office-mac')
    assert.ok(authorizedDevices.has(phoneDeviceIdentity.id))

    const htmlRes = await phoneTunnel.request({ method: 'GET', path: '/web-index.html' })
    assert.equal(htmlRes.status, 200)
    const reader = htmlRes.body!.getReader()
    const chunks: Uint8Array[] = []
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
    }
    const html = new TextDecoder().decode(Buffer.concat(chunks))
    assert.ok(html.includes('<title>Orca Web</title>'))

    const rtt = await phoneTunnel.ping()
    assert.ok(rtt >= 0 && rtt < 5000)

    // 3. Desktop Orca pairs once, then multiplexes 2 concurrent local WS sockets (incl. 96 KiB binary frame) over ONE relay connection.
    const proxyPort = await clientTunnel.start()
    await clientTunnel.pair(activePairingSecret)
    assert.ok(authorizedDevices.has(desktopDeviceIdentity.id))

    const clientA = new WebSocket(`ws://127.0.0.1:${proxyPort}`)
    clientA.binaryType = 'arraybuffer'
    const receivedA: Array<string | Uint8Array> = []
    clientA.addEventListener('message', (ev) => {
      receivedA.push(typeof ev.data === 'string' ? ev.data : new Uint8Array(ev.data as ArrayBuffer))
    })

    const clientB = new WebSocket(`ws://127.0.0.1:${proxyPort}`)
    clientB.binaryType = 'arraybuffer'
    const receivedB: Array<string | Uint8Array> = []
    clientB.addEventListener('message', (ev) => {
      receivedB.push(typeof ev.data === 'string' ? ev.data : new Uint8Array(ev.data as ArrayBuffer))
    })

    await Promise.all([waitForOpen(clientA), waitForOpen(clientB)])

    clientA.send('hello-orca-e2ee-1')
    clientB.send('concurrent-stream-B')

    const bigPayload = new Uint8Array(96 * 1024)
    for (let i = 0; i < bigPayload.byteLength; i += 1) bigPayload[i] = i & 0xff
    clientA.send(bigPayload)

    await waitForCondition(() => receivedA.length >= 2 && receivedB.length >= 1)

    assert.equal(receivedA[0], 'orca-ack:hello-orca-e2ee-1')
    assert.equal(receivedB[0], 'orca-ack:concurrent-stream-B')

    const echoedBinary = receivedA[1] as Uint8Array
    assert.equal(echoedBinary.byteLength, bigPayload.byteLength)
    assert.equal(echoedBinary[0], 0xff)
    assert.equal(echoedBinary[bigPayload.byteLength - 1], ((bigPayload.byteLength - 1) & 0xff) ^ 0xff)

    clientA.close(1000)
    clientB.close(1000)
    assert.ok(hostBridge.snapshot().bytesUp > 96 * 1024)
    assert.ok(hostBridge.snapshot().bytesDown > 96 * 1024)
  } finally {
    phoneTunnel?.close(1000)
    await clientTunnel.stop()
    await hostBridge.stop()
    await new Promise<void>((resolve) => fakeRemoteOrca.close(() => resolve()))
    await relay.stop()
  }
})
