// Scenarios rendered by `orca plugin check` against a stand-in host.
import { defineCheck } from 'orca/testing'

export default defineCheck({
  fresh: {},
  configured: {
    settings: {
      relayUrl: 'wss://relay.example.com/ws',
      autoStartHost: false,
      autoStartTunnels: false,
      localPortRangeStart: 16768
    },
    storage: {
      'client-tunnels-v1': [
        {
          id: 'tun_demo01',
          name: 'office-mac',
          relayUrl: 'wss://relay.example.com/ws',
          serverId: 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-ab',
          localPort: 16768,
          environmentName: 'office-mac',
          autoStart: false,
          createdAt: 1700000000000
        }
      ]
    }
  }
})
