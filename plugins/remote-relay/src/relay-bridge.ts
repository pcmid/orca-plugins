// Bidirectional E2EE multiplexed OpenChamber-relay bridge for Orca.
// - RelayHostBridge: accepts multiplexed E2EE tunnels over OpenChamber relay and forwards
//   both Orca Web HTTP static assets (web-index.html + ./assets/*) and Orca WebSocket traffic
//   to the local Orca runtime (127.0.0.1:<port>).
// - RelayClientTunnel: maintains ONE persistent E2EE multiplexed tunnel per remote Orca and
//   exposes a localhost RFC 6455 WebSocket proxy for the local Orca runtime.

import {
  acceptHostTunnel,
  connectClientTunnel,
  type AuthorizeDeviceContext,
  type AuthorizeDeviceVerdict,
  type CryptoIdentity,
  type MuxConnection,
  type MuxHttpRequest,
  type MuxHttpResponder,
  type MuxWebSocket
} from '../launcher/tunnel.js'
import { LocalWsServer, type LocalWsConnection } from './local-ws-server.ts'
import {
  CLOSE_CONTROL_REPLACED,
  buildHostWsUrl,
  parseControlMessage,
  relayHealthUrl,
  type HostIdentity
} from './relay-protocol.ts'

const HOP_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'cookie',
  'origin',
  'referer',
  'content-encoding',
  'content-length',
  'set-cookie',
  'x-frame-options'
])

function toUint8Array(data: unknown): Uint8Array<ArrayBuffer> | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) {
    const out = new Uint8Array(data.byteLength)
    out.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
    return out
  }
  return null
}

function safeCloseWebSocket(ws: WebSocket | null, code = 1000, reason = ''): void {
  if (!ws) return
  if (ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) return
  const safeCode = code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000
  try {
    ws.close(safeCode, reason.slice(0, 120))
  } catch {
    try {
      ws.close()
    } catch {
      // ignore
    }
  }
}

function wsEndpointToHttpOrigin(wsEndpoint: string): string {
  const url = new URL(wsEndpoint)
  url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:'
  url.pathname = ''
  url.search = ''
  url.hash = ''
  return url.toString().replace(/\/$/, '')
}

function sanitizeResponseHeaders(headers: Headers): Array<[string, string]> {
  const out: Array<[string, string]> = []
  headers.forEach((rawValue, rawName) => {
    const name = rawName.toLowerCase()
    if (HOP_HEADERS.has(name)) return
    const value =
      name === 'content-security-policy'
        ? rawValue
            .split(';')
            .filter((part) => !/^\s*frame-ancestors\b/i.test(part))
            .join(';')
        : rawValue
    out.push([name, value])
  })
  return out
}

export type HostBridgeStatus = 'stopped' | 'connecting' | 'connected' | 'reconnecting' | 'error'

export type HostBridgeSnapshot = {
  status: HostBridgeStatus
  relayUrl: string | null
  serverId: string | null
  localOrcaEndpoint: string | null
  activeConnections: number
  totalConnections: number
  bytesUp: number
  bytesDown: number
  connectedAt: number | null
  lastError: string | null
}

export type RelayHostBridgeOptions = {
  relayUrl: string
  identity: HostIdentity
  hostName?: string
  getLocalOrcaWsEndpoint: () => string
  authorizeDevice: (
    ctx: AuthorizeDeviceContext
  ) => AuthorizeDeviceVerdict | Promise<AuthorizeDeviceVerdict>
  onStateChange?: (snapshot: HostBridgeSnapshot) => void
  log?: (message: string) => void
  initialReconnectMs?: number
  maxReconnectMs?: number
}

export class RelayHostBridge {
  private readonly options: RelayHostBridgeOptions
  private readonly tunnels = new Map<string, MuxConnection>()
  private controlWs: WebSocket | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectAttempt = 0
  private stopping = false

  private status: HostBridgeStatus = 'stopped'
  private localOrcaEndpoint: string | null = null
  private totalConnections = 0
  private bytesUp = 0
  private bytesDown = 0
  private connectedAt: number | null = null
  private lastError: string | null = null

  constructor(options: RelayHostBridgeOptions) {
    this.options = options
  }

  snapshot(): HostBridgeSnapshot {
    return {
      status: this.status,
      relayUrl: this.options.relayUrl,
      serverId: this.options.identity.serverId,
      localOrcaEndpoint: this.localOrcaEndpoint,
      activeConnections: this.tunnels.size,
      totalConnections: this.totalConnections,
      bytesUp: this.bytesUp,
      bytesDown: this.bytesDown,
      connectedAt: this.connectedAt,
      lastError: this.lastError
    }
  }

  async start(): Promise<void> {
    this.stopping = false
    this.reconnectAttempt = 0
    this.lastError = null
    this.localOrcaEndpoint = this.options.getLocalOrcaWsEndpoint()
    await this.connectControl()
  }

  async stop(): Promise<void> {
    this.stopping = true
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    const control = this.controlWs
    this.controlWs = null
    safeCloseWebSocket(control, 1000, 'Host stopped')

    for (const [connectionId, tunnel] of [...this.tunnels]) {
      this.tunnels.delete(connectionId)
      tunnel.close(1001, 'Host stopped')
    }
    this.status = 'stopped'
    this.connectedAt = null
    this.emitChange()
  }

  private async connectControl(): Promise<void> {
    if (this.stopping) return
    this.status = this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting'
    this.emitChange()

    let wsUrl: string
    try {
      wsUrl = await buildHostWsUrl(this.options.relayUrl, this.options.identity, 'host-control')
    } catch (err) {
      this.status = 'error'
      this.lastError = err instanceof Error ? err.message : String(err)
      this.emitChange()
      return
    }

    if (this.stopping) return
    const ws = new WebSocket(wsUrl)
    ws.binaryType = 'arraybuffer'
    this.controlWs = ws
    let retired: { code: number; reason: string } | null = null

    ws.addEventListener('open', () => {
      if (this.controlWs !== ws || this.stopping) {
        safeCloseWebSocket(ws, 1000, 'Superseded')
        return
      }
      this.reconnectAttempt = 0
      this.status = 'connected'
      this.connectedAt = Date.now()
      this.lastError = null
      this.options.log?.(`host-control connected (serverId=${this.options.identity.serverId})`)
      this.emitChange()
    })

    ws.addEventListener('message', (event) => {
      if (this.controlWs !== ws || this.stopping) return
      if (typeof event.data !== 'string') return
      const msg = parseControlMessage(event.data)
      if (!msg) return
      if (msg.type === 'relay-retire') {
        retired = { code: msg.code, reason: msg.reason }
        safeCloseWebSocket(ws, 1000, 'Retiring')
        return
      }
      if (msg.type === 'sync') {
        for (const connectionId of msg.connectionIds) {
          void this.attachConnection(connectionId)
        }
        return
      }
      if (msg.type === 'connected') {
        void this.attachConnection(msg.connectionId)
        return
      }
      if (msg.type === 'disconnected') {
        const existing = this.tunnels.get(msg.connectionId)
        if (existing) {
          this.tunnels.delete(msg.connectionId)
          existing.close(1001, 'Client disconnected')
          this.emitChange()
        }
      }
    })

    ws.addEventListener('error', () => {
      if (this.controlWs !== ws || this.stopping) return
      this.lastError = 'Relay control connection error'
      this.emitChange()
    })

    ws.addEventListener('close', (event) => {
      if (this.controlWs === ws) {
        this.controlWs = null
      }
      if (this.stopping) return

      const code = retired?.code ?? event.code
      const reason = retired?.reason || event.reason || ''
      this.connectedAt = null

      if (code === CLOSE_CONTROL_REPLACED) {
        this.status = 'error'
        this.lastError = 'Replaced by another host using the same relay identity (code 4001)'
        this.options.log?.(this.lastError)
        this.emitChange()
        return
      }

      this.lastError = reason
        ? `Control socket closed (${code}: ${reason})`
        : `Control socket closed (code ${code})`
      this.scheduleReconnect()
    })
  }

  private scheduleReconnect(): void {
    if (this.stopping || this.reconnectTimer !== null) return
    const baseMs = this.options.initialReconnectMs ?? 1000
    const maxMs = this.options.maxReconnectMs ?? 30_000
    const delay = Math.min(maxMs, baseMs * Math.pow(2, this.reconnectAttempt))
    this.reconnectAttempt += 1
    this.status = 'reconnecting'
    this.emitChange()

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (!this.stopping) {
        void this.connectControl()
      }
    }, delay)
  }

  private async attachConnection(connectionId: string): Promise<void> {
    if (this.stopping) return
    const prev = this.tunnels.get(connectionId)
    if (prev) {
      this.tunnels.delete(connectionId)
      prev.close(1000, 'Replaced')
    }

    let dataUrl: string
    try {
      this.localOrcaEndpoint = this.options.getLocalOrcaWsEndpoint()
      dataUrl = await buildHostWsUrl(
        this.options.relayUrl,
        this.options.identity,
        'host-data',
        connectionId
      )
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err)
      this.options.log?.(`Failed to attach ${connectionId}: ${this.lastError}`)
      this.emitChange()
      return
    }

    if (this.stopping) return
    const ws = new WebSocket(dataUrl)
    ws.binaryType = 'arraybuffer'

    try {
      const hostIdentity: CryptoIdentity = {
        id: this.options.identity.serverId,
        serverId: this.options.identity.serverId,
        publicJwk: this.options.identity.publicJwk,
        privateKey: this.options.identity.privateKey,
        privateJwk: this.options.identity.privateJwk
      }

      const tunnel = await acceptHostTunnel(ws, {
        hostIdentity,
        hostName: this.options.hostName ?? 'orca-host',
        authorizeDevice: this.options.authorizeDevice,
        onHttpRequest: (req, responder) => this.forwardLocalHttp(req, responder),
        onWebSocketOpen: (path, muxWs) => this.forwardLocalWebSocket(path, muxWs),
        onTraffic: ({ up, down }) => {
          this.bytesDown += up
          this.bytesUp += down
        },
        onClose: () => {
          if (this.tunnels.get(connectionId) === tunnel) {
            this.tunnels.delete(connectionId)
            this.emitChange()
          }
        }
      })

      if (this.stopping) {
        tunnel.close(1001, 'Host stopped')
        return
      }

      this.tunnels.set(connectionId, tunnel)
      this.totalConnections += 1
      this.emitChange()
    } catch (err) {
      this.options.log?.(
        `Rejected or failed tunnel ${connectionId}: ${err instanceof Error ? err.message : String(err)}`
      )
    }
  }

  private async forwardLocalHttp(req: MuxHttpRequest, responder: MuxHttpResponder): Promise<void> {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      responder.sendError(405, 'Method Not Allowed')
      return
    }

    let localEndpoint: string
    try {
      localEndpoint = this.options.getLocalOrcaWsEndpoint()
      this.localOrcaEndpoint = localEndpoint
    } catch (err) {
      responder.sendError(503, err instanceof Error ? err.message : 'Local Orca unavailable')
      return
    }

    const origin = wsEndpointToHttpOrigin(localEndpoint)
    const rawPath = req.path.startsWith('/') ? req.path : `/${req.path}`
    const normalizedPath = rawPath === '/' || rawPath === '' ? '/web-index.html' : rawPath
    const targetUrl = `${origin}${normalizedPath}`

    const forwardHeaders: Record<string, string> = {}
    for (const [k, v] of req.headers) {
      const lower = k.toLowerCase()
      if (HOP_HEADERS.has(lower) || lower === 'accept-encoding') continue
      forwardHeaders[lower] = v
    }

    try {
      const res = await fetch(targetUrl, {
        method: req.method,
        headers: forwardHeaders,
        redirect: 'manual',
        signal: req.signal
      })
      const headers = sanitizeResponseHeaders(res.headers)
      if (req.method === 'HEAD' || res.status === 204 || res.status === 304) {
        await responder.sendResponse({
          status: res.status,
          statusText: res.statusText,
          headers,
          body: null
        })
        return
      }
      const bodyBytes = new Uint8Array(await res.arrayBuffer())
      await responder.sendResponse({
        status: res.status,
        statusText: res.statusText,
        headers,
        body: bodyBytes
      })
    } catch (err) {
      if (req.signal.aborted) return
      responder.sendError(502, err instanceof Error ? err.message : 'Local Orca HTTP request failed')
    }
  }

  private async forwardLocalWebSocket(path: string, muxWs: MuxWebSocket): Promise<void> {
    const base = this.options.getLocalOrcaWsEndpoint()
    this.localOrcaEndpoint = base
    const wsUrl = path && path !== '/' ? `${base}${path.startsWith('/') ? path : `/${path}`}` : base

    const localWs = new WebSocket(wsUrl)
    localWs.binaryType = 'arraybuffer'

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        safeCloseWebSocket(localWs, 1006, 'Local Orca WS open timeout')
        reject(new Error('Local Orca WebSocket open timeout'))
      }, 10_000)

      localWs.addEventListener(
        'open',
        () => {
          clearTimeout(timer)
          resolve()
        },
        { once: true }
      )
      localWs.addEventListener(
        'error',
        () => {
          clearTimeout(timer)
          reject(new Error('Failed connecting to local Orca WebSocket'))
        },
        { once: true }
      )
      localWs.addEventListener(
        'close',
        (ev) => {
          clearTimeout(timer)
          reject(new Error(ev.reason || `Local Orca closed before open (${ev.code})`))
        },
        { once: true }
      )
    })

    muxWs.onmessage = (data) => {
      if (localWs.readyState !== WebSocket.OPEN) return
      try {
        localWs.send(data)
      } catch {
        muxWs.close(1011, 'Local Orca send failed')
      }
    }

    muxWs.onclose = (code, reason) => {
      safeCloseWebSocket(localWs, code, reason)
    }

    localWs.addEventListener('message', (event) => {
      if (muxWs.readyState !== 1) return
      if (typeof event.data === 'string') {
        muxWs.send(event.data)
      } else {
        const bytes = toUint8Array(event.data)
        if (bytes) muxWs.send(bytes)
      }
    })

    localWs.addEventListener('close', (event) => {
      muxWs.close(event.code, event.reason)
    })
    localWs.addEventListener('error', () => {
      muxWs.close(1011, 'Local Orca WebSocket error')
    })
  }

  private emitChange(): void {
    this.options.onStateChange?.(this.snapshot())
  }
}

export type ClientTunnelStatus = 'stopped' | 'listening' | 'error'

export type ClientTunnelSnapshot = {
  id: string
  name: string
  relayUrl: string
  serverId: string
  localPort: number
  localEndpoint: string
  environmentName: string
  status: ClientTunnelStatus
  activeConnections: number
  totalConnections: number
  bytesUp: number
  bytesDown: number
  lastError: string | null
}

export type RelayClientTunnelOptions = {
  id: string
  name: string
  relayUrl: string
  serverId: string
  localPort: number
  environmentName: string
  deviceIdentity: CryptoIdentity
  deviceName?: string
  onStateChange?: (snapshot: ClientTunnelSnapshot) => void
  log?: (message: string) => void
}

export class RelayClientTunnel {
  private readonly options: RelayClientTunnelOptions
  private server: LocalWsServer | null = null
  private tunnel: MuxConnection | null = null
  private connecting: Promise<MuxConnection> | null = null
  private readonly activeStreams = new Set<MuxWebSocket>()
  private status: ClientTunnelStatus = 'stopped'
  private boundPort: number
  private totalConnections = 0
  private bytesUp = 0
  private bytesDown = 0
  private lastError: string | null = null
  private stopping = false

  constructor(options: RelayClientTunnelOptions) {
    this.options = options
    this.boundPort = options.localPort
  }

  snapshot(): ClientTunnelSnapshot {
    return {
      id: this.options.id,
      name: this.options.name,
      relayUrl: this.options.relayUrl,
      serverId: this.options.serverId,
      localPort: this.boundPort,
      localEndpoint: `ws://127.0.0.1:${this.boundPort}`,
      environmentName: this.options.environmentName,
      status: this.status,
      activeConnections: this.activeStreams.size,
      totalConnections: this.totalConnections,
      bytesUp: this.bytesUp,
      bytesDown: this.bytesDown,
      lastError: this.lastError
    }
  }

  async start(): Promise<number> {
    if (this.server) return this.boundPort
    this.stopping = false

    const server = new LocalWsServer({
      port: this.options.localPort,
      host: '127.0.0.1',
      onConnection: (localConn) => {
        void this.handleLocalConnection(localConn)
      }
    })

    try {
      this.boundPort = await server.listen()
      this.server = server
      this.status = 'listening'
      this.lastError = null
      this.options.log?.(
        `Client tunnel "${this.options.name}" listening on ws://127.0.0.1:${this.boundPort} -> ${this.options.serverId}`
      )
      this.emitChange()
      return this.boundPort
    } catch (err) {
      this.status = 'error'
      this.lastError = err instanceof Error ? err.message : String(err)
      this.emitChange()
      throw err
    }
  }

  /** Performs the initial Layer 2 E2EE pairing handshake with `pairingSecret` and returns the host's Orca pairing offer. */
  async pair(pairingSecret: string): Promise<string | null> {
    const conn = await this.ensureTunnel(pairingSecret)
    if (!conn.isOpen) {
      throw new Error('Tunnel closed immediately after pairing')
    }
    return conn.meta.orcaPairingCode ?? null
  }

  async stop(): Promise<void> {
    this.stopping = true
    const server = this.server
    this.server = null
    for (const stream of [...this.activeStreams]) {
      stream.close(1001, 'Tunnel stopped')
    }
    this.activeStreams.clear()
    if (this.tunnel) {
      const t = this.tunnel
      this.tunnel = null
      t.close(1001, 'Tunnel stopped')
    }
    if (server) {
      await server.close()
    }
    this.status = 'stopped'
    this.emitChange()
  }

  private async ensureTunnel(pairingSecret: string | null = null): Promise<MuxConnection> {
    if (this.tunnel?.isOpen) return this.tunnel
    if (this.connecting) return this.connecting

    const run = connectClientTunnel({
      relayUrl: this.options.relayUrl,
      serverId: this.options.serverId,
      deviceIdentity: this.options.deviceIdentity,
      deviceName: this.options.deviceName ?? 'orca-desktop',
      pairingSecret,
      onTraffic: ({ up, down }) => {
        this.bytesUp += up
        this.bytesDown += down
      },
      onClose: (code, reason) => {
        if (this.tunnel === conn) {
          this.tunnel = null
        }
        if (!this.stopping && code !== 1000) {
          this.lastError = reason || `Relay tunnel closed (${code})`
        }
        this.emitChange()
      }
    })

    let conn: MuxConnection | null = null
    this.connecting = run
    try {
      conn = await run
      if (this.stopping) {
        conn.close(1001, 'Tunnel stopped')
        throw new Error('Tunnel stopped')
      }
      this.tunnel = conn
      this.lastError = null
      this.emitChange()
      return conn
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err)
      this.emitChange()
      throw err
    } finally {
      if (this.connecting === run) {
        this.connecting = null
      }
    }
  }

  private async handleLocalConnection(localConn: LocalWsConnection): Promise<void> {
    this.totalConnections += 1
    this.emitChange()

    const pendingLocalFrames: Array<string | Uint8Array<ArrayBuffer>> = []
    let muxWs: MuxWebSocket | null = null
    let closed = false

    const teardown = (code: number, reason: string) => {
      if (closed) return
      closed = true
      pendingLocalFrames.length = 0
      if (muxWs) {
        this.activeStreams.delete(muxWs)
        muxWs.close(code, reason)
        muxWs = null
      }
      localConn.close(code, reason)
      this.emitChange()
    }

    localConn.onMessage((data, isBinary) => {
      if (closed) return
      const payload = isBinary ? toUint8Array(data)! : (data as string)
      if (muxWs && muxWs.readyState === 1) {
        muxWs.send(payload)
      } else {
        if (pendingLocalFrames.length > 256) {
          teardown(1013, 'Local send queue overflow')
          return
        }
        pendingLocalFrames.push(payload)
      }
    })

    localConn.onClose((code, reason) => {
      teardown(code, reason)
    })

    let tunnel: MuxConnection
    try {
      tunnel = await this.ensureTunnel(null)
    } catch (err) {
      teardown(1011, err instanceof Error ? err.message : 'Failed to connect relay tunnel')
      return
    }
    if (closed) return

    const reqPath = localConn.req.url || '/'
    const stream = tunnel.openWebSocket(reqPath)
    muxWs = stream
    this.activeStreams.add(stream)
    this.emitChange()

    stream.onopen = () => {
      if (closed) return
      const queued = pendingLocalFrames.splice(0)
      for (const frame of queued) {
        stream.send(frame)
      }
    }

    stream.onmessage = (data, isBinary) => {
      if (closed) return
      if (isBinary) {
        if (!localConn.sendBinary(data as Uint8Array)) {
          teardown(1011, 'Local Orca binary write failed')
        }
      } else {
        if (!localConn.sendText(data as string)) {
          teardown(1011, 'Local Orca text write failed')
        }
      }
    }

    stream.onerror = (err) => {
      this.lastError = err.message
      teardown(1011, err.message)
    }

    stream.onclose = (code, reason) => {
      teardown(code, reason)
    }
  }

  private emitChange(): void {
    this.options.onStateChange?.(this.snapshot())
  }
}

export async function checkRelayHealth(
  relayUrl: string,
  timeoutMs = 5000
): Promise<{ ok: boolean; service?: string; status?: number; latencyMs: number; error?: string }> {
  const started = Date.now()
  let healthUrl: string
  try {
    healthUrl = relayHealthUrl(relayUrl)
  } catch (err) {
    return {
      ok: false,
      latencyMs: 0,
      error: err instanceof Error ? err.message : String(err)
    }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetch(healthUrl, { signal: controller.signal })
    const latencyMs = Date.now() - started
    if (!res.ok) {
      return { ok: false, status: res.status, latencyMs, error: `HTTP ${res.status}` }
    }
    const body = (await res.json().catch(() => null)) as { ok?: unknown; service?: unknown } | null
    return {
      ok: body?.ok === true,
      service: typeof body?.service === 'string' ? body.service : undefined,
      status: res.status,
      latencyMs,
      ...(body?.ok === true ? {} : { error: 'Unexpected /health response body' })
    }
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: err instanceof Error ? err.message : String(err)
    }
  } finally {
    clearTimeout(timer)
  }
}
