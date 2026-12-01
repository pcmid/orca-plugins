// Remote Relay panel (HTML frame). Redesigned with Refactoring UI rules:
// one primary action per view, technical details folded away, 3 text levels, no label:value walls.
import type { RelayStateDto, TunnelStatusDto } from './protocol.ts'
import { renderQrSvg } from './qr.ts'

const ZH = /^zh\b/i.test(orca.locale ?? navigator.language ?? '')

const T = {
  tabHost: ZH ? '共享本机' : 'Share this Orca',
  tabConnect: ZH ? '连接其他 Orca' : 'Connect to Orca',
  setupTitle: ZH ? '设置中转服务器' : 'Set up a relay',
  setupLead: ZH
    ? '填写自建 OpenChamber Relay 的地址。保存后本机会自动上线，其他设备即可通过它访问这台 Orca，无需开放端口。'
    : 'Enter your self-hosted OpenChamber relay. This Orca goes online as soon as you save; no ports are opened.',
  relayUrl: ZH ? 'Relay 地址' : 'Relay URL',
  launcherUrl: ZH ? '手机启动页地址（可选）' : 'Phone launcher URL (optional)',
  launcherHelp: ZH ? '填写后，二维码可直接用手机相机扫描打开。' : 'Lets phones open the pairing link straight from the camera.',
  save: ZH ? '保存' : 'Save',
  cancel: ZH ? '取消' : 'Cancel',
  testRelay: ZH ? '测试连接' : 'Test relay',
  settings: ZH ? '设置' : 'Settings',
  st_connected: ZH ? '在线' : 'Online',
  st_connecting: ZH ? '正在连接…' : 'Connecting…',
  st_reconnecting: ZH ? '正在重连…' : 'Reconnecting…',
  st_error: ZH ? '连接出错' : 'Connection error',
  st_stopped: ZH ? '未上线' : 'Offline',
  viaRelay: (host: string) => (ZH ? `经 ${host}` : `via ${host}`),
  activeSessions: (n: number) => (ZH ? `${n} 个设备正在使用` : `${n} active session${n === 1 ? '' : 's'}`),
  pairTitle: ZH ? '添加新设备' : 'Pair a device',
  pairLead: ZH
    ? '生成一次性配对链接，用手机扫码或在另一台 Orca 中粘贴。10 分钟内有效。'
    : 'Create a one-time link to scan with a phone or paste into another Orca. Valid for 10 minutes.',
  createLink: ZH ? '生成配对链接' : 'Create pairing link',
  needOnline: ZH ? '本机上线后才能生成配对链接。' : 'This Orca must be online to create a pairing link.',
  scanHint: ZH ? '用手机相机扫描，或复制链接' : 'Scan with your phone camera, or copy the link',
  copy: ZH ? '复制' : 'Copy',
  copied: ZH ? '已复制' : 'Copied',
  expiresIn: (s: string) => (ZH ? `${s} 后失效` : `Expires in ${s}`),
  expired: ZH ? '已失效' : 'Expired',
  newLink: ZH ? '换一个链接' : 'New link',
  revoke: ZH ? '作废' : 'Revoke',
  devices: ZH ? '已配对设备' : 'Paired devices',
  noDevices: ZH ? '还没有配对的设备。' : 'No devices paired yet.',
  lastSeen: (s: string) => (ZH ? `最近使用 ${s}` : `Last used ${s}`),
  justNow: ZH ? '刚刚使用过' : 'Used just now',
  remove: ZH ? '移除' : 'Remove',
  confirmRemove: ZH ? '确认移除？' : 'Confirm?',
  details: ZH ? '技术信息' : 'Details',
  serverId: 'Server ID',
  localOrca: ZH ? '本机 Orca 地址' : 'Local Orca address',
  traffic: ZH ? '流量' : 'Traffic',
  sending: ZH ? '发出' : 'Sending',
  receiving: ZH ? '收到' : 'Receiving',
  totals: ZH ? '累计' : 'Total',
  totalsValue: (sent: string, recv: string, n: number) =>
    ZH ? `发出 ${sent} · 收到 ${recv} · ${n} 次连接` : `${sent} sent · ${recv} received · ${n} connection${n === 1 ? '' : 's'}`,
  connectTitle: ZH ? '连接另一台 Orca' : 'Connect another Orca',
  connectLead: ZH
    ? '在那台 Orca 的「共享本机」里生成配对链接，复制后粘贴到这里。'
    : 'Create a pairing link in “Share this Orca” on the other machine and paste it here.',
  pasteLink: ZH ? '配对链接' : 'Pairing link',
  name: ZH ? '名称（可选）' : 'Name (optional)',
  namePlaceholder: ZH ? '默认使用对方的电脑名' : 'Defaults to its computer name',
  connect: ZH ? '连接' : 'Connect',
  servers: ZH ? '已连接的 Orca' : 'Connected Orca',
  noServers: ZH ? '还没有连接其他 Orca。连接后会出现在 Orca 的远程服务器列表里。' : 'No remote Orca yet. Connected ones appear in Orca’s remote server list.',
  t_listening: ZH ? '已连接' : 'Connected',
  t_stopped: ZH ? '已停止' : 'Stopped',
  t_error: ZH ? '出错' : 'Error',
  start: ZH ? '启动' : 'Start',
  stop: ZH ? '停止' : 'Stop',
  pasteFirst: ZH ? '先粘贴配对链接。' : 'Paste a pairing link first.',
  saved: ZH ? '已保存，本机正在上线。' : 'Saved. Going online…',
  cleared: ZH ? '已清除，本机已下线。' : 'Cleared. This Orca is offline.',
  healthy: (ms: number) => (ZH ? `Relay 可用 · ${ms} ms` : `Relay reachable · ${ms} ms`),
  unhealthy: (e: string) => (ZH ? `无法访问 Relay：${e}` : `Relay unreachable: ${e}`),
  copyFailed: ZH ? '复制失败，请手动选择链接复制。' : 'Could not copy. Select the link manually.',
  connectedTo: (n: string) => (ZH ? `已连接「${n}」，可在远程服务器列表中打开。` : `Connected “${n}”. Open it from the remote server list.`),
  loading: ZH ? '正在加载…' : 'Loading…'
}

type Tab = 'host' | 'connect'

let state: RelayStateDto | null = null
let tab: Tab = 'host'
let editingSettings = false
let relayDraft = ''
let launcherDraft = ''
let shareInput = ''
let nameInput = ''
let busy = false
let notice: { tone: 'info' | 'danger'; text: string } | null = null
let healthText: { ok: boolean; text: string } | null = null
let copiedAt = 0
let detailsOpen = false
const armed = new Map<string, number>()

const root = document.getElementById('app')!

const esc = (s: string) =>
  s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')

function relayHost(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

function bytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

/** Throughput with a stable unit width so the number doesn't jump around every second. */
function rate(n: number): { value: string; unit: string } {
  if (n < 1024) return { value: String(n), unit: 'B/s' }
  if (n < 1024 * 1024) return { value: (n / 1024).toFixed(n < 10 * 1024 ? 1 : 0), unit: 'KB/s' }
  return { value: (n / 1024 / 1024).toFixed(1), unit: 'MB/s' }
}

function totalsText(h: RelayStateDto['host']): string {
  return esc(T.totalsValue(bytes(h.bytesDown), bytes(h.bytesUp), h.totalConnections))
}

function rateTile(id: string, arrow: string, label: string, n: number): string {
  const r = rate(n)
  return `
    <div class="tile" data-idle="${n === 0}" id="${id}">
      <div class="tile-label"><span class="arrow">${arrow}</span>${label}</div>
      <div class="tile-value"><span class="num">${r.value}</span><span class="unit">${r.unit}</span></div>
    </div>`
}

function bandwidthTiles(h: RelayStateDto['host']): string {
  return `<div class="tiles">${rateTile('rate-up', '↑', T.sending, h.rateUp)}${rateTile('rate-down', '↓', T.receiving, h.rateDown)}</div>`
}

/** Patch live numbers in place; returns false when the layout itself needs a re-render. */
function patchLiveNumbers(next: RelayStateDto): boolean {
  const prev = state
  if (!prev) return false
  const strip = (s: RelayStateDto) =>
    JSON.stringify({ ...s, host: { ...s.host, rateUp: 0, rateDown: 0, bytesUp: 0, bytesDown: 0 } })
  if (strip(prev) !== strip(next)) return false
  for (const [id, n] of [['rate-up', next.host.rateUp], ['rate-down', next.host.rateDown]] as const) {
    const el = document.getElementById(id)
    if (!el) continue
    const r = rate(n)
    el.dataset.idle = String(n === 0)
    el.querySelector('.num')!.textContent = r.value
    el.querySelector('.unit')!.textContent = r.unit
  }
  const totals = document.getElementById('totals')
  if (totals) totals.innerHTML = totalsText(next.host)
  return true
}

function countdown(expiresAt: number): string {
  const s = Math.max(0, Math.floor((expiresAt - Date.now()) / 1000))
  if (s === 0) return T.expired
  return T.expiresIn(`${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`)
}

function ago(ts: number): string {
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  const rtf = new Intl.RelativeTimeFormat(ZH ? 'zh' : 'en', { numeric: 'auto' })
  if (s < 60) return rtf.format(0, 'second')
  if (s < 3600) return rtf.format(-Math.floor(s / 60), 'minute')
  if (s < 86400) return rtf.format(-Math.floor(s / 3600), 'hour')
  return rtf.format(-Math.floor(s / 86400), 'day')
}

const icon = {
  gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/></svg>'
}

function hostStatus(s: RelayStateDto['host']['status']): { dot: string; label: string } {
  switch (s) {
    case 'connected':
      return { dot: 'ok', label: T.st_connected }
    case 'connecting':
      return { dot: 'warn', label: T.st_connecting }
    case 'reconnecting':
      return { dot: 'warn', label: T.st_reconnecting }
    case 'error':
      return { dot: 'danger', label: T.st_error }
    default:
      return { dot: '', label: T.st_stopped }
  }
}

function tunnelStatus(s: TunnelStatusDto['status']): { dot: string; label: string } {
  if (s === 'listening') return { dot: 'ok', label: T.t_listening }
  if (s === 'error') return { dot: 'danger', label: T.t_error }
  return { dot: '', label: T.t_stopped }
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

function applyState(next: RelayStateDto): void {
  const first = state === null
  if (!first && patchLiveNumbers(next)) {
    state = next
    return
  }
  state = next
  if (first) {
    relayDraft = next.relayUrl
    launcherDraft = next.launcherUrl
  }
  render()
}

async function run(fn: () => Promise<void>): Promise<void> {
  if (busy) return
  busy = true
  notice = null
  render()
  try {
    await fn()
  } catch (err) {
    notice = { tone: 'danger', text: err instanceof Error ? err.message : String(err) }
  } finally {
    busy = false
    render()
  }
}

/** Destructive actions need a second click within 3 s; the button reads “Confirm?” meanwhile. */
function confirmTwice(key: string): boolean {
  const at = armed.get(key)
  if (at && Date.now() - at < 3000) {
    armed.delete(key)
    return true
  }
  armed.set(key, Date.now())
  setTimeout(() => {
    if (armed.get(key) === at || (armed.has(key) && Date.now() - armed.get(key)! >= 3000)) {
      armed.delete(key)
      render()
    }
  }, 3100)
  render()
  return false
}

const saveSettings = () =>
  run(async () => {
    const next = await orca.plugin.request('relay.settings.save', {
      relayUrl: relayDraft.trim(),
      launcherUrl: launcherDraft.trim()
    })
    relayDraft = next.relayUrl
    launcherDraft = next.launcherUrl
    editingSettings = false
    healthText = null
    applyState(next)
    notice = { tone: 'info', text: next.relayUrl ? T.saved : T.cleared }
  })

const testRelay = () =>
  run(async () => {
    const url = relayDraft.trim()
    if (!url) return
    const res = await orca.plugin.request('relay.health', { relayUrl: url })
    healthText = { ok: res.ok, text: res.ok ? T.healthy(res.latencyMs) : T.unhealthy(res.error ?? '—') }
  })

const createLink = () =>
  run(async () => {
    const res = await orca.plugin.request('relay.host.generateShare', {})
    copiedAt = 0
    applyState(res.state)
  })

const revokeLink = () => {
  if (!confirmTwice('revoke')) return
  return run(async () => {
    copiedAt = 0
    applyState(await orca.plugin.request('relay.host.deleteShare'))
  })
}

async function copyLink(): Promise<void> {
  const code = state?.host.shareCode
  if (!code) return
  let ok = false
  try {
    ok = (await orca.plugin.request('relay.clipboard.copy', { text: code })).ok
  } catch {
    ok = false
  }
  if (!ok) {
    try {
      await navigator.clipboard.writeText(code)
      ok = true
    } catch {
      ok = false
    }
  }
  if (ok) {
    copiedAt = Date.now()
    setTimeout(render, 1800)
  } else {
    notice = { tone: 'danger', text: T.copyFailed }
  }
  render()
}

const removeDevice = (id: string) => {
  if (!confirmTwice(`device:${id}`)) return
  return run(async () => {
    applyState(await orca.plugin.request('relay.host.removeDevice', { deviceId: id }))
  })
}

const connect = () => {
  const code = shareInput.trim()
  if (!code) {
    notice = { tone: 'danger', text: T.pasteFirst }
    render()
    return
  }
  return run(async () => {
    const name = nameInput.trim()
    const res = await orca.plugin.request('relay.tunnel.connect', {
      shareCode: code,
      ...(name ? { name } : {})
    })
    shareInput = ''
    nameInput = ''
    applyState(res.state)
    notice = { tone: 'info', text: T.connectedTo(res.tunnel.name) }
  })
}

const toggleTunnel = (t: TunnelStatusDto) =>
  run(async () => {
    applyState(
      t.status === 'listening'
        ? await orca.plugin.request('relay.tunnel.stop', { id: t.id })
        : await orca.plugin.request('relay.tunnel.start', { id: t.id })
    )
  })

const removeTunnel = (id: string) => {
  if (!confirmTwice(`tunnel:${id}`)) return
  return run(async () => {
    applyState(await orca.plugin.request('relay.tunnel.remove', { id, removeEnvironment: true }))
  })
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

const dis = () => (busy ? 'disabled' : '')

function settingsForm(canCancel: boolean): string {
  return `
    <div class="stack-12">
      <label class="field">${T.relayUrl}
        <input id="relay" type="text" placeholder="wss://relay.example.com/ws" value="${esc(relayDraft)}" autocomplete="off" spellcheck="false" ${dis()} />
      </label>
      <label class="field">${T.launcherUrl}
        <input id="launcher" type="text" placeholder="https://example.com/orca/" value="${esc(launcherDraft)}" autocomplete="off" spellcheck="false" ${dis()} />
        <span class="faint">${T.launcherHelp}</span>
      </label>
      ${healthText ? `<div class="muted" style="color:${healthText.ok ? 'var(--ok)' : 'var(--danger)'}">${esc(healthText.text)}</div>` : ''}
      <div class="row">
        <button id="save" class="btn btn-primary" ${dis()}>${T.save}</button>
        ${canCancel ? `<button id="cancel-settings" class="btn" ${dis()}>${T.cancel}</button>` : ''}
        <span class="grow"></span>
        <button id="test" class="link" ${dis()}>${T.testRelay}</button>
      </div>
    </div>`
}

function hostView(s: RelayStateDto): string {
  const h = s.host

  if (!s.relayUrl) {
    return `
      <section class="card stack-12">
        <div class="stack-4">
          <div class="status-title">${T.setupTitle}</div>
          <div class="muted">${T.setupLead}</div>
        </div>
        ${settingsForm(false)}
      </section>`
  }

  const st = hostStatus(h.status)
  const sub = [T.viaRelay(relayHost(s.relayUrl))]
  if (h.activeConnections > 0) sub.push(T.activeSessions(h.activeConnections))

  const statusCard = `
    <section class="card stack-12">
      <div class="row">
        <span class="dot ${st.dot}"></span>
        <div class="grow stack-4" style="gap:0">
          <div class="status-title">${st.label}</div>
          <div class="muted ellipsis">${esc(sub.join(' · '))}</div>
        </div>
        <button id="toggle-settings" class="icon-btn" title="${T.settings}" aria-label="${T.settings}" aria-expanded="${editingSettings}">${icon.gear}</button>
      </div>
      ${h.lastError && h.status !== 'connected' ? `<div class="notice danger">${esc(h.lastError)}</div>` : ''}
      ${h.status === 'connected' ? bandwidthTiles(h) : ''}
      ${editingSettings ? settingsForm(true) : ''}
    </section>`

  let pairCard: string
  if (h.shareCode && h.shareCodeExpiresAt) {
    const done = Date.now() - copiedAt < 1800
    pairCard = `
      <section class="card stack-12">
        <div class="row">
          <div class="section-title grow">${T.pairTitle}</div>
          <span id="countdown" class="faint">${countdown(h.shareCodeExpiresAt)}</span>
        </div>
        <div class="qr">${renderQrSvg(h.shareCode, 168)}</div>
        <div class="faint" style="text-align:center">${T.scanHint}</div>
        <div class="copy-field">
          <span class="mono ellipsis grow" title="${esc(h.shareCode)}">${esc(h.shareCode)}</span>
          <button id="copy" class="btn" ${done ? 'data-done' : ''}>${done ? `✓ ${T.copied}` : T.copy}</button>
        </div>
        <div class="row">
          <button id="new-link" class="link" ${dis()}>${T.newLink}</button>
          <span class="grow"></span>
          <button id="revoke" class="link link-danger" ${armed.has('revoke') ? 'data-armed' : ''} ${dis()}>${armed.has('revoke') ? T.confirmRemove : T.revoke}</button>
        </div>
      </section>`
  } else {
    const online = h.status === 'connected'
    pairCard = `
      <section class="card stack-12">
        <div class="stack-4">
          <div class="section-title">${T.pairTitle}</div>
          <div class="muted">${online ? T.pairLead : T.needOnline}</div>
        </div>
        <button id="create-link" class="btn btn-primary btn-block" ${online && !busy ? '' : 'disabled'}>${T.createLink}</button>
      </section>`
  }

  const devices =
    h.pairedDevices.length === 0
      ? `<div class="faint">${T.noDevices}</div>`
      : h.pairedDevices
          .map((d) => {
            const key = `device:${d.deviceId}`
            return `
            <div class="list-row">
              <div class="grow">
                <div class="name ellipsis">${esc(d.name)}</div>
                <div class="faint">${Date.now() - d.lastSeenAt < 60_000 ? T.justNow : T.lastSeen(ago(d.lastSeenAt))}</div>
              </div>
              <button class="link link-danger" data-remove-device="${esc(d.deviceId)}" ${armed.has(key) ? 'data-armed' : ''} ${dis()}>${armed.has(key) ? T.confirmRemove : T.remove}</button>
            </div>`
          })
          .join('')

  const details = `
    <details id="details" ${detailsOpen ? 'open' : ''}>
      <summary class="link disclosure">${T.details}</summary>
      <div class="facts">
        <div class="fact">
          <div class="fact-label">${T.serverId}</div>
          <div class="fact-value mono">${esc(h.serverId ?? '—')}</div>
        </div>
        <div class="fact">
          <div class="fact-label">${T.localOrca}</div>
          <div class="fact-value mono">${esc(h.localOrcaEndpoint ?? '—')}</div>
        </div>
        <div class="fact">
          <div class="fact-label">${T.totals}</div>
          <div id="totals" class="fact-value">${totalsText(h)}</div>
        </div>
      </div>
    </details>`

  return `
    ${statusCard}
    ${pairCard}
    <section class="stack-8">
      <div class="section-title">${T.devices}${h.pairedDevices.length ? ` · ${h.pairedDevices.length}` : ''}</div>
      <div>${devices}</div>
    </section>
    ${details}`
}

function connectView(s: RelayStateDto): string {
  const list =
    s.tunnels.length === 0
      ? `<div class="empty">${T.noServers}</div>`
      : s.tunnels
          .map((t) => {
            const st = tunnelStatus(t.status)
            const key = `tunnel:${t.id}`
            return `
            <div class="list-row">
              <span class="dot ${st.dot}"></span>
              <div class="grow">
                <div class="name ellipsis">${esc(t.name)}</div>
                <div class="faint ellipsis">${st.label} · ${esc(relayHost(t.relayUrl))}${t.lastError ? ` · ${esc(t.lastError)}` : ''}</div>
              </div>
              <button class="link" data-toggle="${esc(t.id)}" ${dis()}>${t.status === 'listening' ? T.stop : T.start}</button>
              <button class="link link-danger" data-remove-tunnel="${esc(t.id)}" ${armed.has(key) ? 'data-armed' : ''} ${dis()}>${armed.has(key) ? T.confirmRemove : T.remove}</button>
            </div>`
          })
          .join('')

  return `
    <section class="card stack-12">
      <div class="stack-4">
        <div class="status-title">${T.connectTitle}</div>
        <div class="muted">${T.connectLead}</div>
      </div>
      <label class="field">${T.pasteLink}
        <textarea id="share" placeholder="https://…#pair=… / orca-relay://…" spellcheck="false" ${dis()}>${esc(shareInput)}</textarea>
      </label>
      <label class="field">${T.name}
        <input id="name" type="text" placeholder="${T.namePlaceholder}" value="${esc(nameInput)}" autocomplete="off" ${dis()} />
      </label>
      <button id="connect" class="btn btn-primary btn-block" ${dis()}>${T.connect}</button>
    </section>
    <section class="stack-8">
      <div class="section-title">${T.servers}${s.tunnels.length ? ` · ${s.tunnels.length}` : ''}</div>
      <div>${list}</div>
    </section>`
}

function render(): void {
  if (!state) {
    root.innerHTML = `<div class="faint">${T.loading}</div>`
    return
  }

  const active = document.activeElement
  const focusId = active?.id || null
  const sel =
    active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement
      ? [active.selectionStart, active.selectionEnd]
      : null

  root.innerHTML = `
    <div class="segmented" role="tablist">
      <button id="tab-host" role="tab" aria-selected="${tab === 'host'}">${T.tabHost}</button>
      <button id="tab-connect" role="tab" aria-selected="${tab === 'connect'}">${T.tabConnect}</button>
    </div>
    ${notice ? `<div class="notice ${notice.tone === 'danger' ? 'danger' : ''}">${esc(notice.text)}</div>` : ''}
    ${tab === 'host' ? hostView(state) : connectView(state)}
  `
  bind()

  if (focusId) {
    const el = document.getElementById(focusId)
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      el.focus()
      if (sel && sel[0] !== null && sel[1] !== null) el.setSelectionRange(sel[0], sel[1])
    }
  }
}

function on(id: string, ev: string, fn: (e: Event) => void): void {
  document.getElementById(id)?.addEventListener(ev, fn)
}

function bind(): void {
  on('tab-host', 'click', () => {
    tab = 'host'
    notice = null
    render()
  })
  on('tab-connect', 'click', () => {
    tab = 'connect'
    notice = null
    render()
  })
  on('relay', 'input', (e) => (relayDraft = (e.target as HTMLInputElement).value))
  on('launcher', 'input', (e) => (launcherDraft = (e.target as HTMLInputElement).value))
  for (const id of ['relay', 'launcher', 'name']) {
    on(id, 'keydown', (e) => {
      if ((e as KeyboardEvent).key !== 'Enter') return
      void (id === 'name' ? connect() : saveSettings())
    })
  }
  on('save', 'click', () => void saveSettings())
  on('test', 'click', () => void testRelay())
  on('cancel-settings', 'click', () => {
    editingSettings = false
    relayDraft = state?.relayUrl ?? ''
    launcherDraft = state?.launcherUrl ?? ''
    healthText = null
    render()
  })
  on('toggle-settings', 'click', () => {
    editingSettings = !editingSettings
    render()
  })
  on('create-link', 'click', () => void createLink())
  on('new-link', 'click', () => void createLink())
  on('revoke', 'click', () => void revokeLink())
  on('copy', 'click', () => void copyLink())
  on('details', 'toggle', (e) => (detailsOpen = (e.target as HTMLDetailsElement).open))
  on('share', 'input', (e) => (shareInput = (e.target as HTMLTextAreaElement).value))
  on('name', 'input', (e) => (nameInput = (e.target as HTMLInputElement).value))
  on('connect', 'click', () => void connect())

  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-remove-device]')) {
    b.addEventListener('click', () => void removeDevice(b.dataset.removeDevice!))
  }
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-toggle]')) {
    b.addEventListener('click', () => {
      const t = state?.tunnels.find((x) => x.id === b.dataset.toggle)
      if (t) void toggleTunnel(t)
    })
  }
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-remove-tunnel]')) {
    b.addEventListener('click', () => void removeTunnel(b.dataset.removeTunnel!))
  }
}

// Countdown ticks in place, so typing is never interrupted by a re-render.
setInterval(() => {
  const el = document.getElementById('countdown')
  const at = state?.host.shareCodeExpiresAt
  if (el && at) el.textContent = countdown(at)
}, 1000)

orca.plugin.on('relay.changed', (next) => applyState(next))

void orca.plugin
  .request('relay.state')
  .then(applyState)
  .catch((err) => {
    notice = { tone: 'danger', text: err instanceof Error ? err.message : String(err) }
    state = state ?? null
    render()
  })
