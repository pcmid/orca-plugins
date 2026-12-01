// Bidirectional OpenChamber-relay bridge for Orca-to-Orca remote access.
// - RelayHostBridge: outbound host-control + per-client host-data <-> local Orca WebSocket.
// - RelayClientTunnel: localhost WebSocket proxy <-> outbound relay client sockets.

import { randomBytes } from 'node:crypto'
import { LocalWsServer, type LocalWsConnection } from './local-ws-server.ts'
import {
  CLOSE_CONTROL_REPLACED,
  CLOSE_HOST_UNAVAILABLE,
  CLOSE_LIMIT_EXCEEDED,
  CLOSE_SERVICE_RESTART,
  PENDING_MAX_BYTES,
  PENDING_MAX_FRAMES,
  buildClientWsUrl,
  buildHostWsUrl,
  parseControlMessage,
  parseRelayRetire,
  relayHealthUrl,
  type HostIdentity
} from './relay-protocol.ts'

type QueuedFrame =
  | { isBinary: false; data: string; bytes: number }
  | { isBinary: true; data: Uint8Array<ArrayBuffer>; bytes: number }

class FrameQueue {
  private frames: QueuedFrame[] = []
  private totalBytes = 0

  push(frame: QueuedFrame): boolean {
    if (this.frames.length + 1 > PENDING_MAX_FRAMES || this.totalBytes + frame.bytes > PENDING_MAX_BYTES) {
      return false
    }
    this.frames.push(frame)
    this.totalBytes += frame.bytes
    return true
  }

  drain(send: (frame: QueuedFrame) => boolean): boolean {
    const batch = this.frames
    this.frames = []
    this.totalBytes = 0
    for (const frame of batch) {
      if (!send(frame)) return false
    }
    return true
  }

  clear(): void {
    this.frames = []
    this.totalBytes = 0
  }
}

function sanitizeClientCloseCode(code: number): number {
  if (code === 1000 || (code >= 3000 && code <= 4999)) return code
  return 1000
}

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
  try {
    ws.close(sanitizeClientCloseCode(code), reason.slice(0, 120))
  } catch {
    try {
      ws.close()
    } catch {
      // ignore
    }
  }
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
  getLocalOrcaWsEndpoint: () => string
  onStateChange?: (snapshot: HostBridgeSnapshot) => void
  log?: (message: string) => void
  initialReconnectMs?: number
  maxReconnectMs?: number
}

type HostSession = {
  connectionId: string
  relayWs: WebSocket
  localWs: WebSocket
  toLocalQueue: FrameQueue
  toRelayQueue: FrameQueue
  closed: boolean
}

export class RelayHostBridge {
  private readonly options: RelayHostBridgeOptions
  private readonly sessions = new Map<string, HostSession>()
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
      activeConnections: this.sessions.size,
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
    // Validate local Orca endpoint eagerly so user gets immediate feedback if Orca WS isn't up.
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

    for (const connectionId of [...this.sessions.keys()]) {
      this.closeSession(connectionId, 1001, 'Host stopped')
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
        this.closeSession(msg.connectionId, 1001, 'Client disconnected')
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
    if (this.sessions.has(connectionId)) {
      this.closeSession(connectionId, 1000, 'Replaced')
    }

    let localEndpoint: string
    let dataUrl: string
    try {
      localEndpoint = this.options.getLocalOrcaWsEndpoint()
      this.localOrcaEndpoint = localEndpoint
      dataUrl = await buildHostWsUrl(
        this.options.relayUrl,
        this.options.identity,
        'host-data',
        connectionId
      )
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err)
      this.options.log?.(`Failed to attach connection ${connectionId}: ${this.lastError}`)
      this.emitChange()
      return
    }

    if (this.stopping) return

    const relayWs = new WebSocket(dataUrl)
    relayWs.binaryType = 'arraybuffer'
    const localWs = new WebSocket(localEndpoint)
    localWs.binaryType = 'arraybuffer'

    const session: HostSession = {
      connectionId,
      relayWs,
      localWs,
      toLocalQueue: new FrameQueue(),
      toRelayQueue: new FrameQueue(),
      closed: false
    }
    this.sessions.set(connectionId, session)
    this.totalConnections += 1
    this.emitChange()

    let relayRetired: { code: number; reason: string } | null = null

    const forwardToLocal = (frame: QueuedFrame): boolean => {
      if (localWs.readyState !== WebSocket.OPEN) return false
      try {
        localWs.send(frame.data)
        this.bytesUp += frame.bytes
        return true
      } catch {
        return false
      }
    }

    const forwardToRelay = (frame: QueuedFrame): boolean => {
      if (relayWs.readyState !== WebSocket.OPEN) return false
      try {
        relayWs.send(frame.data)
        this.bytesDown += frame.bytes
        return true
      } catch {
        return false
      }
    }

    localWs.addEventListener('open', () => {
      if (session.closed) return
      if (!session.toLocalQueue.drain(forwardToLocal)) {
        this.closeSession(connectionId, 1011, 'Failed flushing frames to local Orca')
      }
    })

    relayWs.addEventListener('open', () => {
      if (session.closed) return
      if (!session.toRelayQueue.drain(forwardToRelay)) {
        this.closeSession(connectionId, 1011, 'Failed flushing frames to relay')
      }
    })

    relayWs.addEventListener('message', (event) => {
      if (session.closed) return
      if (typeof event.data === 'string') {
        const retire = parseRelayRetire(event.data)
        if (retire) {
          relayRetired = { code: retire.code, reason: retire.reason }
          this.closeSession(connectionId, retire.code, retire.reason)
          return
        }
        const frame: QueuedFrame = {
          isBinary: false,
          data: event.data,
          bytes: Buffer.byteLength(event.data, 'utf8')
        }
        if (localWs.readyState === WebSocket.OPEN) {
          if (!forwardToLocal(frame)) {
            this.closeSession(connectionId, 1011, 'Local Orca send failed')
          }
        } else if (!session.toLocalQueue.push(frame)) {
          this.closeSession(connectionId, CLOSE_HOST_UNAVAILABLE, 'Local Orca buffer overflow')
        }
        return
      }
      const bytes = toUint8Array(event.data)
      if (!bytes) return
      const frame: QueuedFrame = { isBinary: true, data: bytes, bytes: bytes.byteLength }
      if (localWs.readyState === WebSocket.OPEN) {
        if (!forwardToLocal(frame)) {
          this.closeSession(connectionId, 1011, 'Local Orca send failed')
        }
      } else if (!session.toLocalQueue.push(frame)) {
        this.closeSession(connectionId, CLOSE_HOST_UNAVAILABLE, 'Local Orca buffer overflow')
      }
    })

    localWs.addEventListener('message', (event) => {
      if (session.closed) return
      if (typeof event.data === 'string') {
        const frame: QueuedFrame = {
          isBinary: false,
          data: event.data,
          bytes: Buffer.byteLength(event.data, 'utf8')
        }
        if (relayWs.readyState === WebSocket.OPEN) {
          if (!forwardToRelay(frame)) {
            this.closeSession(connectionId, 1011, 'Relay send failed')
          }
        } else if (!session.toRelayQueue.push(frame)) {
          this.closeSession(connectionId, 1011, 'Relay send buffer overflow')
        }
        return
      }
      const bytes = toUint8Array(event.data)
      if (!bytes) return
      const frame: QueuedFrame = { isBinary: true, data: bytes, bytes: bytes.byteLength }
      if (relayWs.readyState === WebSocket.OPEN) {
        if (!forwardToRelay(frame)) {
          this.closeSession(connectionId, 1011, 'Relay send failed')
        }
      } else if (!session.toRelayQueue.push(frame)) {
        this.closeSession(connectionId, 1011, 'Relay send buffer overflow')
      }
    })

    relayWs.addEventListener('close', (event) => {
      this.closeSession(
        connectionId,
        relayRetired?.code ?? event.code,
        relayRetired?.reason || event.reason || ''
      )
    })
    relayWs.addEventListener('error', () => {
      this.closeSession(connectionId, 1011, 'Relay data socket error')
    })

    localWs.addEventListener('close', (event) => {
      this.closeSession(connectionId, event.code, event.reason)
    })
    localWs.addEventListener('error', () => {
      this.closeSession(connectionId, 1011, 'Local Orca socket error')
    })
  }

  private closeSession(connectionId: string, code: number, reason: string): void {
    const session = this.sessions.get(connectionId)
    if (!session || session.closed) return
    session.closed = true
    this.sessions.delete(connectionId)
    session.toLocalQueue.clear()
    session.toRelayQueue.clear()
    safeCloseWebSocket(session.relayWs, code, reason)
    safeCloseWebSocket(session.localWs, code, reason)
    this.emitChange()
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
  onStateChange?: (snapshot: ClientTunnelSnapshot) => void
  log?: (message: string) => void
}

export class RelayClientTunnel {
  private readonly options: RelayClientTunnelOptions
  private server: LocalWsServer | null = null
  private readonly activeRelaySockets = new Set<WebSocket>()
  private status: ClientTunnelStatus = 'stopped'
  private boundPort: number
  private totalConnections = 0
  private bytesUp = 0
  private bytesDown = 0
  private lastError: string | null = null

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
      activeConnections: this.activeRelaySockets.size,
      totalConnections: this.totalConnections,
      bytesUp: this.bytesUp,
      bytesDown: this.bytesDown,
      lastError: this.lastError
    }
  }

  async start(): Promise<number> {
    if (this.server) return this.boundPort

    const server = new LocalWsServer({
      port: this.options.localPort,
      host: '127.0.0.1',
      onConnection: (localConn) => this.handleLocalConnection(localConn)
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

  async stop(): Promise<void> {
    const server = this.server
    this.server = null
    for (const ws of [...this.activeRelaySockets]) {
      safeCloseWebSocket(ws, 1001, 'Tunnel stopped')
    }
    this.activeRelaySockets.clear()
    if (server) {
      await server.close()
    }
    this.status = 'stopped'
    this.emitChange()
  }

  private handleLocalConnection(localConn: LocalWsConnection): void {
    const connectionId = `conn_${randomBytes(8).toString('hex')}`
    let relayUrl: string
    try {
      relayUrl = buildClientWsUrl(this.options.relayUrl, this.options.serverId, connectionId)
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err)
      localConn.close(1011, this.lastError)
      this.emitChange()
      return
    }

    const relayWs = new WebSocket(relayUrl)
    relayWs.binaryType = 'arraybuffer'
    this.activeRelaySockets.add(relayWs)
    this.totalConnections += 1
    this.emitChange()

    const toRelayQueue = new FrameQueue()
    let closed = false
    let retired: { code: number; reason: string } | null = null

    const teardown = (code: number, reason: string) => {
      if (closed) return
      closed = true
      toRelayQueue.clear()
      this.activeRelaySockets.delete(relayWs)
      safeCloseWebSocket(relayWs, code, reason)
      localConn.close(code, reason)
      this.emitChange()
    }

    const sendToRelay = (frame: QueuedFrame): boolean => {
      if (relayWs.readyState !== WebSocket.OPEN) return false
      try {
        relayWs.send(frame.data)
        this.bytesUp += frame.bytes
        return true
      } catch {
        return false
      }
    }

    relayWs.addEventListener('open', () => {
      if (closed) return
      if (!toRelayQueue.drain(sendToRelay)) {
        teardown(1011, 'Failed flushing queued frames to relay')
      }
    })

    localConn.onMessage((data, isBinary) => {
      if (closed) return
      const frame: QueuedFrame = isBinary
        ? (() => {
            const bytes = toUint8Array(data)!
            return { isBinary: true, data: bytes, bytes: bytes.byteLength }
          })()
        : {
            isBinary: false,
            data: data as string,
            bytes: Buffer.byteLength(data as string, 'utf8')
          }

      if (relayWs.readyState === WebSocket.OPEN) {
        if (!sendToRelay(frame)) {
          teardown(1011, 'Failed sending frame to relay')
        }
      } else if (!toRelayQueue.push(frame)) {
        teardown(CLOSE_HOST_UNAVAILABLE, 'Relay connect buffer overflow')
      }
    })

    relayWs.addEventListener('message', (event) => {
      if (closed) return
      if (typeof event.data === 'string') {
        const retire = parseRelayRetire(event.data)
        if (retire) {
          retired = { code: retire.code, reason: retire.reason }
          if (retire.code === CLOSE_LIMIT_EXCEEDED) {
            this.lastError = `Relay limit exceeded (4029): ${retire.reason || 'too many clients'}`
          } else if (retire.code === CLOSE_HOST_UNAVAILABLE) {
            this.lastError = 'Remote host is unavailable (4008)'
          } else if (retire.code === CLOSE_SERVICE_RESTART) {
            this.lastError = 'Remote host went away; waiting for Orca reconnect (1012)'
          }
          teardown(retire.code, retire.reason)
          return
        }
        this.bytesDown += Buffer.byteLength(event.data, 'utf8')
        if (!localConn.sendText(event.data)) {
          teardown(1011, 'Failed forwarding text frame to local Orca')
        }
        return
      }
      const bytes = toUint8Array(event.data)
      if (!bytes) return
      this.bytesDown += bytes.byteLength
      if (!localConn.sendBinary(bytes)) {
        teardown(1011, 'Failed forwarding binary frame to local Orca')
      }
    })

    localConn.onClose((code, reason) => {
      teardown(code, reason)
    })

    relayWs.addEventListener('close', (event) => {
      const code = retired?.code ?? event.code
      const reason = retired?.reason || event.reason || ''
      if (code === CLOSE_LIMIT_EXCEEDED) {
        this.lastError = `Relay rate/concurrency limit hit (4029)`
      } else if (code === CLOSE_HOST_UNAVAILABLE) {
        this.lastError = 'Remote host unavailable (4008)'
      }
      teardown(code, reason)
    })

    relayWs.addEventListener('error', () => {
      this.lastError = `Relay socket error for ${this.options.name}`
      teardown(1011, 'Relay socket error')
    })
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
