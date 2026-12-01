# Remote Relay (`remote-relay`)

An [Orca](https://onorca.dev) plugin that connects one Orca desktop instance to another through an [OpenChamber](https://github.com/openchamber/openchamber-relay)-compatible private WebSocket relay — without opening ports, VPNs, or public IPs.

## How it works

```text
[Controlling Orca A]                                         [Remote Orca B]
  │ Native Remote Orca Server                                   ▲ Local WS (127.0.0.1:6768)
  │ (endpoint rewritten to ws://127.0.0.1:16768)                │ (from orca-runtime.json)
  ▼                                                             │
[Plugin A · Client (trusted-worker)]               [Plugin B · Host (trusted-worker)]
  │ 1. Local RFC 6455 WS proxy on 127.0.0.1:16768               │ 1. Outbound WS: role=host-control
  │ 2. On each Orca socket -> outbound role=client              │ 2. On connected -> outbound role=host-data
  │ 3. Forwards Orca's E2EE frames verbatim                     │ 3. Bridges host-data <-> local Orca WS
  └───────────────────►  OpenChamber Private Relay  ◄───────────┘
                           (wss://your-relay/ws)
```

- **Protocol-compatible with `openchamber/openchamber-relay` (Layer 1)**: ECDSA P-256 self-certifying `serverId`, signed `host-control` / `host-data` handshakes, client buffering, and Cloudflare `relay-retire` frame handling.
- **Native Orca UX**: Rewrites only the `endpoint` field inside Orca's native `orca://pair?code=...` offer to the local loopback proxy and registers it via `orca environment add`, so remote repos, worktrees, terminals, chats, files, and port forwarding appear natively in Orca's sidebar.
- **End-to-end encrypted**: Orca performs its own E2EE handshake and authentication on top of the forwarded WebSocket frames; the relay never sees plaintext.
- **Zero runtime dependencies**: Pure TypeScript running directly on Orca's Node.js plugin worker (`node:http`, `node:crypto`, WebCrypto, and native `WebSocket`).

## Deploy a private relay

Self-hosting [`openchamber/openchamber-relay`](https://github.com/openchamber/openchamber-relay) takes ~2 minutes on Cloudflare Workers (free tier) or Docker:

```sh
# Cloudflare Workers
git clone https://github.com/openchamber/openchamber-relay.git
cd openchamber-relay && npm install && npx wrangler deploy
# -> wss://openchamber-relay.<account>.workers.dev/ws

# Or Docker (put Caddy/nginx TLS in front)
docker run -d -p 8788:8788 ghcr.io/openchamber/openchamber-relay:latest
```

## Usage

1. **On the remote (host) Orca**:
   - Open the **Remote Relay** sidebar panel → **Share this Orca** tab.
   - Enter your relay WebSocket URL (e.g. `wss://relay.example.com/ws`), click **Save URL** and **Test /health**.
   - Click **Generate Share Code** (starts the host bridge automatically and calls `orca pair --json`).
   - Copy the generated `orca-relay://connect?code=...` share code.
2. **On the controlling (client) Orca**:
   - Open **Remote Relay** → **Connect** tab.
   - Paste the share code and click **Connect via Relay**.
   - The plugin starts a persistent localhost WebSocket proxy (kept warm via the status bar item) and registers the remote server in Orca automatically.

## Development & Verification

```sh
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin dev watch . --check --json
```
