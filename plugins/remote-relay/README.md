# Remote Relay (`remote-relay`)

An [Orca](https://onorca.dev) plugin that connects **desktop Orca ↔ desktop Orca** and **phone/browser ↔ desktop Orca** through a self-hosted [OpenChamber private relay](https://github.com/openchamber/openchamber-relay) — without opening ports, VPNs, or modifying the relay server.

## Architecture

```text
[Controlling Orca / Phone Browser]
  ├─ Desktop Orca: localhost RFC 6455 WS proxy -> single E2EE mux tunnel
  └─ Phone Browser: static launcher/ (Service Worker + WS shim) -> single E2EE mux tunnel
                                  │
                     OpenChamber Private Relay (unmodified)
                            (wss://your-relay/ws)
                                  │
                     [Host Orca: remote-relay worker]
                       ├── HTTP -> local Orca Web (web-index.html + ./assets/*)
                       └── WS   -> local Orca runtime (ws://127.0.0.1:6768)
```

- **Layer 1 (OpenChamber Relay v1)**: Standard `host-control`, `host-data`, `client` sockets + Cloudflare `relay-retire` handling.
- **Layer 2 (End-to-End Encryption)**: Ephemeral ECDH P-256 + ECDSA P-256 host `serverId` & device authentication + HKDF-SHA256 + directional AES-256-GCM with monotonic frame counters. The relay only sees ciphertext.
- **Layer 3 (Single-Connection Multiplexing)**: All HTTP requests and WebSocket sessions share one relay connection per paired device (avoiding OpenChamber relay's 16-client / 60-connects-per-min ceiling).
- **10-minute expiring share links**: Share codes expire after 10 minutes and can be deleted/revoked anytime (rotating the unused Orca pairing offer).

## Phone / Browser Launcher (`launcher/`)

Deploy the static `plugins/remote-relay/launcher/` directory once to any HTTPS static host (Cloudflare Pages, GitHub Pages, or a Caddy `file_server`):

1. Deploy `launcher/` (e.g. `https://orca-remote.example.com/`). Keep this origin dedicated to the launcher because paired device keys are stored in `localStorage`.
2. In Orca's **Remote Relay → Share this Orca**, set **Relay WebSocket URL** and **Web launcher URL**, then click **Save**.
3. Click **Generate Share Code** to get a 10-minute link (`https://orca-remote.example.com/#pair=...`).
4. Open that link on your phone (or paste it into another Orca's **Connect** tab). The launcher pairs over E2EE, streams Orca Web directly from your desktop via Service Worker, and tunnels WebSockets over the same OpenChamber relay connection.

## Development & Verification

```sh
orca plugin validate plugins/remote-relay --json
orca plugin test plugins/remote-relay --json
orca plugin check plugins/remote-relay --json
orca plugin dev load plugins/remote-relay --json
```
