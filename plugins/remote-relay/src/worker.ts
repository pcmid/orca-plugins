// Remote Relay worker — runs in a dedicated Node.js process kept warm via statusBarItems.
// Bridges Orca-to-Orca and Phone-Browser-to-Orca traffic over an OpenChamber-compatible relay.

import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  generateIdentity,
  importIdentity,
  randomToken,
  serializeIdentity,
  type AuthorizeDeviceContext,
  type AuthorizeDeviceVerdict,
  type CryptoIdentity,
  type StoredIdentity
} from '../launcher/tunnel.js'
import {
  createDefaultOrcaCliAdapter,
  pickAvailableLocalPort,
  type OrcaCliAdapter
} from './orca-runtime.ts'
import type {
  HostStatusDto,
  PairedDeviceDto,
  RelayStateDto,
  TunnelStatusDto
} from './protocol.ts'
import {
  RelayClientTunnel,
  RelayHostBridge,
  checkRelayHealth,
  type HostBridgeSnapshot
} from './relay-bridge.ts'
import {
  generateHostIdentity,
  importHostIdentity,
  normalizeRelayWsUrl,
  serializeHostIdentity,
  type HostIdentity,
  type StoredHostIdentity
} from './relay-protocol.ts'
import {
  DEFAULT_SHARE_TTL_MS,
  decodeRelayShareCode,
  encodeRelayShareCode,
  normalizeLauncherUrl,
  rewriteOrcaPairingEndpoint
} from './share-code.ts'

const SECRET_HOST_IDENTITY_KEY = 'host-identity-v1'
const STORAGE_HOST_IDENTITY_FALLBACK_KEY = 'host-identity-fallback-v1'
const SECRET_DEVICE_IDENTITY_KEY = 'device-identity-v1'
const STORAGE_DEVICE_IDENTITY_FALLBACK_KEY = 'device-identity-fallback-v1'
const STORAGE_TUNNELS_KEY = 'client-tunnels-v1'
const STORAGE_SHARE_KEY = 'host-last-share-v2'
const STORAGE_PAIRED_DEVICES_KEY = 'host-paired-devices-v1'
const STORAGE_LAUNCHER_URL_KEY = 'launcher-url-v1'
const STATUS_BAR_ID = 'relay-status'

type PersistedTunnel = {
  id: string
  name: string
  relayUrl: string
  serverId: string
  localPort: number
  environmentName: string
  createdAt: number
}

type PersistedShare = {
  shareCode: string
  pairingSecret: string
  orcaPairingCode: string
  createdAt: number
  expiresAt: number
  serverId: string
  relayUrl: string
  launcherUrl: string
}

type PluginSettingsValues = {
  relayUrl: string
  launcherUrl: string
  localPortRangeStart: number
}

export type WorkerRuntimeDeps = {
  cli?: OrcaCliAdapter
  healthCheck?: typeof checkRelayHealth
  now?: () => number
  autoConnectHost?: boolean
  performInitialPairHandshake?: boolean | ((pairingSecret: string) => Promise<string | null>)
}

class RelayController {
  private readonly orca: OrcaWorkerApi
  private readonly cli: OrcaCliAdapter
  private readonly healthCheck: typeof checkRelayHealth
  private readonly now: () => number
  private readonly autoConnectHost: boolean
  private readonly performInitialPairHandshake:
    | boolean
    | ((pairingSecret: string) => Promise<string | null>)

  private settings: PluginSettingsValues = {
    relayUrl: '',
    launcherUrl: '',
    localPortRangeStart: 16768
  }

  private hostIdentity: HostIdentity | null = null
  private deviceIdentity: CryptoIdentity | null = null
  private hostBridge: RelayHostBridge | null = null
  private hostLastError: string | null = null
  private lastShare: PersistedShare | null = null
  private shareExpiryTimer: ReturnType<typeof setTimeout> | null = null
  private pairedDevices: PairedDeviceDto[] = []

  private persistedTunnels: PersistedTunnel[] = []
  private liveTunnels = new Map<string, RelayClientTunnel>()
  private disposed = false
  private rate = { up: 0, down: 0, lastUp: 0, lastDown: 0, lastAt: 0 }
  private rateTimer: ReturnType<typeof setInterval> | null = null

  constructor(orca: OrcaWorkerApi, deps: WorkerRuntimeDeps = {}) {
    this.orca = orca
    this.cli = deps.cli ?? createDefaultOrcaCliAdapter()
    this.healthCheck = deps.healthCheck ?? checkRelayHealth
    this.now = deps.now ?? (() => Date.now())
    this.autoConnectHost = deps.autoConnectHost ?? true
    this.performInitialPairHandshake = deps.performInitialPairHandshake ?? true
  }

  async init(): Promise<void> {
    await this.loadSettings()
    await this.loadPersistedState()
    await this.loadExistingHostIdentity()
    await this.loadExistingDeviceIdentity()

    this.registerHandlers()
    this.registerCommands()

    this.orca.settings.onDidChange(() => {
      void this.syncFromSettingsChange()
    })

    // Always auto-start saved client tunnels on startup.
    for (const record of this.persistedTunnels) {
      await this.startTunnelInternal(record).catch((err) => {
        this.orca.log(
          `Auto-start tunnel "${record.name}" failed: ${err instanceof Error ? err.message : String(err)}`
        )
      })
    }

    // Whenever a Relay URL is configured, host sharing starts automatically.
    if (this.autoConnectHost && this.settings.relayUrl) {
      await this.startHost(this.settings.relayUrl).catch((err) => {
        this.orca.log(
          `Auto-start host failed: ${err instanceof Error ? err.message : String(err)}`
        )
      })
    }

    this.broadcastState()
    this.startRateSampler()
  }

  /**
   * Samples host traffic once a second. Pushes to panels only while the rate changes, so an idle
   * relay costs nothing. "Up" is what this Orca sends to remote devices.
   */
  private startRateSampler(): void {
    this.rateTimer = setInterval(() => {
      const snap = this.hostBridge?.snapshot()
      const sent = snap?.bytesDown ?? 0
      const received = snap?.bytesUp ?? 0
      const now = this.now()
      const r = this.rate
      const dt = (now - r.lastAt) / 1000
      let up = 0
      let down = 0
      if (r.lastAt > 0 && dt > 0 && sent >= r.lastUp && received >= r.lastDown) {
        up = Math.round((sent - r.lastUp) / dt)
        down = Math.round((received - r.lastDown) / dt)
      }
      const changed = up !== r.up || down !== r.down
      this.rate = { up, down, lastUp: sent, lastDown: received, lastAt: now }
      if (changed) this.broadcastState()
    }, 1000)
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.clearShareExpiryTimer()
    if (this.rateTimer !== null) clearInterval(this.rateTimer)
    if (this.hostBridge) {
      const bridge = this.hostBridge
      this.hostBridge = null
      await bridge.stop().catch(() => undefined)
    }
    const tunnels = [...this.liveTunnels.values()]
    this.liveTunnels.clear()
    await Promise.all(tunnels.map((t) => t.stop().catch(() => undefined)))
  }

  private async syncFromSettingsChange(): Promise<void> {
    const prevUrl = this.settings.relayUrl
    await this.loadSettings()
    if (this.settings.relayUrl !== prevUrl) {
      if (this.settings.relayUrl && this.autoConnectHost) {
        await this.startHost(this.settings.relayUrl).catch(() => undefined)
      } else if (!this.settings.relayUrl) {
        await this.stopHost()
      }
    }
    this.broadcastState()
  }

  private async loadSettings(): Promise<void> {
    let relayUrl = ''
    let localPortRangeStart = 16768
    try {
      const raw = await this.orca.settings.get()
      const rawUrl = typeof raw.relayUrl === 'string' ? raw.relayUrl.trim() : ''
      relayUrl = rawUrl ? this.safeNormalizeUrl(rawUrl) : ''
      if (
        typeof raw.localPortRangeStart === 'number' &&
        Number.isInteger(raw.localPortRangeStart) &&
        raw.localPortRangeStart >= 1024 &&
        raw.localPortRangeStart <= 65000
      ) {
        localPortRangeStart = raw.localPortRangeStart
      }
    } catch {
      // Keep defaults if settings capability isn't available in a partial mock.
    }

    let launcherUrl = this.settings.launcherUrl
    try {
      const storedLauncher = await this.orca.storage.get(STORAGE_LAUNCHER_URL_KEY)
      if (typeof storedLauncher === 'string') {
        launcherUrl = storedLauncher.trim()
      }
    } catch {
      // ignore
    }

    this.settings = { relayUrl, launcherUrl, localPortRangeStart }
  }

  private async loadPersistedState(): Promise<void> {
    try {
      const storedTunnels = await this.orca.storage.get(STORAGE_TUNNELS_KEY)
      if (Array.isArray(storedTunnels)) {
        this.persistedTunnels = storedTunnels.filter(isPersistedTunnel)
      }
    } catch {
      this.persistedTunnels = []
    }

    try {
      const storedDevices = await this.orca.storage.get(STORAGE_PAIRED_DEVICES_KEY)
      if (Array.isArray(storedDevices)) {
        this.pairedDevices = storedDevices.filter(isPairedDevice)
      }
    } catch {
      this.pairedDevices = []
    }

    try {
      const storedShare = await this.orca.storage.get(STORAGE_SHARE_KEY)
      if (isPersistedShare(storedShare) && storedShare.expiresAt > this.now()) {
        this.lastShare = storedShare
        this.scheduleShareExpiry()
      } else if (storedShare !== null) {
        this.lastShare = null
        await this.orca.storage.delete(STORAGE_SHARE_KEY).catch(() => undefined)
      }
    } catch {
      this.lastShare = null
    }
  }

  private clearShareExpiryTimer(): void {
    if (this.shareExpiryTimer !== null) {
      clearTimeout(this.shareExpiryTimer)
      this.shareExpiryTimer = null
    }
  }

  private scheduleShareExpiry(): void {
    this.clearShareExpiryTimer()
    if (!this.lastShare) return
    const remainingMs = this.lastShare.expiresAt - this.now()
    if (remainingMs <= 0) {
      void this.expireCurrentShare()
      return
    }
    this.shareExpiryTimer = setTimeout(() => {
      this.shareExpiryTimer = null
      void this.expireCurrentShare()
    }, Math.min(remainingMs, 2_147_483_647))
  }

  private async expireCurrentShare(): Promise<void> {
    if (!this.lastShare || this.disposed) return
    this.lastShare = null
    this.clearShareExpiryTimer()
    await this.orca.storage.delete(STORAGE_SHARE_KEY).catch(() => undefined)
    await this.cli.createPairingOffer({ rotate: true, grantDesktopControl: true }).catch(() => undefined)
    this.broadcastState()
  }

  private async savePersistedTunnels(): Promise<void> {
    await this.orca.storage.set(STORAGE_TUNNELS_KEY, this.persistedTunnels)
  }

  private async savePairedDevices(): Promise<void> {
    await this.orca.storage.set(STORAGE_PAIRED_DEVICES_KEY, this.pairedDevices)
  }

  private async loadExistingHostIdentity(): Promise<HostIdentity | null> {
    if (this.hostIdentity) return this.hostIdentity
    const rawJson = await this.readSecretOrFallback(
      SECRET_HOST_IDENTITY_KEY,
      STORAGE_HOST_IDENTITY_FALLBACK_KEY
    )
    if (!rawJson) return null
    try {
      this.hostIdentity = await importHostIdentity(JSON.parse(rawJson) as StoredHostIdentity)
      return this.hostIdentity
    } catch {
      return null
    }
  }

  private async ensureHostIdentity(): Promise<HostIdentity> {
    const existing = await this.loadExistingHostIdentity()
    if (existing) return existing
    const created = await generateHostIdentity()
    await this.writeSecretOrFallback(
      SECRET_HOST_IDENTITY_KEY,
      STORAGE_HOST_IDENTITY_FALLBACK_KEY,
      JSON.stringify(serializeHostIdentity(created))
    )
    this.hostIdentity = created
    return created
  }

  private async loadExistingDeviceIdentity(): Promise<CryptoIdentity | null> {
    if (this.deviceIdentity) return this.deviceIdentity
    const rawJson = await this.readSecretOrFallback(
      SECRET_DEVICE_IDENTITY_KEY,
      STORAGE_DEVICE_IDENTITY_FALLBACK_KEY
    )
    if (!rawJson) return null
    try {
      this.deviceIdentity = await importIdentity(JSON.parse(rawJson) as StoredIdentity)
      return this.deviceIdentity
    } catch {
      return null
    }
  }

  private async ensureDeviceIdentity(): Promise<CryptoIdentity> {
    const existing = await this.loadExistingDeviceIdentity()
    if (existing) return existing
    const created = await generateIdentity()
    await this.writeSecretOrFallback(
      SECRET_DEVICE_IDENTITY_KEY,
      STORAGE_DEVICE_IDENTITY_FALLBACK_KEY,
      JSON.stringify(serializeIdentity(created))
    )
    this.deviceIdentity = created
    return created
  }

  private async readSecretOrFallback(secretKey: string, fallbackKey: string): Promise<string | null> {
    try {
      const val = await this.orca.secrets.get(secretKey)
      if (val) return val
    } catch {
      // fall through
    }
    try {
      const fallback = await this.orca.storage.get(fallbackKey)
      if (typeof fallback === 'string') return fallback
    } catch {
      // ignore
    }
    return null
  }

  private async writeSecretOrFallback(
    secretKey: string,
    fallbackKey: string,
    serialized: string
  ): Promise<void> {
    try {
      await this.orca.secrets.set(secretKey, serialized)
      await this.orca.storage.delete(fallbackKey).catch(() => undefined)
    } catch {
      this.orca.log(`OS keyring unavailable for ${secretKey}; falling back to plugin storage`)
      await this.orca.storage.set(fallbackKey, serialized)
    }
  }

  private activeShare(): PersistedShare | null {
    if (!this.lastShare) return null
    if (this.lastShare.expiresAt <= this.now()) {
      void this.expireCurrentShare()
      return null
    }
    if (this.hostIdentity && this.lastShare.serverId !== this.hostIdentity.serverId) {
      return null
    }
    if (this.settings.relayUrl && this.lastShare.relayUrl !== this.settings.relayUrl) {
      return null
    }
    return this.lastShare
  }

  private async authorizeDevice(ctx: AuthorizeDeviceContext): Promise<AuthorizeDeviceVerdict> {
    const existing = this.pairedDevices.find((d) => d.deviceId === ctx.deviceId)

    if (ctx.phase === 'pre') {
      if (!ctx.pairing) {
        if (existing) return { ok: true }
        return { ok: false, code: 'unknown-device', message: 'Device is not paired with this Orca host' }
      }
      const share = this.activeShare()
      if (!share) {
        return {
          ok: false,
          code: 'pairing-invalid',
          message: 'Share code has expired or was deleted on the host'
        }
      }
      return { ok: true, pairingSecret: share.pairingSecret }
    }

    // phase === 'final'
    const now = this.now()
    if (ctx.pairing) {
      const share = this.activeShare()
      if (!share || !ctx.pairingSecret || ctx.pairingSecret !== share.pairingSecret) {
        return {
          ok: false,
          code: 'pairing-invalid',
          message: 'This pairing link has already been used, expired, or was revoked'
        }
      }
      // Single use: burn the link synchronously, before any await, so two devices racing with
      // the same link cannot both pass. Only the device that wins this line gets paired.
      this.lastShare = null
      this.clearShareExpiryTimer()
      void this.orca.storage.delete(STORAGE_SHARE_KEY).catch(() => undefined)

      if (existing) {
        existing.name = ctx.deviceName || existing.name
        existing.lastSeenAt = now
      } else {
        this.pairedDevices.unshift({
          deviceId: ctx.deviceId,
          name: ctx.deviceName || 'Remote device',
          pairedAt: now,
          lastSeenAt: now
        })
      }
      await this.savePairedDevices().catch(() => undefined)
      this.broadcastState()
      void this.orca.host
        .call('notifications.show', {
          title: 'Remote Relay',
          body: `“${ctx.deviceName || 'A device'}” paired. The pairing link has been used up.`
        })
        .catch(() => undefined)
      return { ok: true, orcaPairingCode: (await this.freshOrcaOffer()) ?? share.orcaPairingCode }
    }

    if (!existing) {
      return { ok: false, code: 'unknown-device', message: 'Device was removed by host' }
    }
    existing.lastSeenAt = now
    await this.savePairedDevices().catch(() => undefined)
    if (ctx.wantOrcaOffer) {
      const orcaPairingCode = await this.freshOrcaOffer()
      return orcaPairingCode ? { ok: true, orcaPairingCode } : { ok: true }
    }
    return { ok: true }
  }

  /** A not-yet-used Orca pairing offer (`orca pair` reuses an unused one, or makes a new one). */
  private async freshOrcaOffer(): Promise<string | null> {
    try {
      return (await this.cli.createPairingOffer({ grantDesktopControl: true })).pairingCode
    } catch (err) {
      this.orca.log(`Could not create an Orca pairing offer: ${err instanceof Error ? err.message : String(err)}`)
      return null
    }
  }

  private buildHostDto(): HostStatusDto {
    const snap: HostBridgeSnapshot | null = this.hostBridge?.snapshot() ?? null
    const share = this.activeShare()

    let localOrcaEndpoint = snap?.localOrcaEndpoint ?? null
    if (!localOrcaEndpoint) {
      try {
        localOrcaEndpoint = this.cli.discoverLocalWsEndpoint().wsEndpoint
      } catch {
        localOrcaEndpoint = null
      }
    }

    return {
      status: snap?.status ?? 'stopped',
      relayUrl: snap?.relayUrl ?? this.settings.relayUrl,
      serverId: snap?.serverId ?? this.hostIdentity?.serverId ?? null,
      localOrcaEndpoint,
      activeConnections: snap?.activeConnections ?? 0,
      totalConnections: snap?.totalConnections ?? 0,
      bytesUp: snap?.bytesUp ?? 0,
      bytesDown: snap?.bytesDown ?? 0,
      rateUp: this.rate.up,
      rateDown: this.rate.down,
      connectedAt: snap?.connectedAt ?? null,
      lastError: snap?.lastError ?? this.hostLastError,
      shareCode: share?.shareCode ?? null,
      shareCodeCreatedAt: share?.createdAt ?? null,
      shareCodeExpiresAt: share?.expiresAt ?? null,
      pairedDevices: [...this.pairedDevices]
    }
  }

  private buildTunnelDtos(): TunnelStatusDto[] {
    return this.persistedTunnels.map((record) => {
      const live = this.liveTunnels.get(record.id)?.snapshot()
      return {
        id: record.id,
        name: record.name,
        relayUrl: record.relayUrl,
        serverId: record.serverId,
        localPort: live?.localPort ?? record.localPort,
        localEndpoint: live?.localEndpoint ?? `ws://127.0.0.1:${record.localPort}`,
        environmentName: record.environmentName,
        status: live?.status ?? 'stopped',
        activeConnections: live?.activeConnections ?? 0,
        totalConnections: live?.totalConnections ?? 0,
        bytesUp: live?.bytesUp ?? 0,
        bytesDown: live?.bytesDown ?? 0,
        lastError: live?.lastError ?? null,
        createdAt: record.createdAt
      }
    })
  }

  buildState(): RelayStateDto {
    return {
      relayUrl: this.settings.relayUrl,
      launcherUrl: this.settings.launcherUrl,
      localPortRangeStart: this.settings.localPortRangeStart,
      host: this.buildHostDto(),
      tunnels: this.buildTunnelDtos()
    }
  }

  private safeNormalizeUrl(raw: string): string {
    try {
      return normalizeRelayWsUrl(raw)
    } catch {
      return raw.trim()
    }
  }

  private broadcastState(): void {
    if (this.disposed) return
    const state = this.buildState()
    this.orca.panels.post('relay.changed', state)
    this.updateStatusBar(state)
  }

  private updateStatusBar(state: RelayStateDto): void {
    if (!this.orca.host.has('statusBar.update')) return

    const listeningTunnels = state.tunnels.filter((t) => t.status === 'listening').length
    // Each connected device holds exactly one multiplexed tunnel to this host.
    const devices = state.host.activeConnections
    const text = devices > 0 ? `Relay: ${devices}` : 'Relay'

    // Colour = relay link health; green means this Orca is connected to the relay.
    let tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' = 'neutral'
    if (state.host.status === 'connected') tone = 'success'
    else if (state.host.status === 'connecting' || state.host.status === 'reconnecting') tone = 'warning'
    else if (state.host.status === 'error' || state.tunnels.some((t) => t.status === 'error')) tone = 'danger'
    else if (listeningTunnels > 0) tone = 'success'

    const statusLabel: Record<string, string> = {
      connected: 'connected to relay',
      connecting: 'connecting to relay…',
      reconnecting: 'reconnecting to relay…',
      error: 'relay connection error',
      stopped: 'not sharing'
    }
    const tooltipParts = [
      `Remote Relay: ${statusLabel[state.host.status] ?? state.host.status}`,
      `${devices} device${devices === 1 ? '' : 's'} connected`
    ]
    if (state.tunnels.length > 0) {
      tooltipParts.push(`${listeningTunnels}/${state.tunnels.length} remote Orca linked`)
    }

    void this.orca.host
      .call('statusBar.update', {
        id: STATUS_BAR_ID,
        text,
        tone,
        tooltip: tooltipParts.join(' · ')
      })
      .catch(() => undefined)
  }

  private async startHost(overrideRelayUrl?: string): Promise<RelayStateDto> {
    const rawUrl = overrideRelayUrl?.trim() || this.settings.relayUrl
    if (!rawUrl) {
      throw Object.assign(new Error('Set a Relay WebSocket URL first (e.g. wss://relay.example.com/ws)'), {
        code: 'invalid_params'
      })
    }
    const normalizedUrl = normalizeRelayWsUrl(rawUrl)
    if (normalizedUrl !== this.settings.relayUrl) {
      this.settings.relayUrl = normalizedUrl
      await this.orca.settings.set('relayUrl', normalizedUrl).catch(() => undefined)
    }

    const identity = await this.ensureHostIdentity()

    if (this.hostBridge) {
      await this.hostBridge.stop()
      this.hostBridge = null
    }

    this.hostLastError = null
    const bridge = new RelayHostBridge({
      relayUrl: normalizedUrl,
      identity,
      hostName: this.cli.getHostDisplayName(),
      getLocalOrcaWsEndpoint: () => this.cli.discoverLocalWsEndpoint().wsEndpoint,
      authorizeDevice: (ctx) => this.authorizeDevice(ctx),
      onStateChange: () => this.broadcastState(),
      log: (msg) => this.orca.log(msg)
    })
    this.hostBridge = bridge

    try {
      await bridge.start()
    } catch (err) {
      this.hostLastError = err instanceof Error ? err.message : String(err)
      this.hostBridge = null
      this.broadcastState()
      throw err
    }

    this.broadcastState()
    return this.buildState()
  }

  private async stopHost(): Promise<RelayStateDto> {
    const bridge = this.hostBridge
    this.hostBridge = null
    this.hostLastError = null
    if (bridge) {
      await bridge.stop()
    }
    this.broadcastState()
    return this.buildState()
  }

  private async generateHostShareCode(options?: {
    relayUrl?: string
    launcherUrl?: string
    ttlMs?: number
  }): Promise<{ shareCode: string; expiresAt: number; state: RelayStateDto }> {
    const rawUrl = options?.relayUrl?.trim() || this.settings.relayUrl
    if (!rawUrl) {
      throw Object.assign(new Error('Set a Relay WebSocket URL before generating a share code'), {
        code: 'invalid_params'
      })
    }
    const relayUrl = normalizeRelayWsUrl(rawUrl)

    const rawLauncher =
      options?.launcherUrl !== undefined ? options.launcherUrl.trim() : this.settings.launcherUrl
    const launcherUrl = rawLauncher ? normalizeLauncherUrl(rawLauncher) : ''
    if (launcherUrl !== this.settings.launcherUrl) {
      this.settings.launcherUrl = launcherUrl
      await this.orca.storage.set(STORAGE_LAUNCHER_URL_KEY, launcherUrl).catch(() => undefined)
    }

    const identity = await this.ensureHostIdentity()

    if (
      this.autoConnectHost &&
      (!this.hostBridge ||
        this.hostBridge.snapshot().relayUrl !== relayUrl ||
        this.hostBridge.snapshot().status === 'stopped' ||
        this.hostBridge.snapshot().status === 'error')
    ) {
      await this.startHost(relayUrl)
    } else if (relayUrl !== this.settings.relayUrl) {
      this.settings.relayUrl = relayUrl
      await this.orca.settings.set('relayUrl', relayUrl).catch(() => undefined)
    }

    const hadExisting = this.lastShare !== null
    const offer = await this.cli.createPairingOffer({
      rotate: hadExisting,
      grantDesktopControl: true
    })

    const createdAt = this.now()
    const ttlMs =
      typeof options?.ttlMs === 'number' && Number.isFinite(options.ttlMs) && options.ttlMs > 0
        ? Math.floor(options.ttlMs)
        : DEFAULT_SHARE_TTL_MS
    const expiresAt = createdAt + ttlMs
    const pairingSecret = randomToken(24)

    const shareCode = encodeRelayShareCode({
      v: 1,
      relayUrl,
      serverId: identity.serverId,
      hostName: this.cli.getHostDisplayName(),
      pairingSecret,
      expiresAt,
      ...(launcherUrl ? { launcherUrl } : {})
    })

    this.lastShare = {
      shareCode,
      pairingSecret,
      orcaPairingCode: offer.pairingCode,
      createdAt,
      expiresAt,
      serverId: identity.serverId,
      relayUrl,
      launcherUrl
    }
    this.scheduleShareExpiry()
    await this.orca.storage.set(STORAGE_SHARE_KEY, this.lastShare).catch(() => undefined)
    this.broadcastState()
    return { shareCode, expiresAt, state: this.buildState() }
  }

  private async deleteHostShareCode(): Promise<RelayStateDto> {
    this.lastShare = null
    this.clearShareExpiryTimer()
    await this.orca.storage.delete(STORAGE_SHARE_KEY).catch(() => undefined)
    await this.cli
      .createPairingOffer({ rotate: true, grantDesktopControl: true })
      .catch((err) => {
        this.orca.log(
          `Could not rotate Orca pairing offer while deleting share code: ${err instanceof Error ? err.message : String(err)}`
        )
      })
    this.broadcastState()
    return this.buildState()
  }

  private async removePairedDevice(deviceId: string): Promise<RelayStateDto> {
    const before = this.pairedDevices.length
    this.pairedDevices = this.pairedDevices.filter((d) => d.deviceId !== deviceId)
    if (this.pairedDevices.length !== before) {
      await this.savePairedDevices()
      this.broadcastState()
    }
    return this.buildState()
  }

  private async startTunnelInternal(record: PersistedTunnel): Promise<RelayClientTunnel> {
    const existing = this.liveTunnels.get(record.id)
    if (existing && existing.snapshot().status === 'listening') {
      return existing
    }
    if (existing) {
      await existing.stop().catch(() => undefined)
      this.liveTunnels.delete(record.id)
    }

    const deviceIdentity = await this.ensureDeviceIdentity()
    const tunnel = new RelayClientTunnel({
      id: record.id,
      name: record.name,
      relayUrl: record.relayUrl,
      serverId: record.serverId,
      localPort: record.localPort,
      environmentName: record.environmentName,
      deviceIdentity,
      deviceName: this.cli.getHostDisplayName(),
      onStateChange: () => this.broadcastState(),
      log: (msg) => this.orca.log(msg)
    })
    this.liveTunnels.set(record.id, tunnel)
    try {
      await tunnel.start()
      return tunnel
    } catch (err) {
      this.broadcastState()
      throw err
    }
  }

  private async connectViaShareCode(input: {
    shareCode: string
    name?: string
  }): Promise<{ tunnel: TunnelStatusDto; registered: boolean; state: RelayStateDto }> {
    const decoded = decodeRelayShareCode(input.shareCode, { nowMs: this.now() })
    const displayName =
      input.name?.trim() || decoded.hostName?.trim() || `relay-${decoded.serverId.slice(0, 8)}`

    let record = this.persistedTunnels.find(
      (t) => t.relayUrl === decoded.relayUrl && t.serverId === decoded.serverId
    )
    const isNew = !record

    if (!record) {
      const reserved = new Set(this.persistedTunnels.map((t) => t.localPort))
      const localPort = await pickAvailableLocalPort(this.settings.localPortRangeStart, reserved)
      record = {
        id: `tun_${randomBytes(6).toString('hex')}`,
        name: displayName,
        relayUrl: decoded.relayUrl,
        serverId: decoded.serverId,
        localPort,
        environmentName: displayName,
        createdAt: this.now()
      }
      this.persistedTunnels.push(record)
    } else if (input.name?.trim()) {
      record.name = displayName
      record.environmentName = displayName
    }

    const tunnel = await this.startTunnelInternal(record)
    let pairedOrcaCode: string | null = decoded.orcaPairingCode ?? null
    try {
      if (typeof this.performInitialPairHandshake === 'function') {
        pairedOrcaCode =
          (await this.performInitialPairHandshake(decoded.pairingSecret)) ?? pairedOrcaCode
      } else if (this.performInitialPairHandshake) {
        pairedOrcaCode = (await tunnel.pair(decoded.pairingSecret)) ?? pairedOrcaCode
      }
    } catch (err) {
      if (isNew) {
        this.persistedTunnels = this.persistedTunnels.filter((t) => t.id !== record!.id)
        this.liveTunnels.delete(record.id)
        await tunnel.stop().catch(() => undefined)
      }
      throw err
    }

    const localEndpoint = `ws://127.0.0.1:${tunnel.snapshot().localPort}`
    record.localPort = tunnel.snapshot().localPort

    let registered = false
    if (pairedOrcaCode) {
      const rewritten = rewriteOrcaPairingEndpoint(pairedOrcaCode, localEndpoint)
      const env = await this.cli.addEnvironment(record.environmentName, rewritten)
      record.environmentName = env.name
      registered = true
    }

    await this.savePersistedTunnels()
    this.broadcastState()
    const state = this.buildState()
    const dto = state.tunnels.find((t) => t.id === record.id)!
    return { tunnel: dto, registered, state }
  }

  private async startTunnelById(id: string): Promise<RelayStateDto> {
    const record = this.persistedTunnels.find((t) => t.id === id)
    if (!record) {
      throw Object.assign(new Error(`Unknown tunnel: ${id}`), { code: 'invalid_params' })
    }
    await this.startTunnelInternal(record)
    this.broadcastState()
    return this.buildState()
  }

  private async stopTunnelById(id: string): Promise<RelayStateDto> {
    const live = this.liveTunnels.get(id)
    if (live) {
      this.liveTunnels.delete(id)
      await live.stop()
    }
    this.broadcastState()
    return this.buildState()
  }

  private async removeTunnelById(id: string, removeEnvironment: boolean): Promise<RelayStateDto> {
    const idx = this.persistedTunnels.findIndex((t) => t.id === id)
    if (idx === -1) {
      throw Object.assign(new Error(`Unknown tunnel: ${id}`), { code: 'invalid_params' })
    }
    const [removed] = this.persistedTunnels.splice(idx, 1)
    const live = this.liveTunnels.get(id)
    if (live) {
      this.liveTunnels.delete(id)
      await live.stop().catch(() => undefined)
    }
    if (removeEnvironment && removed?.environmentName) {
      await this.cli.removeEnvironment(removed.environmentName).catch((err) => {
        this.orca.log(
          `Could not remove Orca environment "${removed.environmentName}": ${err instanceof Error ? err.message : String(err)}`
        )
      })
    }
    await this.savePersistedTunnels()
    this.broadcastState()
    return this.buildState()
  }

  private registerHandlers(): void {
    this.orca.panels.handle('relay.state', async () => this.buildState())

    this.orca.panels.handle('relay.settings.save', async (input) => {
      if (typeof input.localPortRangeStart === 'number') {
        const port = Math.floor(input.localPortRangeStart)
        if (port < 1024 || port > 65000) {
          throw Object.assign(new Error('Port must be between 1024 and 65000'), {
            code: 'invalid_params'
          })
        }
        this.settings.localPortRangeStart = port
        await this.orca.settings.set('localPortRangeStart', port)
      }

      if (typeof input.launcherUrl === 'string') {
        const trimmed = input.launcherUrl.trim()
        const normalized = trimmed ? normalizeLauncherUrl(trimmed) : ''
        this.settings.launcherUrl = normalized
        await this.orca.storage.set(STORAGE_LAUNCHER_URL_KEY, normalized)
      }

      if (typeof input.relayUrl === 'string') {
        const trimmed = input.relayUrl.trim()
        const normalized = trimmed ? normalizeRelayWsUrl(trimmed) : ''
        const changed = normalized !== this.settings.relayUrl
        this.settings.relayUrl = normalized
        await this.orca.settings.set('relayUrl', normalized)

        if (normalized) {
          if (this.autoConnectHost) {
            await this.startHost(normalized)
          }
        } else if (changed || this.hostBridge) {
          await this.stopHost()
          if (this.lastShare) {
            await this.deleteHostShareCode()
          }
        }
      }

      this.broadcastState()
      return this.buildState()
    })

    this.orca.panels.handle('relay.health', async ({ relayUrl }) => {
      const normalized = normalizeRelayWsUrl(relayUrl)
      const res = await this.healthCheck(normalized)
      return { relayUrl: normalized, ...res }
    })

    this.orca.panels.handle('relay.clipboard.copy', async ({ text }) => {
      const ok = await copyToSystemClipboard(text)
      return { ok }
    })

    this.orca.panels.handle('relay.host.generateShare', async (input) =>
      this.generateHostShareCode(input)
    )
    this.orca.panels.handle('relay.host.deleteShare', async () => this.deleteHostShareCode())
    this.orca.panels.handle('relay.host.removeDevice', async ({ deviceId }) =>
      this.removePairedDevice(deviceId)
    )

    this.orca.panels.handle('relay.tunnel.connect', async (input) =>
      this.connectViaShareCode(input)
    )
    this.orca.panels.handle('relay.tunnel.start', async ({ id }) => this.startTunnelById(id))
    this.orca.panels.handle('relay.tunnel.stop', async ({ id }) => this.stopTunnelById(id))
    this.orca.panels.handle('relay.tunnel.remove', async ({ id, removeEnvironment }) =>
      this.removeTunnelById(id, removeEnvironment !== false)
    )
  }

  private registerCommands(): void {
    this.orca.commands.register('relay.status', () => {
      const state = this.buildState()
      const listening = state.tunnels.filter((t) => t.status === 'listening').length
      return `Host: ${state.host.status}${state.host.serverId ? ` (${state.host.serverId.slice(0, 12)}…)` : ''} | Tunnels: ${listening}/${state.tunnels.length} listening`
    })

    this.orca.commands.register('relay.host.toggle', async () => {
      const status = this.buildHostDto().status
      if (status === 'stopped' || status === 'error') {
        const next = await this.startHost()
        return `Relay host started (${next.host.serverId?.slice(0, 12) ?? ''})`
      }
      await this.stopHost()
      return 'Relay host stopped'
    })

    this.orca.commands.register('relay.host.shareCode', async () => {
      const { shareCode } = await this.generateHostShareCode()
      return shareCode
    })
  }
}

function isPersistedTunnel(value: unknown): value is PersistedTunnel {
  if (!value || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  return (
    typeof v.id === 'string' &&
    typeof v.name === 'string' &&
    typeof v.relayUrl === 'string' &&
    typeof v.serverId === 'string' &&
    typeof v.localPort === 'number' &&
    typeof v.environmentName === 'string'
  )
}

function isPersistedShare(value: unknown): value is PersistedShare {
  if (!value || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  return (
    typeof v.shareCode === 'string' &&
    typeof v.pairingSecret === 'string' &&
    typeof v.orcaPairingCode === 'string' &&
    typeof v.createdAt === 'number' &&
    typeof v.expiresAt === 'number' &&
    typeof v.serverId === 'string' &&
    typeof v.relayUrl === 'string'
  )
}

function copyToSystemClipboard(text: string): Promise<boolean> {
  const candidates: Array<[string, string[]]> =
    process.platform === 'darwin'
      ? [['pbcopy', []]]
      : process.platform === 'win32'
        ? [['clip', []]]
        : [
            ['wl-copy', []],
            ['xclip', ['-selection', 'clipboard']],
            ['xsel', ['--clipboard', '--input']]
          ]

  const tryOne = (index: number): Promise<boolean> => {
    const entry = candidates[index]
    if (!entry) return Promise.resolve(false)
    const [cmd, args] = entry
    return new Promise((resolve) => {
      let settled = false
      const done = (ok: boolean) => {
        if (settled) return
        settled = true
        resolve(ok)
      }
      try {
        const child = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'] })
        child.once('error', () => done(false))
        child.once('close', (code) => done(code === 0))
        child.stdin?.end(text)
      } catch {
        done(false)
      }
    }).then((ok) => (ok ? true : tryOne(index + 1)))
  }

  return tryOne(0)
}

function isPairedDevice(value: unknown): value is PairedDeviceDto {
  if (!value || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  return (
    typeof v.deviceId === 'string' &&
    typeof v.name === 'string' &&
    typeof v.pairedAt === 'number' &&
    typeof v.lastSeenAt === 'number'
  )
}

let activeController: RelayController | null = null

/** Test hook: run the active worker's device authorizer exactly as a tunnel handshake would. */
export function __authorizeForTest(ctx: AuthorizeDeviceContext): Promise<AuthorizeDeviceVerdict> {
  if (!activeController) throw new Error('worker not active')
  return (activeController as unknown as { authorizeDevice(c: AuthorizeDeviceContext): Promise<AuthorizeDeviceVerdict> }).authorizeDevice(ctx)
}

export function createWorkerActivation(deps: WorkerRuntimeDeps = {}) {
  return async function activateWithDeps(orca: OrcaWorkerApi): Promise<void> {
    if (activeController) {
      await activeController.dispose()
    }
    const controller = new RelayController(orca, deps)
    activeController = controller
    await controller.init()
  }
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  await createWorkerActivation()(orca)
}

export async function deactivate(): Promise<void> {
  if (!activeController) return
  const controller = activeController
  activeController = null
  await controller.dispose()
}
