// End-to-end integration test:
// Simulated local Orca client -> RelayClientTunnel -> OpenChamber-compatible relay -> RelayHostBridge -> Simulated remote Orca server.

import { assert, test } from 'orca/testing'
import { LocalWsServer, type LocalWsConnection } from './local-ws-server.ts'
import { RelayClientTunnel, RelayHostBridge } from './relay-bridge.ts'
import {
  base64UrlToText,
  buildSignaturePayload,
  deriveServerId,
  generateHostIdentity,
  verifyRelayPayload,
  type PublicKeyJwk
} from './relay-protocol.ts'

/**
 * Minimal wire-accurate OpenChamber Layer-1 relay server for testing:
 * validates ECDSA P-256 signatures on host-* upgrades, emits sync/connected/disconnected,
 * buffers client frames until host-data attaches, and forwards text/binary frames verbatim.
 */
class TestOpenChamberRelay {
  private server: LocalWsServer
  private control: LocalWsConnection | null = null
  private dataSockets = new Map<string, LocalWsConnection>()
  private clients = new Map<string, LocalWsConnection>()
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

  sendRetireToClient(connectionId: string, code: number, reason: string): void {
    const client = this.clients.get(connectionId)
    client?.sendText(JSON.stringify({ type: 'relay-retire', code, reason }))
  }

  activeClientIds(): string[] {
    return [...this.clients.keys()]
  }

  private async handleConnection(conn: LocalWsConnection): Promise<void> {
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

function waitForCondition(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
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

test('bridges text, large binary (>64 KiB), and relay-retire end to end over OpenChamber relay', async () => {
  const relay = new TestOpenChamberRelay()
  const relayUrl = await relay.start()

  // Simulated remote Orca runtime WS server: echoes text with prefix, echoes binary byte-inverted.
  const fakeRemoteOrca = new LocalWsServer({
    port: 0,
    host: '127.0.0.1',
    onConnection: (conn) => {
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
    }
  })
  const remoteOrcaPort = await fakeRemoteOrca.listen()

  const identity = await generateHostIdentity()
  const hostBridge = new RelayHostBridge({
    relayUrl,
    identity,
    getLocalOrcaWsEndpoint: () => `ws://127.0.0.1:${remoteOrcaPort}`
  })
  const clientTunnel = new RelayClientTunnel({
    id: 'tun_e2e',
    name: 'remote-box',
    relayUrl,
    serverId: identity.serverId,
    localPort: 0,
    environmentName: 'remote-box'
  })

  try {
    await hostBridge.start()
    await waitForCondition(() => hostBridge.snapshot().status === 'connected')

    const proxyPort = await clientTunnel.start()

    // Connect two concurrent simulated local Orca client sockets to the localhost proxy.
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

    // 1. Send text frames immediately (exercising relay pre-attach buffering).
    clientA.send('hello-e2ee-frame-1')
    clientB.send('concurrent-stream-B')

    // 2. Send a 96 KiB binary frame (exercises RFC 6455 64-bit extended payload length).
    const bigPayload = new Uint8Array(96 * 1024)
    for (let i = 0; i < bigPayload.byteLength; i += 1) bigPayload[i] = i & 0xff
    clientA.send(bigPayload)

    await waitForCondition(() => receivedA.length >= 2 && receivedB.length >= 1)

    assert.equal(receivedA[0], 'orca-ack:hello-e2ee-frame-1')
    assert.equal(receivedB[0], 'orca-ack:concurrent-stream-B')

    const echoedBinary = receivedA[1] as Uint8Array
    assert.ok(echoedBinary instanceof Uint8Array)
    assert.equal(echoedBinary.byteLength, bigPayload.byteLength)
    assert.equal(echoedBinary[0], 0xff)
    assert.equal(echoedBinary[1], 0xfe)
    assert.equal(echoedBinary[bigPayload.byteLength - 1], ((bigPayload.byteLength - 1) & 0xff) ^ 0xff)

    // 3. Cloudflare relay-retire frame must NOT leak to Orca client, and must close the socket cleanly.
    const activeIds = relay.activeClientIds()
    assert.equal(activeIds.length, 2)
    const beforeCount = receivedA.length + receivedB.length
    const closePromise = new Promise<{ code: number; reason: string }>((resolve) => {
      const onClose = (ev: CloseEvent) => resolve({ code: ev.code, reason: ev.reason })
      clientA.addEventListener('close', onClose)
      clientB.addEventListener('close', onClose)
    })
    relay.sendRetireToClient(activeIds[0]!, 1012, 'Host went away')
    const closed = await closePromise
    assert.equal(closed.code, 1012)
    assert.equal(receivedA.length + receivedB.length, beforeCount)

    clientA.close(1000)
    clientB.close(1000)
    await waitForCondition(() => hostBridge.snapshot().activeConnections === 0)
    assert.ok(hostBridge.snapshot().bytesUp > 96 * 1024)
    assert.ok(hostBridge.snapshot().bytesDown > 96 * 1024)
  } finally {
    await clientTunnel.stop()
    await hostBridge.stop()
    await fakeRemoteOrca.close()
    await relay.stop()
  }
})
