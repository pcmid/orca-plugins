// Share-code codec and native Orca pairing code endpoint rewriter.

import {
  ID_PATTERN,
  base64UrlToText,
  normalizeRelayWsUrl,
  textToBase64Url
} from './relay-protocol.ts'

export const RELAY_SHARE_SCHEME = 'orca-relay://connect?code='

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
  orcaPairingCode: string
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
  // Remove mobile-only relay field if ever present, as runtime scope rejects it.
  delete rewritten.relay
  return encodeOrcaPairingCode(rewritten)
}

export function encodeRelayShareCode(payload: RelaySharePayload): string {
  const relayUrl = normalizeRelayWsUrl(payload.relayUrl)
  if (!ID_PATTERN.test(payload.serverId)) {
    throw new Error('Invalid relay serverId')
  }
  // Validate embedded Orca pairing code up front.
  decodeOrcaPairingCode(payload.orcaPairingCode)

  const normalized: RelaySharePayload = {
    v: 1,
    relayUrl,
    serverId: payload.serverId,
    ...(payload.hostName ? { hostName: payload.hostName.trim().slice(0, 64) } : {}),
    orcaPairingCode: payload.orcaPairingCode.trim()
  }
  return `${RELAY_SHARE_SCHEME}${textToBase64Url(JSON.stringify(normalized))}`
}

export function decodeRelayShareCode(input: string): RelaySharePayload {
  const trimmed = input.trim()
  if (!trimmed || trimmed.length > MAX_CODE_LEN * 2) {
    throw new Error('Invalid relay share code: empty or too large')
  }

  let jsonText: string
  if (trimmed.startsWith('{')) {
    jsonText = trimmed
  } else if (trimmed.toLowerCase().startsWith('orca-relay://')) {
    let url: URL
    try {
      url = new URL(trimmed)
    } catch {
      throw new Error('Invalid relay share URL')
    }
    const code = url.searchParams.get('code') ?? url.hash.slice(1)
    if (!code) {
      throw new Error('Invalid relay share URL: missing code parameter')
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
      throw new Error('Invalid relay share code: expected orca-relay://connect?code=...')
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
  if (typeof record.relayUrl !== 'string') {
    throw new Error('Invalid relay share code: missing relayUrl')
  }
  if (typeof record.serverId !== 'string' || !ID_PATTERN.test(record.serverId)) {
    throw new Error('Invalid relay share code: invalid serverId')
  }
  if (typeof record.orcaPairingCode !== 'string') {
    throw new Error('Invalid relay share code: missing orcaPairingCode')
  }

  const relayUrl = normalizeRelayWsUrl(record.relayUrl)
  // Validate embedded Orca pairing code as well.
  decodeOrcaPairingCode(record.orcaPairingCode)

  return {
    v: 1,
    relayUrl,
    serverId: record.serverId,
    ...(typeof record.hostName === 'string' && record.hostName.trim()
      ? { hostName: record.hostName.trim().slice(0, 64) }
      : {}),
    orcaPairingCode: record.orcaPairingCode.trim()
  }
}
