# orca-plugins

An [Orca](https://onorca.dev) plugin catalog & monorepo maintained by [@pcmid](https://github.com/pcmid).

## Plugins

| Plugin Key | Path | Description |
| --- | --- | --- |
| `pcmid.remote-relay` | [`plugins/remote-relay`](./plugins/remote-relay) | Connect one Orca instance to another through an OpenChamber-compatible private WebSocket relay without opening ports. |

## Install from GitHub

```sh
# 1. Add this repository as an Orca plugin catalog (first run prints an approval command with --approve)
orca plugin catalog add pcmid/orca-plugins

# 2. Install the plugin (first run prints an approval command with --approve)
orca plugin install pcmid.remote-relay

# Update later
orca plugin update --all
```

> Works with both public and private GitHub repositories (uses the Orca host's Git / `gh` / SSH credentials).

## Publishing a new release

After committing changes under `plugins/<name>`:

```sh
# 1. Validate, test, and check
orca plugin validate plugins/remote-relay --json
orca plugin test plugins/remote-relay --json
orca plugin check plugins/remote-relay --json

# 2. Generate the catalog release entry for committed HEAD and prepend it to orca-catalog.json
orca plugin release-entry plugins/remote-relay --json

# 3. Validate the catalog and commit
orca plugin validate orca-catalog.json --json
```
