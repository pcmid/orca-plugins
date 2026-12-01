// Shared panel <-> worker RPC and event contract for Remote Relay.

export type HostStatusDto = {
  status: 'stopped' | 'connecting' | 'connected' | 'reconnecting' | 'error'
  relayUrl: string
  serverId: string | null
  localOrcaEndpoint: string | null
  activeConnections: number
  totalConnections: number
  bytesUp: number
  bytesDown: number
  connectedAt: number | null
  lastError: string | null
  shareCode: string | null
  shareCodeCreatedAt: number | null
}

export type TunnelStatusDto = {
  id: string
  name: string
  relayUrl: string
  serverId: string
  localPort: number
  localEndpoint: string
  environmentName: string
  autoStart: boolean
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
  autoStartHost: boolean
  autoStartTunnels: boolean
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
        autoStartHost?: boolean
        autoStartTunnels?: boolean
        localPortRangeStart?: number
      }
      output: RelayStateDto
    }
    'relay.health': {
      input: { relayUrl: string }
      output: HealthCheckResultDto
    }
    'relay.host.start': {
      input: { relayUrl?: string }
      output: RelayStateDto
    }
    'relay.host.stop': { output: RelayStateDto }
    'relay.host.generateShare': {
      input: { rotate?: boolean; grantDesktopControl?: boolean; relayUrl?: string }
      output: { shareCode: string; state: RelayStateDto }
    }
    'relay.host.resetIdentity': { output: RelayStateDto }
    'relay.tunnel.connect': {
      input: { shareCode: string; name?: string; registerInOrca?: boolean }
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
