// Zero-dependency RFC 6455 WebSocket server bound exclusively to localhost (127.0.0.1).
// Used by client-side relay tunnels to accept connections from the local Orca runtime.

import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { Duplex } from 'node:stream'

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const DEFAULT_MAX_PAYLOAD = 16 * 1024 * 1024 // 16 MiB (Orca maxPayload is 1 MiB)

const OP_CONT = 0x0
const OP_TEXT = 0x1
const OP_BINARY = 0x2
const OP_CLOSE = 0x8
const OP_PING = 0x9
const OP_PONG = 0xa

export type WsFrameHandler = (data: string | Uint8Array, isBinary: boolean) => void
export type WsCloseHandler = (code: number, reason: string) => void
export type WsErrorHandler = (error: Error) => void

function sanitizeWireCloseCode(code: number): number {
  if (
    !Number.isInteger(code) ||
    code < 1000 ||
    code > 4999 ||
    code === 1004 ||
    code === 1005 ||
    code === 1006 ||
    code === 1015
  ) {
    return 1000
  }
  return code
}

function encodeServerFrame(opcode: number, payload: Uint8Array): Buffer {
  const len = payload.byteLength
  let headerLen = 2
  if (len >= 126 && len <= 0xffff) {
    headerLen = 4
  } else if (len > 0xffff) {
    headerLen = 10
  }

  const frame = Buffer.allocUnsafe(headerLen + len)
  frame[0] = 0x80 | (opcode & 0x0f) // FIN = 1, RSV = 0
  if (len < 126) {
    frame[1] = len
  } else if (len <= 0xffff) {
    frame[1] = 126
    frame.writeUInt16BE(len, 2)
  } else {
    frame[1] = 127
    frame.writeBigUInt64BE(BigInt(len), 2)
  }
  frame.set(payload, headerLen)
  return frame
}

export class LocalWsConnection {
  readonly req: IncomingMessage
  private readonly socket: Duplex
  private readonly maxPayload: number
  private buffer: Buffer = Buffer.alloc(0)
  private fragOpcode: number | null = null
  private fragChunks: Buffer[] = []
  private fragBytes = 0
  private closed = false
  private closeSent = false

  private messageHandlers: WsFrameHandler[] = []
  private closeHandlers: WsCloseHandler[] = []
  private errorHandlers: WsErrorHandler[] = []

  constructor(req: IncomingMessage, socket: Duplex, head: Buffer, maxPayload = DEFAULT_MAX_PAYLOAD) {
    this.req = req
    this.socket = socket
    this.maxPayload = maxPayload
    socket.setNoDelay?.(true)

    socket.on('data', (chunk: Buffer) => this.onData(chunk))
    socket.on('error', (err: Error) => {
      for (const handler of this.errorHandlers) handler(err)
      this.finishClose(1006, err.message)
    })
    socket.on('close', () => {
      this.finishClose(1006, '')
    })

    if (head.byteLength > 0) {
      this.onData(head)
    }
  }

  get isOpen(): boolean {
    return !this.closed && !this.socket.destroyed && this.socket.writable
  }

  onMessage(handler: WsFrameHandler): void {
    this.messageHandlers.push(handler)
  }

  onClose(handler: WsCloseHandler): void {
    this.closeHandlers.push(handler)
  }

  onError(handler: WsErrorHandler): void {
    this.errorHandlers.push(handler)
  }

  sendText(text: string): boolean {
    if (!this.isOpen) return false
    const payload = Buffer.from(text, 'utf8')
    try {
      this.socket.write(encodeServerFrame(OP_TEXT, payload))
      return true
    } catch {
      return false
    }
  }

  sendBinary(data: Uint8Array): boolean {
    if (!this.isOpen) return false
    try {
      this.socket.write(encodeServerFrame(OP_BINARY, data))
      return true
    } catch {
      return false
    }
  }

  sendPing(data: Uint8Array = new Uint8Array(0)): boolean {
    if (!this.isOpen) return false
    try {
      this.socket.write(encodeServerFrame(OP_PING, data))
      return true
    } catch {
      return false
    }
  }

  close(code = 1000, reason = ''): void {
    if (this.closed) return
    const safeCode = sanitizeWireCloseCode(code)
    if (!this.closeSent && !this.socket.destroyed && this.socket.writable) {
      this.closeSent = true
      const reasonBuf = Buffer.from(reason.slice(0, 120), 'utf8')
      const payload = Buffer.allocUnsafe(2 + reasonBuf.byteLength)
      payload.writeUInt16BE(safeCode, 0)
      payload.set(reasonBuf, 2)
      try {
        this.socket.end(encodeServerFrame(OP_CLOSE, payload))
      } catch {
        this.socket.destroy()
      }
    } else if (!this.socket.destroyed) {
      this.socket.destroy()
    }
    this.finishClose(code, reason)
  }

  terminate(): void {
    if (!this.socket.destroyed) {
      this.socket.destroy()
    }
    this.finishClose(1006, 'terminated')
  }

  private finishClose(code: number, reason: string): void {
    if (this.closed) return
    this.closed = true
    this.buffer = Buffer.alloc(0)
    this.fragChunks = []
    this.fragBytes = 0
    for (const handler of this.closeHandlers) {
      try {
        handler(code, reason)
      } catch {
        // ignore handler errors during teardown
      }
    }
  }

  private onData(chunk: Buffer): void {
    if (this.closed) return
    this.buffer = this.buffer.byteLength === 0 ? chunk : Buffer.concat([this.buffer, chunk])

    while (!this.closed && this.buffer.byteLength >= 2) {
      const b0 = this.buffer[0]!
      const b1 = this.buffer[1]!
      const fin = (b0 & 0x80) !== 0
      const rsv = b0 & 0x70
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let payloadLen = b1 & 0x7f
      let offset = 2

      if (rsv !== 0) {
        this.close(1002, 'Unsupported RSV bits')
        return
      }
      if (!masked) {
        this.close(1002, 'Client frames must be masked')
        return
      }

      if (payloadLen === 126) {
        if (this.buffer.byteLength < 4) return
        payloadLen = this.buffer.readUInt16BE(2)
        offset = 4
      } else if (payloadLen === 127) {
        if (this.buffer.byteLength < 10) return
        const bigLen = this.buffer.readBigUInt64BE(2)
        if (bigLen > BigInt(this.maxPayload)) {
          this.close(1009, 'Frame exceeds maximum payload size')
          return
        }
        payloadLen = Number(bigLen)
        offset = 10
      }

      if (payloadLen > this.maxPayload) {
        this.close(1009, 'Frame exceeds maximum payload size')
        return
      }

      const frameTotal = offset + 4 + payloadLen
      if (this.buffer.byteLength < frameTotal) return

      const mask0 = this.buffer[offset]!
      const mask1 = this.buffer[offset + 1]!
      const mask2 = this.buffer[offset + 2]!
      const mask3 = this.buffer[offset + 3]!
      const payloadStart = offset + 4

      const payload = Buffer.allocUnsafe(payloadLen)
      const mask = [mask0, mask1, mask2, mask3]
      for (let i = 0; i < payloadLen; i += 1) {
        payload[i] = this.buffer[payloadStart + i]! ^ mask[i & 3]!
      }

      this.buffer =
        frameTotal === this.buffer.byteLength
          ? Buffer.alloc(0)
          : Buffer.from(this.buffer.subarray(frameTotal))

      this.handleFrame(fin, opcode, payload)
    }
  }

  private handleFrame(fin: boolean, opcode: number, payload: Buffer): void {
    // Control frames may arrive interleaved with fragmented data frames.
    if (opcode >= 0x8) {
      if (!fin || payload.byteLength > 125) {
        this.close(1002, 'Invalid control frame')
        return
      }
      if (opcode === OP_PING) {
        if (this.isOpen) {
          try {
            this.socket.write(encodeServerFrame(OP_PONG, payload))
          } catch {
            // ignore
          }
        }
        return
      }
      if (opcode === OP_PONG) {
        return
      }
      if (opcode === OP_CLOSE) {
        let code = 1005
        let reason = ''
        if (payload.byteLength >= 2) {
          code = payload.readUInt16BE(0)
          reason = payload.subarray(2).toString('utf8')
        }
        this.close(code === 1005 ? 1000 : code, reason)
        return
      }
      this.close(1002, 'Unknown control opcode')
      return
    }

    if (opcode === OP_TEXT || opcode === OP_BINARY) {
      if (this.fragOpcode !== null) {
        this.close(1002, 'Unexpected new data frame while fragmented')
        return
      }
      if (fin) {
        this.emitMessage(opcode, payload)
      } else {
        this.fragOpcode = opcode
        this.fragChunks = [payload]
        this.fragBytes = payload.byteLength
      }
      return
    }

    if (opcode === OP_CONT) {
      if (this.fragOpcode === null) {
        this.close(1002, 'Unexpected continuation frame')
        return
      }
      this.fragBytes += payload.byteLength
      if (this.fragBytes > this.maxPayload) {
        this.close(1009, 'Fragmented message exceeds maximum payload size')
        return
      }
      this.fragChunks.push(payload)
      if (fin) {
        const full = Buffer.concat(this.fragChunks, this.fragBytes)
        const op = this.fragOpcode
        this.fragOpcode = null
        this.fragChunks = []
        this.fragBytes = 0
        this.emitMessage(op, full)
      }
      return
    }

    this.close(1002, 'Unsupported opcode')
  }

  private emitMessage(opcode: number, payload: Buffer): void {
    const isBinary = opcode === OP_BINARY
    const data: string | Uint8Array = isBinary ? new Uint8Array(payload) : payload.toString('utf8')
    for (const handler of this.messageHandlers) {
      handler(data, isBinary)
    }
  }
}

export type LocalWsServerOptions = {
  port: number
  host?: string
  maxPayload?: number
  onConnection: (conn: LocalWsConnection) => void
}

export class LocalWsServer {
  private readonly server: Server
  private readonly connections = new Set<LocalWsConnection>()
  private readonly host: string
  private readonly requestedPort: number
  private boundPort: number | null = null

  constructor(options: LocalWsServerOptions) {
    this.host = options.host ?? '127.0.0.1'
    this.requestedPort = options.port
    const maxPayload = options.maxPayload ?? DEFAULT_MAX_PAYLOAD

    this.server = createServer((_req, res) => {
      res.writeHead(426, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Upgrade Required')
    })

    this.server.on('upgrade', (req, socket, head) => {
      const upgrade = String(req.headers['upgrade'] ?? '').toLowerCase()
      const keyHeader = req.headers['sec-websocket-key']
      const key = typeof keyHeader === 'string' ? keyHeader.trim() : ''
      if (req.method !== 'GET' || upgrade !== 'websocket' || !key) {
        socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }

      const accept = createHash('sha1').update(key + WS_MAGIC_GUID).digest('base64')
      // Deliberately omit Sec-WebSocket-Extensions so clients send uncompressed RFC 6455 frames.
      const responseHeaders = [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '\r\n'
      ].join('\r\n')

      socket.write(responseHeaders)

      const conn = new LocalWsConnection(req, socket, head, maxPayload)
      this.connections.add(conn)
      conn.onClose(() => {
        this.connections.delete(conn)
      })
      options.onConnection(conn)
    })
  }

  get port(): number | null {
    return this.boundPort
  }

  get endpoint(): string | null {
    if (this.boundPort === null) return null
    const host = this.host.includes(':') ? `[${this.host}]` : this.host
    return `ws://${host}:${this.boundPort}`
  }

  get activeCount(): number {
    return this.connections.size
  }

  listen(): Promise<number> {
    return new Promise((resolve, reject) => {
      const onError = (err: Error) => {
        this.server.off('listening', onListening)
        reject(err)
      }
      const onListening = () => {
        this.server.off('error', onError)
        const addr = this.server.address()
        if (!addr || typeof addr === 'string') {
          reject(new Error('Failed to determine bound localhost port'))
          return
        }
        this.boundPort = addr.port
        resolve(addr.port)
      }
      this.server.once('error', onError)
      this.server.once('listening', onListening)
      this.server.listen(this.requestedPort, this.host)
    })
  }

  async close(): Promise<void> {
    for (const conn of [...this.connections]) {
      conn.close(1001, 'Proxy stopping')
    }
    this.connections.clear()
    this.boundPort = null
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve())
    })
  }
}
