// Local Orca runtime discovery and CLI bridge (pair + environment management).

import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'

export type OrcaRuntimeTransport = {
  kind: string
  endpoint: string
}

export type OrcaRuntimeInfo = {
  runtimeId: string
  pid?: number
  wsEndpoint: string
  runtimeFilePath: string
}

export type OrcaPairingOfferResult = {
  pairingCode: string
  endpoint?: string
  raw: Record<string, unknown>
}

export type OrcaEnvironmentRecord = {
  id: string
  name: string
  endpoint?: string
  runtimeId?: string
}

export type OrcaCliAdapter = {
  discoverLocalWsEndpoint(): OrcaRuntimeInfo
  createPairingOffer(options?: { rotate?: boolean; grantDesktopControl?: boolean }): Promise<OrcaPairingOfferResult>
  addEnvironment(name: string, pairingCode: string): Promise<OrcaEnvironmentRecord>
  removeEnvironment(selector: string): Promise<void>
  listEnvironments(): Promise<OrcaEnvironmentRecord[]>
  getHostDisplayName(): string
}

export function normalizeLocalWsEndpoint(endpoint: string): string {
  const url = new URL(endpoint)
  if (url.hostname === '0.0.0.0' || url.hostname === '') {
    url.hostname = '127.0.0.1'
  } else if (url.hostname === '::' || url.hostname === '[::]') {
    url.hostname = '[::1]'
  }
  return url.toString().replace(/\/$/, '')
}

export function candidateOrcaRuntimePaths(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  home: string = homedir()
): string[] {
  const candidates: string[] = []
  if (env.ORCA_USER_DATA_DIR) {
    candidates.push(join(env.ORCA_USER_DATA_DIR, 'orca-runtime.json'))
  }
  if (env.ORCA_E2E_USER_DATA_DIR) {
    candidates.push(join(env.ORCA_E2E_USER_DATA_DIR, 'orca-runtime.json'))
  }
  if (platform === 'darwin') {
    candidates.push(join(home, 'Library', 'Application Support', 'orca', 'orca-runtime.json'))
    candidates.push(join(home, 'Library', 'Application Support', 'Orca', 'orca-runtime.json'))
  } else if (platform === 'win32') {
    const appData = env.APPDATA ?? join(home, 'AppData', 'Roaming')
    candidates.push(join(appData, 'orca', 'orca-runtime.json'))
    candidates.push(join(appData, 'Orca', 'orca-runtime.json'))
  } else {
    const configHome = env.XDG_CONFIG_HOME ?? join(home, '.config')
    candidates.push(join(configHome, 'orca', 'orca-runtime.json'))
    candidates.push(join(configHome, 'Orca', 'orca-runtime.json'))
  }
  return [...new Set(candidates)]
}

export function discoverLocalOrcaRuntime(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  home: string = homedir()
): OrcaRuntimeInfo {
  const paths = candidateOrcaRuntimePaths(env, platform, home)
  for (const filePath of paths) {
    if (!existsSync(filePath)) continue
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
    } catch {
      continue
    }
    const transports: OrcaRuntimeTransport[] = Array.isArray(parsed.transports)
      ? (parsed.transports as OrcaRuntimeTransport[])
      : parsed.transport && typeof parsed.transport === 'object'
        ? [parsed.transport as OrcaRuntimeTransport]
        : []
    const ws = transports.find(
      (t) => t && t.kind === 'websocket' && typeof t.endpoint === 'string' && t.endpoint.length > 0
    )
    if (ws) {
      return {
        runtimeId: typeof parsed.runtimeId === 'string' ? parsed.runtimeId : 'local',
        pid: typeof parsed.pid === 'number' ? parsed.pid : undefined,
        wsEndpoint: normalizeLocalWsEndpoint(ws.endpoint),
        runtimeFilePath: filePath
      }
    }
  }
  throw new Error(
    `Could not locate a running Orca WebSocket endpoint in orca-runtime.json (checked: ${paths.join(', ')}).`
  )
}

export function resolveOrcaCliCommand(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform
): string {
  if (env.ORCA_CLI_COMMAND?.trim()) {
    return env.ORCA_CLI_COMMAND.trim()
  }
  if (platform === 'darwin') {
    const macAppBin = '/Applications/Orca.app/Contents/Resources/bin/orca'
    if (existsSync(macAppBin)) return macAppBin
  }
  if (platform === 'linux') {
    return 'orca-ide'
  }
  return 'orca'
}

function runOrcaCliJson(args: readonly string[], timeoutMs = 20_000): Promise<Record<string, unknown>> {
  const cli = resolveOrcaCliCommand()
  return new Promise((resolve, reject) => {
    execFile(
      cli,
      [...args, '--json'],
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, env: process.env },
      (error, stdout, stderr) => {
        const text = stdout.trim()
        if (text) {
          try {
            const parsed = JSON.parse(text) as Record<string, unknown>
            if (parsed.ok === true) {
              resolve((parsed.result as Record<string, unknown>) ?? parsed)
              return
            }
            const errObj = parsed.error as { message?: string; code?: string } | undefined
            reject(
              new Error(
                errObj?.message
                  ? `orca ${args.join(' ')}: ${errObj.message} (${errObj.code ?? 'error'})`
                  : `orca ${args.join(' ')} returned ok=false`
              )
            )
            return
          } catch {
            // fall through to generic error
          }
        }
        if (error) {
          const detail = stderr.trim() || error.message
          reject(new Error(`orca ${args.join(' ')} failed: ${detail}`))
          return
        }
        reject(new Error(`orca ${args.join(' ')} returned non-JSON output`))
      }
    )
  })
}

function extractPairingCode(result: Record<string, unknown>): string | null {
  const directKeys = ['pairingCode', 'pairingUrl', 'url', 'link', 'code', 'offerUrl']
  for (const key of directKeys) {
    const val = result[key]
    if (typeof val === 'string' && val.includes('orca://pair')) {
      return val.trim()
    }
  }
  // Search one level deeper (e.g. result.offer.url or result.pairing.code)
  for (const val of Object.values(result)) {
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      const nested = extractPairingCode(val as Record<string, unknown>)
      if (nested) return nested
    }
  }
  // Fall back to bare base64url code if explicitly keyed as `pairingCode`
  if (typeof result.pairingCode === 'string' && result.pairingCode.trim()) {
    return result.pairingCode.trim()
  }
  return null
}

export function createDefaultOrcaCliAdapter(): OrcaCliAdapter {
  return {
    discoverLocalWsEndpoint() {
      return discoverLocalOrcaRuntime()
    },

    async createPairingOffer(options = {}) {
      const args = ['pair', '--address', '127.0.0.1']
      if (options.rotate) args.push('--rotate')
      if (options.grantDesktopControl) args.push('--grant-desktop-control')
      const result = await runOrcaCliJson(args)
      const pairingCode = extractPairingCode(result)
      if (!pairingCode) {
        throw new Error('`orca pair --json` succeeded but did not return an orca://pair link')
      }
      return {
        pairingCode,
        endpoint: typeof result.endpoint === 'string' ? result.endpoint : undefined,
        raw: result
      }
    },

    async addEnvironment(name: string, pairingCode: string) {
      const result = await runOrcaCliJson(['environment', 'add', '--name', name, '--pairing-code', pairingCode])
      const env = (result.environment as Record<string, unknown> | undefined) ?? result
      return {
        id: typeof env.id === 'string' ? env.id : name,
        name: typeof env.name === 'string' ? env.name : name,
        endpoint: typeof env.endpoint === 'string' ? env.endpoint : undefined,
        runtimeId: typeof env.runtimeId === 'string' ? env.runtimeId : undefined
      }
    },

    async removeEnvironment(selector: string) {
      await runOrcaCliJson(['environment', 'rm', '--environment', selector])
    },

    async listEnvironments() {
      const result = await runOrcaCliJson(['environment', 'list'])
      const list = Array.isArray(result.environments) ? result.environments : []
      return list
        .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
        .map((item) => ({
          id: typeof item.id === 'string' ? item.id : String(item.name ?? ''),
          name: typeof item.name === 'string' ? item.name : String(item.id ?? ''),
          endpoint: typeof item.endpoint === 'string' ? item.endpoint : undefined,
          runtimeId: typeof item.runtimeId === 'string' ? item.runtimeId : undefined
        }))
    },

    getHostDisplayName() {
      return hostname().replace(/\.local$/i, '') || 'orca-host'
    }
  }
}

export async function isLocalPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer()
    probe.once('error', () => resolve(false))
    probe.once('listening', () => {
      probe.close(() => resolve(true))
    })
    probe.listen(port, '127.0.0.1')
  })
}

export async function pickAvailableLocalPort(
  startPort: number,
  reservedPorts: ReadonlySet<number>,
  maxSpan = 200
): Promise<number> {
  const base = Math.max(1024, Math.min(65000, Math.floor(startPort)))
  for (let offset = 0; offset < maxSpan && base + offset <= 65535; offset += 1) {
    const candidate = base + offset
    if (reservedPorts.has(candidate)) continue
    if (await isLocalPortAvailable(candidate)) {
      return candidate
    }
  }
  throw new Error(`No available localhost port found starting from ${base}`)
}
