// Remote Relay worker — runs in a dedicated Node.js process kept warm via statusBarItems.
// Bridges Orca-to-Orca WebSocket traffic over an OpenChamber-compatible private relay.

import { randomBytes } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import {
  createDefaultOrcaCliAdapter,
  pickAvailableLocalPort,
  type OrcaCliAdapter
} from './orca-runtime.ts'
import type { HostStatusDto, RelayStateDto, TunnelStatusDto } from './protocol.ts'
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
  decodeRelayShareCode,
  encodeRelayShareCode,
  rewriteOrcaPairingEndpoint
} from './share-code.ts'

const SECRET_IDENTITY_KEY = 'host-identity-v1'
const STORAGE_IDENTITY_FALLBACK_KEY = 'host-identity-fallback-v1'
const STORAGE_TUNNELS_KEY = 'client-tunnels-v1'
const STORAGE_SHARE_KEY = 'host-last-share-v1'
const STATUS_BAR_ID = 'relay-status'

type PersistedTunnel = {
  id: string
  name: string
  relayUrl: string
  serverId: string
  localPort: number
  environmentName: string
  autoStart: boolean
  createdAt: number
}

type PersistedShare = {
  shareCode: string
  createdAt: number
  serverId: string
  relayUrl: string
}

type PluginSettingsValues = {
  relayUrl: string
  autoStartHost: boolean
  autoStartTunnels: boolean
  localPortRangeStart: number
}

export type WorkerRuntimeDeps = {
  cli?: OrcaCliAdapter
  healthCheck?: typeof checkRelayHealth
}

class RelayController {
  private readonly orca: OrcaWorkerApi
  private readonly cli: OrcaCliAdapter
  private readonly healthCheck: typeof checkRelayHealth

  private settings: PluginSettingsValues = {
    relayUrl: '',
    autoStartHost: false,
    autoStartTunnels: true,
    localPortRangeStart: 16768
  }

  private identity: HostIdentity | null = null
  private hostBridge: RelayHostBridge | null = null
  private hostLastError: string | null = null
  private lastShare: PersistedShare | null = null

  private persistedTunnels: PersistedTunnel[] = []
  private liveTunnels = new Map<string, RelayClientTunnel>()
  private disposed = false

  constructor(orca: OrcaWorkerApi, deps: WorkerRuntimeDeps = {}) {
    this.orca = orca
    this.cli = deps.cli ?? createDefaultOrcaCliAdapter()
    this.healthCheck = deps.healthCheck ?? checkRelayHealth
  }

  async init(): Promise<void> {
    await this.loadSettings()
    await this.loadPersistedState()
    await this.loadExistingIdentity()

    this.registerHandlers()
    this.registerCommands()

    this.orca.settings.onDidChange(() => {
      void this.loadSettings().then(() => this.broadcastState())
    })

    // Auto-start saved client tunnels if enabled.
    if (this.settings.autoStartTunnels && this.persistedTunnels.length > 0) {
      for (const record of this.persistedTunnels) {
        if (!record.autoStart) continue
        await this.startTunnelInternal(record).catch((err) => {
          this.orca.log(
            `Auto-start tunnel "${record.name}" failed: ${err instanceof Error ? err.message : String(err)}`
          )
        })
      }
    }

    // Auto-start host sharing if configured and a relay URL is set.
    if (this.settings.autoStartHost && this.settings.relayUrl) {
      await this.startHost().catch((err) => {
        this.orca.log(
          `Auto-start host failed: ${err instanceof Error ? err.message : String(err)}`
        )
      })
    }

    this.broadcastState()
  }

  async dispose(): Promise<void> {
    this.disposed = true
    if (this.hostBridge) {
      const bridge = this.hostBridge
      this.hostBridge = null
      await bridge.stop().catch(() => undefined)
    }
    const tunnels = [...this.liveTunnels.values()]
    this.liveTunnels.clear()
    await Promise.all(tunnels.map((t) => t.stop().catch(() => undefined)))
  }

  private async loadSettings(): Promise<void> {
    try {
      const raw = await this.orca.settings.get()
      this.settings = {
        relayUrl: typeof raw.relayUrl === 'string' ? raw.relayUrl.trim() : '',
        autoStartHost: raw.autoStartHost === true,
        autoStartTunnels: raw.autoStartTunnels !== false,
        localPortRangeStart:
          typeof raw.localPortRangeStart === 'number' &&
          Number.isInteger(raw.localPortRangeStart) &&
          raw.localPortRangeStart >= 1024 &&
          raw.localPortRangeStart <= 65000
            ? raw.localPortRangeStart
            : 16768
      }
    } catch {
      // Keep defaults if settings capability isn't available in a partial mock.
    }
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
      const storedShare = await this.orca.storage.get(STORAGE_SHARE_KEY)
      if (isPersistedShare(storedShare)) {
        this.lastShare = storedShare
      }
    } catch {
      this.lastShare = null
    }
  }

  private async savePersistedTunnels(): Promise<void> {
    await this.orca.storage.set(STORAGE_TUNNELS_KEY, this.persistedTunnels)
  }

  private async loadExistingIdentity(): Promise<HostIdentity | null> {
    if (this.identity) return this.identity
    let rawJson: string | null = null
    try {
      rawJson = await this.orca.secrets.get(SECRET_IDENTITY_KEY)
    } catch {
      rawJson = null
    }
    if (!rawJson) {
      try {
        const fallback = await this.orca.storage.get(STORAGE_IDENTITY_FALLBACK_KEY)
        if (typeof fallback === 'string') rawJson = fallback
      } catch {
        rawJson = null
      }
    }
    if (!rawJson) return null
    try {
      const parsed = JSON.parse(rawJson) as StoredHostIdentity
      this.identity = await importHostIdentity(parsed)
      return this.identity
    } catch {
      return null
    }
  }

  private async ensureIdentity(): Promise<HostIdentity> {
    const existing = await this.loadExistingIdentity()
    if (existing) return existing
    const created = await generateHostIdentity()
    await this.persistIdentity(created)
    this.identity = created
    return created
  }

  private async persistIdentity(identity: HostIdentity): Promise<void> {
    const serialized = JSON.stringify(serializeHostIdentity(identity))
    try {
      await this.orca.secrets.set(SECRET_IDENTITY_KEY, serialized)
      await this.orca.storage.delete(STORAGE_IDENTITY_FALLBACK_KEY).catch(() => undefined)
      return
    } catch {
      // Fall back to plugin storage when OS keyring is unavailable (e.g. headless Linux).
      this.orca.log('OS keyring unavailable for secrets:own; storing relay identity in plugin storage')
      await this.orca.storage.set(STORAGE_IDENTITY_FALLBACK_KEY, serialized)
    }
  }

  private async resetIdentity(): Promise<RelayStateDto> {
    if (this.hostBridge) {
      await this.stopHost()
    }
    const fresh = await generateHostIdentity()
    await this.persistIdentity(fresh)
    this.identity = fresh
    this.lastShare = null
    await this.orca.storage.delete(STORAGE_SHARE_KEY).catch(() => undefined)
    this.broadcastState()
    return this.buildState()
  }

  private buildHostDto(): HostStatusDto {
    const snap: HostBridgeSnapshot | null = this.hostBridge?.snapshot() ?? null
    const shareMatches =
      this.lastShare &&
      this.identity &&
      this.lastShare.serverId === this.identity.serverId &&
      (!this.settings.relayUrl || this.lastShare.relayUrl === this.safeNormalizeUrl(this.settings.relayUrl))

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
      serverId: snap?.serverId ?? this.identity?.serverId ?? null,
      localOrcaEndpoint,
      activeConnections: snap?.activeConnections ?? 0,
      totalConnections: snap?.totalConnections ?? 0,
      bytesUp: snap?.bytesUp ?? 0,
      bytesDown: snap?.bytesDown ?? 0,
      connectedAt: snap?.connectedAt ?? null,
      lastError: snap?.lastError ?? this.hostLastError,
      shareCode: shareMatches ? this.lastShare!.shareCode : null,
      shareCodeCreatedAt: shareMatches ? this.lastShare!.createdAt : null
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
        autoStart: record.autoStart,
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
      autoStartHost: this.settings.autoStartHost,
      autoStartTunnels: this.settings.autoStartTunnels,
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
    const activeConns =
      state.host.activeConnections +
      state.tunnels.reduce((sum, t) => sum + t.activeConnections, 0)

    let text = 'Relay: Off'
    let tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' = 'neutral'

    if (state.host.status === 'error' || state.tunnels.some((t) => t.status === 'error')) {
      text = 'Relay: Error'
      tone = 'danger'
    } else if (state.host.status === 'reconnecting' || state.host.status === 'connecting') {
      text = 'Relay: Connecting'
      tone = 'warning'
    } else if (state.host.status === 'connected' && listeningTunnels > 0) {
      text = `Relay: Host + ${listeningTunnels}`
      tone = 'success'
    } else if (state.host.status === 'connected') {
      text = activeConns > 0 ? `Relay: Host (${activeConns})` : 'Relay: Host'
      tone = 'success'
    } else if (listeningTunnels > 0) {
      text = `Relay: ${listeningTunnels} tunnel${listeningTunnels > 1 ? 's' : ''}`
      tone = 'accent'
    }

    const tooltipParts = [
      `Host: ${state.host.status}`,
      `Client tunnels: ${listeningTunnels}/${state.tunnels.length} listening`
    ]
    if (activeConns > 0) tooltipParts.push(`Active streams: ${activeConns}`)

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

    const identity = await this.ensureIdentity()

    if (this.hostBridge) {
      await this.hostBridge.stop()
      this.hostBridge = null
    }

    this.hostLastError = null
    const bridge = new RelayHostBridge({
      relayUrl: normalizedUrl,
      identity,
      getLocalOrcaWsEndpoint: () => this.cli.discoverLocalWsEndpoint().wsEndpoint,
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
    rotate?: boolean
    grantDesktopControl?: boolean
    relayUrl?: string
  }): Promise<{ shareCode: string; state: RelayStateDto }> {
    const rawUrl = options?.relayUrl?.trim() || this.settings.relayUrl
    if (!rawUrl) {
      throw Object.assign(new Error('Set a Relay WebSocket URL before generating a share code'), {
        code: 'invalid_params'
      })
    }
    const relayUrl = normalizeRelayWsUrl(rawUrl)
    const identity = await this.ensureIdentity()

    // Ensure host bridge is active on this relay URL.
    if (
      !this.hostBridge ||
      this.hostBridge.snapshot().relayUrl !== relayUrl ||
      this.hostBridge.snapshot().status === 'stopped' ||
      this.hostBridge.snapshot().status === 'error'
    ) {
      await this.startHost(relayUrl)
    }

    const offer = await this.cli.createPairingOffer({
      rotate: options?.rotate,
      grantDesktopControl: options?.grantDesktopControl
    })

    const shareCode = encodeRelayShareCode({
      v: 1,
      relayUrl,
      serverId: identity.serverId,
      hostName: this.cli.getHostDisplayName(),
      orcaPairingCode: offer.pairingCode
    })

    this.lastShare = {
      shareCode,
      createdAt: Date.now(),
      serverId: identity.serverId,
      relayUrl
    }
    await this.orca.storage.set(STORAGE_SHARE_KEY, this.lastShare).catch(() => undefined)
    this.broadcastState()
    return { shareCode, state: this.buildState() }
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

    const tunnel = new RelayClientTunnel({
      id: record.id,
      name: record.name,
      relayUrl: record.relayUrl,
      serverId: record.serverId,
      localPort: record.localPort,
      environmentName: record.environmentName,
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
    registerInOrca?: boolean
  }): Promise<{ tunnel: TunnelStatusDto; registered: boolean; state: RelayStateDto }> {
    const decoded = decodeRelayShareCode(input.shareCode)
    const displayName =
      input.name?.trim() || decoded.hostName?.trim() || `relay-${decoded.serverId.slice(0, 8)}`

    // Reuse existing tunnel for the same (relayUrl, serverId) so port & environment stay stable.
    let record = this.persistedTunnels.find(
      (t) => t.relayUrl === decoded.relayUrl && t.serverId === decoded.serverId
    )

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
        autoStart: true,
        createdAt: Date.now()
      }
      this.persistedTunnels.push(record)
    } else if (input.name?.trim()) {
      record.name = displayName
      record.environmentName = displayName
    }

    const tunnel = await this.startTunnelInternal(record)
    const localEndpoint = `ws://127.0.0.1:${tunnel.snapshot().localPort}`
    record.localPort = tunnel.snapshot().localPort

    let registered = false
    if (input.registerInOrca !== false) {
      const rewritten = rewriteOrcaPairingEndpoint(decoded.orcaPairingCode, localEndpoint)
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
      if (typeof input.relayUrl === 'string') {
        const trimmed = input.relayUrl.trim()
        const normalized = trimmed ? normalizeRelayWsUrl(trimmed) : ''
        this.settings.relayUrl = normalized
        await this.orca.settings.set('relayUrl', normalized)
      }
      if (typeof input.autoStartHost === 'boolean') {
        this.settings.autoStartHost = input.autoStartHost
        await this.orca.settings.set('autoStartHost', input.autoStartHost)
      }
      if (typeof input.autoStartTunnels === 'boolean') {
        this.settings.autoStartTunnels = input.autoStartTunnels
        await this.orca.settings.set('autoStartTunnels', input.autoStartTunnels)
      }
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
      this.broadcastState()
      return this.buildState()
    })

    this.orca.panels.handle('relay.health', async ({ relayUrl }) => {
      const normalized = normalizeRelayWsUrl(relayUrl)
      const res = await this.healthCheck(normalized)
      return { relayUrl: normalized, ...res }
    })

    this.orca.panels.handle('relay.host.start', async (input) => this.startHost(input?.relayUrl))
    this.orca.panels.handle('relay.host.stop', async () => this.stopHost())
    this.orca.panels.handle('relay.host.generateShare', async (input) =>
      this.generateHostShareCode(input)
    )
    this.orca.panels.handle('relay.host.resetIdentity', async () => this.resetIdentity())

    this.orca.panels.handle('relay.tunnel.connect', async (input) =>
      this.connectViaShareCode(input)
    )
    this.orca.panels.handle('relay.tunnel.start', async ({ id }) => this.startTunnelById(id))
    this.orca.panels.handle('relay.tunnel.stop', async ({ id }) => this.stopTunnelById(id))
    this.orca.panels.handle('relay.tunnel.remove', async ({ id, removeEnvironment }) =>
      this.removeTunnelById(id, removeEnvironment === true)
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
    typeof v.createdAt === 'number' &&
    typeof v.serverId === 'string' &&
    typeof v.relayUrl === 'string'
  )
}

let activeController: RelayController | null = null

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
