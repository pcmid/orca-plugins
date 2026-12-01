// OpenChamber native private-relay protocol (Layer 1).
// Wire-compatible with github.com/openchamber/openchamber-relay (Cloudflare Worker & Node adapters).

export const RELAY_PROTOCOL_VERSION = '1' as const

// Relay close codes (match openchamber-relay/src/core/protocol.ts).
export const CLOSE_CONTROL_REPLACED = 4001
export const CLOSE_DUPLICATE_CLIENT = 4002
export const CLOSE_STUCK_CONTROL = 4003
export const CLOSE_HOST_UNAVAILABLE = 4008
export const CLOSE_LIMIT_EXCEEDED = 4029
export const CLOSE_SERVICE_RESTART = 1012

export const PENDING_MAX_FRAMES = 200
export const PENDING_MAX_BYTES = 2 * 1024 * 1024 // 2 MiB

export const ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/

export type PublicKeyJwk = {
  kty: 'EC'
  crv: 'P-256'
  x: string
  y: string
}

export type StoredHostIdentity = {
  v: 1
  serverId: string
  publicJwk: PublicKeyJwk
  privateJwk: JsonWebKey
}

export type HostIdentity = {
  serverId: string
  publicJwk: PublicKeyJwk
  privateKey: CryptoKey
  privateJwk: JsonWebKey
}

export type RelayRole = 'host-control' | 'host-data' | 'client'

export type RelayRetireMessage = {
  type: 'relay-retire'
  code: number
  reason: string
}

export type RelayControlMessage =
  | { type: 'sync'; connectionIds: string[] }
  | { type: 'connected'; connectionId: string }
  | { type: 'disconnected'; connectionId: string }
  | { type: 'share-state'; shareId: string }
  | RelayRetireMessage

export function base64UrlFromBytes(buffer: ArrayBuffer | Uint8Array): string {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!)
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function base64UrlToBytes(value: string): Uint8Array {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/')
  const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4))
  const binary = atob(normalized + pad)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

export function textToBase64Url(text: string): string {
  return base64UrlFromBytes(new TextEncoder().encode(text))
}

export function base64UrlToText(value: string): string {
  return new TextDecoder().decode(base64UrlToBytes(value))
}

// Byte-identical canonical serialization to openchamber-relay/src/core/relay-auth.ts.
export function canonicalJwk(jwk: PublicKeyJwk): string {
  return JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y })
}

export async function deriveServerId(jwk: PublicKeyJwk): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJwk(jwk)))
  return base64UrlFromBytes(digest)
}

export function buildSignaturePayload(
  ts: number,
  serverId: string,
  role: 'host-control' | 'host-data',
  connectionId?: string | null
): string {
  return `${ts}.${serverId}.${role}.${connectionId ?? ''}`
}

export async function signRelayPayload(privateKey: CryptoKey, payload: string): Promise<string> {
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    privateKey,
    new TextEncoder().encode(payload)
  )
  return base64UrlFromBytes(signature)
}

export async function verifyRelayPayload(
  jwk: PublicKeyJwk,
  payload: string,
  signatureB64Url: string
): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey(
      'jwk',
      { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y },
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    )
    const sigBytes = base64UrlToBytes(signatureB64Url)
    return await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      key,
      sigBytes.buffer.slice(sigBytes.byteOffset, sigBytes.byteOffset + sigBytes.byteLength) as ArrayBuffer,
      new TextEncoder().encode(payload)
    )
  } catch {
    return false
  }
}

export async function generateHostIdentity(): Promise<HostIdentity> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify'
  ])
  const rawPub = await crypto.subtle.exportKey('jwk', pair.publicKey)
  const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey)
  if (rawPub.kty !== 'EC' || rawPub.crv !== 'P-256' || !rawPub.x || !rawPub.y) {
    throw new Error('Unexpected ECDSA public JWK shape')
  }
  const publicJwk: PublicKeyJwk = { kty: 'EC', crv: 'P-256', x: rawPub.x, y: rawPub.y }
  const serverId = await deriveServerId(publicJwk)
  return { serverId, publicJwk, privateKey: pair.privateKey, privateJwk }
}

export function serializeHostIdentity(identity: HostIdentity): StoredHostIdentity {
  return {
    v: 1,
    serverId: identity.serverId,
    publicJwk: identity.publicJwk,
    privateJwk: identity.privateJwk
  }
}

export async function importHostIdentity(stored: StoredHostIdentity): Promise<HostIdentity> {
  if (
    stored.v !== 1 ||
    !stored.publicJwk ||
    stored.publicJwk.kty !== 'EC' ||
    stored.publicJwk.crv !== 'P-256' ||
    typeof stored.publicJwk.x !== 'string' ||
    typeof stored.publicJwk.y !== 'string'
  ) {
    throw new Error('Invalid stored host identity')
  }
  const privateKey = await crypto.subtle.importKey(
    'jwk',
    stored.privateJwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign']
  )
  const serverId = await deriveServerId(stored.publicJwk)
  return {
    serverId,
    publicJwk: {
      kty: 'EC',
      crv: 'P-256',
      x: stored.publicJwk.x,
      y: stored.publicJwk.y
    },
    privateKey,
    privateJwk: stored.privateJwk
  }
}

/**
 * Normalizes a user-supplied relay URL to its WebSocket endpoint (`ws://.../ws` or `wss://.../ws`).
 * Accepts `https://relay.example.com`, `wss://relay.example.com`, or `wss://relay.example.com/ws`.
 */
export function normalizeRelayWsUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) throw new Error('Relay URL is required')

  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw new Error(`Invalid relay URL: ${raw}`)
  }

  if (url.protocol === 'https:') {
    url.protocol = 'wss:'
  } else if (url.protocol === 'http:') {
    url.protocol = 'ws:'
  } else if (url.protocol !== 'wss:' && url.protocol !== 'ws:') {
    throw new Error(`Relay URL must use wss://, ws://, https://, or http:// (got ${url.protocol})`)
  }

  if (!url.hostname) {
    throw new Error('Relay URL must include a hostname')
  }

  const cleanPath = url.pathname.replace(/\/+$/, '')
  if (cleanPath === '' || cleanPath === '/') {
    url.pathname = '/ws'
  } else if (cleanPath.endsWith('/ws')) {
    url.pathname = cleanPath
  } else {
    url.pathname = `${cleanPath}/ws`
  }

  url.search = ''
  url.hash = ''
  return url.toString()
}

export function relayHealthUrl(relayWsUrl: string): string {
  const url = new URL(normalizeRelayWsUrl(relayWsUrl))
  url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:'
  url.pathname = url.pathname.replace(/\/ws$/, '/health')
  return url.toString()
}

export async function buildHostWsUrl(
  relayWsUrl: string,
  identity: Pick<HostIdentity, 'serverId' | 'publicJwk' | 'privateKey'>,
  role: 'host-control' | 'host-data',
  connectionId?: string,
  nowMs: number = Date.now()
): Promise<string> {
  if (role === 'host-data' && (!connectionId || !ID_PATTERN.test(connectionId))) {
    throw new Error('host-data requires a valid connectionId')
  }
  const base = normalizeRelayWsUrl(relayWsUrl)
  const payload = buildSignaturePayload(nowMs, identity.serverId, role, connectionId)
  const sig = await signRelayPayload(identity.privateKey, payload)
  const pk = textToBase64Url(JSON.stringify(identity.publicJwk))

  const params = new URLSearchParams({
    v: RELAY_PROTOCOL_VERSION,
    role,
    serverId: identity.serverId,
    ts: String(nowMs),
    sig,
    pk
  })
  if (connectionId) {
    params.set('connectionId', connectionId)
  }
  return `${base}?${params.toString()}`
}

export function buildClientWsUrl(
  relayWsUrl: string,
  serverId: string,
  connectionId: string
): string {
  if (!ID_PATTERN.test(serverId)) {
    throw new Error('Invalid serverId')
  }
  if (!ID_PATTERN.test(connectionId)) {
    throw new Error('Invalid connectionId')
  }
  const base = normalizeRelayWsUrl(relayWsUrl)
  const params = new URLSearchParams({
    v: RELAY_PROTOCOL_VERSION,
    role: 'client',
    serverId,
    connectionId
  })
  return `${base}?${params.toString()}`
}

/**
 * Cloudflare Durable Object relays send `{ type: "relay-retire", code, reason }` text frames
 * before closing sockets instead of relying solely on WebSocket close codes.
 * Must be intercepted so it is never forwarded as an Orca protocol frame.
 */
export function parseRelayRetire(text: string): RelayRetireMessage | null {
  if (!text.startsWith('{') || !text.includes('relay-retire')) return null
  try {
    const parsed = JSON.parse(text) as { type?: unknown; code?: unknown; reason?: unknown }
    if (parsed.type !== 'relay-retire' || typeof parsed.code !== 'number') return null
    return {
      type: 'relay-retire',
      code: parsed.code,
      reason: typeof parsed.reason === 'string' ? parsed.reason : ''
    }
  } catch {
    return null
  }
}

export function parseControlMessage(text: string): RelayControlMessage | null {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object') return null
    switch (parsed.type) {
      case 'sync':
        if (
          Array.isArray(parsed.connectionIds) &&
          parsed.connectionIds.every((id) => typeof id === 'string' && ID_PATTERN.test(id))
        ) {
          return { type: 'sync', connectionIds: parsed.connectionIds as string[] }
        }
        return null
      case 'connected':
        if (typeof parsed.connectionId === 'string' && ID_PATTERN.test(parsed.connectionId)) {
          return { type: 'connected', connectionId: parsed.connectionId }
        }
        return null
      case 'disconnected':
        if (typeof parsed.connectionId === 'string' && ID_PATTERN.test(parsed.connectionId)) {
          return { type: 'disconnected', connectionId: parsed.connectionId }
        }
        return null
      case 'share-state':
        if (typeof parsed.shareId === 'string') {
          return { type: 'share-state', shareId: parsed.shareId }
        }
        return null
      case 'relay-retire':
        if (typeof parsed.code === 'number') {
          return {
            type: 'relay-retire',
            code: parsed.code,
            reason: typeof parsed.reason === 'string' ? parsed.reason : ''
          }
        }
        return null
      default:
        return null
    }
  } catch {
    return null
  }
}
