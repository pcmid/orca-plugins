# orca-plugins

A collection of [Orca](https://onorca.dev) plugins maintained by [@pcmid](https://github.com/pcmid).

## Plugins

| Plugin | Path | Description |
| --- | --- | --- |
| **Remote Relay** (`remote-relay`) | [`plugins/remote-relay`](./plugins/remote-relay) | Connect one Orca instance to another through an OpenChamber-compatible private WebSocket relay without opening ports. |

## Development

```sh
# Validate, test, and check a plugin
orca plugin validate plugins/remote-relay --json
orca plugin test plugins/remote-relay --json
orca plugin check plugins/remote-relay --json

# Load into local Orca for development
orca plugin dev load plugins/remote-relay --json
```
