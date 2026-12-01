export const PROTOCOL: string
export const RELAY_PROTOCOL_VERSION: string
export const MAX_CHUNK: number
export const MAX_WS_MESSAGE: number

export const CLOSE_CONTROL_REPLACED: number
export const CLOSE_DUPLICATE_CLIENT: number
export const CLOSE_STUCK_CONTROL: number
export const CLOSE_HOST_UNAVAILABLE: number
export const CLOSE_LIMIT_EXCEEDED: number
export const CLOSE_SERVICE_RESTART: number
export const ID_PATTERN: RegExp
export const FATAL_CODES: ReadonlySet<string>

export type PublicKeyJwk = {
  kty: 'EC'
  crv: 'P-256'
  x: string
  y: string
}

export type StoredIdentity = {
  v: 1
  id: string
  serverId: string
  publicJwk: PublicKeyJwk
  privateJwk: JsonWebKey
}

export type CryptoIdentity = {
  id: string
  serverId: string
  publicJwk: PublicKeyJwk
  privateKey: CryptoKey
  privateJwk: JsonWebKey
}

export class TunnelError extends Error {
  code: string
  constructor(code: string, message: string)
}

export function toBase64Url(input: ArrayBuffer | Uint8Array): string
export function fromBase64Url(value: string): Uint8Array<ArrayBuffer>
export function textToBase64Url(text: string): string
export function base64UrlToText(value: string): string
export function randomToken(byteLength?: number): string

export function canonicalJwk(jwk: PublicKeyJwk): string
export function deriveServerId(publicJwk: PublicKeyJwk): Promise<string>
export function deriveDeviceId(publicJwk: PublicKeyJwk): Promise<string>
export function generateIdentity(): Promise<CryptoIdentity>
export function serializeIdentity(identity: CryptoIdentity): StoredIdentity
export function importIdentity(stored: StoredIdentity): Promise<CryptoIdentity>

export function normalizeRelayWsUrl(raw: string): string
export function relayHealthUrl(relayWsUrl: string): string
export function buildHostWsUrl(
  relayUrl: string,
  identity: Pick<CryptoIdentity, 'serverId' | 'publicJwk' | 'privateKey'>,
  role: 'host-control' | 'host-data',
  connectionId?: string,
  nowMs?: number
): Promise<string>
export function buildClientWsUrl(relayUrl: string, serverId: string, connectionId: string): string
export function parseRelayRetire(
  text: string
): { type: 'relay-retire'; code: number; reason: string } | null

export class MuxWebSocket {
  readonly streamId: number
  readyState: number
  onopen: (() => void) | null
  onmessage: ((data: string | Uint8Array<ArrayBuffer>, isBinary: boolean) => void) | null
  onclose: ((code: number, reason: string) => void) | null
  onerror: ((error: Error) => void) | null
  send(data: string | ArrayBuffer | Uint8Array): boolean
  close(code?: number, reason?: string): void
}

export type MuxHttpRequest = {
  method: string
  path: string
  headers: Array<[string, string]>
  body: Uint8Array<ArrayBuffer> | null
  signal: AbortSignal
}

export type MuxHttpResponder = {
  sendResponse(response: {
    status: number
    statusText?: string
    headers?: Array<[string, string]>
    body?: Uint8Array | string | AsyncIterable<Uint8Array> | null
  }): Promise<void>
  sendError(status: number, message: string): void
}

export class MuxConnection {
  readonly isOpen: boolean
  readonly peerId: string
  readonly meta: {
    hostName?: string
    deviceName?: string
    orcaPairingCode?: string | null
  }
  lastRttMs: number | null
  request(
    req: {
      method?: string
      path?: string
      headers?: Array<[string, string]>
      body?: Uint8Array | ArrayBuffer | string | null
    },
    signal?: AbortSignal
  ): Promise<{
    status: number
    statusText: string
    headers: Array<[string, string]>
    body: ReadableStream<Uint8Array> | null
  }>
  openWebSocket(path?: string): MuxWebSocket
  ping(timeoutMs?: number): Promise<number>
  close(code?: number, reason?: string): void
}

export function connectClientTunnel(options: {
  relayUrl: string
  serverId: string
  deviceIdentity: CryptoIdentity
  deviceName?: string
  pairingSecret?: string | null
  requestOrcaOffer?: boolean
  timeoutMs?: number
  keepalive?: boolean
  onClose?: ((code: number, reason: string) => void) | null
  onTraffic?: ((delta: { up: number; down: number }) => void) | null
}): Promise<MuxConnection>

export type AuthorizeDeviceContext =
  | {
      phase: 'pre'
      deviceId: string
      devicePublicJwk: PublicKeyJwk
      pairing: boolean
    }
  | {
      phase: 'final'
      deviceId: string
      devicePublicJwk: PublicKeyJwk
      deviceName: string
      pairing: boolean
      pairingSecret: string | null
      wantOrcaOffer: boolean
    }

export type AuthorizeDeviceVerdict =
  | { ok: true; pairingSecret?: string; orcaPairingCode?: string }
  | { ok: false; code?: string; message?: string }

export function acceptHostTunnel(
  ws: WebSocket,
  options: {
    hostIdentity: CryptoIdentity
    hostName?: string
    authorizeDevice: (
      ctx: AuthorizeDeviceContext
    ) => AuthorizeDeviceVerdict | Promise<AuthorizeDeviceVerdict>
    onHttpRequest?: ((req: MuxHttpRequest, responder: MuxHttpResponder) => void | Promise<void>) | null
    onWebSocketOpen?: ((path: string, muxWs: MuxWebSocket) => void | Promise<void>) | null
    onClose?: ((code: number, reason: string) => void) | null
    onTraffic?: ((delta: { up: number; down: number }) => void) | null
    timeoutMs?: number
    keepalive?: boolean
  }
): Promise<MuxConnection>
