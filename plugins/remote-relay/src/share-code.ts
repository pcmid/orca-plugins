// Share-code codec and native Orca pairing code endpoint rewriter.
// Compact v1 format encodes only `{ v: 1, r, s, p, e, n? }` (~220 chars for crisp QR scanning);
// the Orca pairing token is delivered privately inside the Layer-2 E2EE handshake.

import {
  ID_PATTERN,
  base64UrlToText,
  normalizeRelayWsUrl,
  textToBase64Url
} from './relay-protocol.ts'

export const RELAY_SHARE_SCHEME = 'orca-relay://connect?code='
export const DEFAULT_SHARE_TTL_MS = 10 * 60 * 1000 // 10 minutes

export type OrcaPairingOffer = {
  v: number
  endpoint: string
  deviceToken: string
  publicKeyB64: string
  pairedDeviceId?: string
  scope?: string
  [key: string]: unknown
}

export type RelaySharePayload = {
  v: 1
  relayUrl: string
  serverId: string
  hostName?: string
  pairingSecret: string
  orcaPairingCode?: string
  expiresAt: number
}

const MAX_CODE_LEN = 132_096

export function decodeOrcaPairingCode(input: string): OrcaPairingOffer {
  const trimmed = input.trim()
  if (!trimmed || trimmed.length > MAX_CODE_LEN) {
    throw new Error('Invalid Orca pairing code: empty or exceeds maximum length')
  }

  let rawCode = trimmed
  if (trimmed.toLowerCase().startsWith('orca://')) {
    let parsedUrl: URL
    try {
      parsedUrl = new URL(trimmed)
    } catch {
      throw new Error('Invalid Orca pairing URL')
    }
    if (
      parsedUrl.protocol !== 'orca:' ||
      parsedUrl.hostname !== 'pair' ||
      (parsedUrl.pathname !== '' && parsedUrl.pathname !== '/')
    ) {
      throw new Error('Invalid Orca pairing URL: expected orca://pair?code=...')
    }
    const queryCode = parsedUrl.searchParams.get('code') ?? parsedUrl.hash.slice(1)
    if (!queryCode) {
      throw new Error('Invalid Orca pairing URL: missing code parameter')
    }
    rawCode = queryCode
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(base64UrlToText(rawCode))
  } catch {
    throw new Error('Invalid Orca pairing code: failed to decode base64url JSON')
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Invalid Orca pairing code: payload must be an object')
  }

  const offer = parsed as Record<string, unknown>
  if (
    typeof offer.v !== 'number' ||
    typeof offer.endpoint !== 'string' ||
    !offer.endpoint ||
    typeof offer.deviceToken !== 'string' ||
    !offer.deviceToken ||
    typeof offer.publicKeyB64 !== 'string' ||
    !offer.publicKeyB64
  ) {
    throw new Error('Invalid Orca pairing code: missing required pairing fields')
  }
  if (offer.scope === 'mobile') {
    throw new Error('Mobile pairing codes are not supported for Orca-to-Orca relay')
  }

  return offer as OrcaPairingOffer
}

export function encodeOrcaPairingCode(offer: OrcaPairingOffer): string {
  const encoded = textToBase64Url(JSON.stringify(offer))
  if (encoded.length > MAX_CODE_LEN) {
    throw new Error('Encoded Orca pairing code exceeds maximum length')
  }
  return `orca://pair?code=${encoded}`
}

/**
 * Rewrites ONLY the `endpoint` of an Orca pairing offer to point at the local relay proxy
 * (e.g. `ws://127.0.0.1:16768`), keeping all E2EE keys, tokens, and metadata intact.
 */
export function rewriteOrcaPairingEndpoint(orcaPairingCode: string, localEndpoint: string): string {
  const offer = decodeOrcaPairingCode(orcaPairingCode)
  const rewritten: OrcaPairingOffer = { ...offer, endpoint: localEndpoint }
  delete rewritten.relay
  return encodeOrcaPairingCode(rewritten)
}

export function normalizeLauncherUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  let url: URL
  try {
    url = new URL(trimmed)
  } catch {
    throw new Error(`Invalid launcher URL: ${raw}`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('Launcher URL must use https:// (or http:// for local testing)')
  }
  if (!url.hostname) {
    throw new Error('Launcher URL must include a hostname')
  }
  url.search = ''
  url.hash = ''
  if (!url.pathname.endsWith('/') && !url.pathname.endsWith('.html')) {
    url.pathname = `${url.pathname}/`
  }
  return url.toString()
}

export type EncodeRelayShareInput = Omit<RelaySharePayload, 'expiresAt'> & {
  expiresAt?: number
  nowMs?: number
  ttlMs?: number
  launcherUrl?: string
}

export function encodeRelayShareCode(payload: EncodeRelayShareInput): string {
  const relayUrl = normalizeRelayWsUrl(payload.relayUrl)
  if (!ID_PATTERN.test(payload.serverId)) {
    throw new Error('Invalid relay serverId')
  }
  if (typeof payload.pairingSecret !== 'string' || payload.pairingSecret.length < 8) {
    throw new Error('Invalid pairingSecret')
  }
  if (payload.orcaPairingCode) {
    decodeOrcaPairingCode(payload.orcaPairingCode)
  }

  const now = payload.nowMs ?? Date.now()
  const ttl = payload.ttlMs ?? DEFAULT_SHARE_TTL_MS
  const expiresAt = payload.expiresAt ?? now + ttl
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) {
    throw new Error('Invalid share code expiration timestamp')
  }

  // Compact wire keys keep QR codes low-density and fast to scan.
  const compact: Record<string, unknown> = {
    v: 1,
    r: relayUrl,
    s: payload.serverId,
    p: payload.pairingSecret,
    e: Math.floor(expiresAt)
  }
  if (payload.hostName?.trim()) {
    compact.n = payload.hostName.trim().slice(0, 64)
  }

  const encoded = textToBase64Url(JSON.stringify(compact))
  const launcher = payload.launcherUrl?.trim() ? normalizeLauncherUrl(payload.launcherUrl) : ''
  if (launcher) {
    return `${launcher}#pair=${encoded}`
  }
  return `${RELAY_SHARE_SCHEME}${encoded}`
}

export function decodeRelayShareCode(
  input: string,
  options: { nowMs?: number } = {}
): RelaySharePayload {
  const trimmed = input.trim()
  if (!trimmed || trimmed.length > MAX_CODE_LEN * 2) {
    throw new Error('Invalid relay share code: empty or too large')
  }

  let jsonText: string
  if (trimmed.startsWith('{')) {
    jsonText = trimmed
  } else if (
    trimmed.toLowerCase().startsWith('orca-relay://') ||
    trimmed.toLowerCase().startsWith('https://') ||
    trimmed.toLowerCase().startsWith('http://')
  ) {
    let url: URL
    try {
      url = new URL(trimmed)
    } catch {
      throw new Error('Invalid relay share URL')
    }
    const hashRaw = url.hash.replace(/^#/, '')
    const hashParams = new URLSearchParams(hashRaw)
    const code =
      hashParams.get('pair') ??
      hashParams.get('code') ??
      url.searchParams.get('code') ??
      url.searchParams.get('pair') ??
      (hashRaw && !hashRaw.includes('=') ? hashRaw : null)
    if (!code) {
      throw new Error('Invalid relay share URL: missing pairing payload')
    }
    try {
      jsonText = base64UrlToText(code)
    } catch {
      throw new Error('Invalid relay share URL: failed to decode code')
    }
  } else {
    try {
      jsonText = base64UrlToText(trimmed)
    } catch {
      throw new Error('Invalid relay share code: expected orca-relay:// or launcher link')
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch {
    throw new Error('Invalid relay share code: invalid JSON payload')
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Invalid relay share code: payload must be an object')
  }

  const record = parsed as Record<string, unknown>
  if (record.v !== 1) {
    throw new Error(`Unsupported relay share code version: ${String(record.v)}`)
  }

  const rawRelay = typeof record.r === 'string' ? record.r : record.relayUrl
  const rawServerId = typeof record.s === 'string' ? record.s : record.serverId
  const rawSecret = typeof record.p === 'string' ? record.p : record.pairingSecret
  const rawExpires = typeof record.e === 'number' ? record.e : record.expiresAt
  const rawHostName = typeof record.n === 'string' ? record.n : record.hostName
  const rawOrcaCode = typeof record.orcaPairingCode === 'string' ? record.orcaPairingCode : undefined

  if (typeof rawRelay !== 'string') {
    throw new Error('Invalid relay share code: missing relayUrl')
  }
  if (typeof rawServerId !== 'string' || !ID_PATTERN.test(rawServerId)) {
    throw new Error('Invalid relay share code: invalid serverId')
  }
  if (typeof rawSecret !== 'string' || rawSecret.length < 8) {
    throw new Error('Invalid relay share code: missing pairingSecret')
  }
  if (typeof rawExpires !== 'number' || !Number.isFinite(rawExpires)) {
    throw new Error('Invalid relay share code: missing expiresAt')
  }

  const now = options.nowMs ?? Date.now()
  if (now > rawExpires) {
    throw new Error('Relay share code has expired — generate a new one on the remote Orca')
  }

  const relayUrl = normalizeRelayWsUrl(rawRelay)
  if (rawOrcaCode) {
    decodeOrcaPairingCode(rawOrcaCode)
  }

  return {
    v: 1,
    relayUrl,
    serverId: rawServerId,
    ...(typeof rawHostName === 'string' && rawHostName.trim()
      ? { hostName: rawHostName.trim().slice(0, 64) }
      : {}),
    pairingSecret: rawSecret,
    ...(rawOrcaCode ? { orcaPairingCode: rawOrcaCode.trim() } : {}),
    expiresAt: Math.floor(rawExpires)
  }
}
