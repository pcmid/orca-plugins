// Shared panel <-> worker RPC and event contract for Remote Relay.

export type PairedDeviceDto = {
  deviceId: string
  name: string
  pairedAt: number
  lastSeenAt: number
}

export type HostStatusDto = {
  status: 'stopped' | 'connecting' | 'connected' | 'reconnecting' | 'error'
  relayUrl: string
  serverId: string | null
  localOrcaEndpoint: string | null
  activeConnections: number
  totalConnections: number
  bytesUp: number
  bytesDown: number
  /** Live throughput over the last second, bytes per second. */
  rateUp: number
  rateDown: number
  connectedAt: number | null
  lastError: string | null
  shareCode: string | null
  shareCodeCreatedAt: number | null
  shareCodeExpiresAt: number | null
  pairedDevices: PairedDeviceDto[]
}

export type TunnelStatusDto = {
  id: string
  name: string
  relayUrl: string
  serverId: string
  localPort: number
  localEndpoint: string
  environmentName: string
  status: 'stopped' | 'listening' | 'error'
  activeConnections: number
  totalConnections: number
  bytesUp: number
  bytesDown: number
  lastError: string | null
  createdAt: number
}

export type RelayStateDto = {
  relayUrl: string
  launcherUrl: string
  localPortRangeStart: number
  host: HostStatusDto
  tunnels: TunnelStatusDto[]
}

export type HealthCheckResultDto = {
  ok: boolean
  relayUrl: string
  service?: string
  status?: number
  latencyMs: number
  error?: string
}

declare module 'orca' {
  interface PluginRequests {
    'relay.state': { output: RelayStateDto }
    'relay.settings.save': {
      input: {
        relayUrl?: string
        launcherUrl?: string
        localPortRangeStart?: number
      }
      output: RelayStateDto
    }
    'relay.health': {
      input: { relayUrl: string }
      output: HealthCheckResultDto
    }
    'relay.clipboard.copy': {
      input: { text: string }
      output: { ok: boolean }
    }
    'relay.host.generateShare': {
      input: { relayUrl?: string; launcherUrl?: string; ttlMs?: number }
      output: { shareCode: string; expiresAt: number; state: RelayStateDto }
    }
    'relay.host.deleteShare': {
      output: RelayStateDto
    }
    'relay.host.removeDevice': {
      input: { deviceId: string }
      output: RelayStateDto
    }
    'relay.tunnel.connect': {
      input: { shareCode: string; name?: string }
      output: { tunnel: TunnelStatusDto; registered: boolean; state: RelayStateDto }
    }
    'relay.tunnel.start': {
      input: { id: string }
      output: RelayStateDto
    }
    'relay.tunnel.stop': {
      input: { id: string }
      output: RelayStateDto
    }
    'relay.tunnel.remove': {
      input: { id: string; removeEnvironment?: boolean }
      output: RelayStateDto
    }
  }

  interface PluginPanelEvents {
    'relay.changed': RelayStateDto
  }
}
