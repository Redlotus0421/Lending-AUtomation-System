// The Bluetooth printer of this browser, kept connected (the web side of PrinterHub.kt).
//
// Web Bluetooth (Chrome / Edge on Android, Windows, macOS, ChromeOS) talks to BLE thermal printers. The printer
// chosen once is remembered on this device (localStorage) and connected again by itself:
//  - when the site is opened again, through navigator.bluetooth.getDevices() where the browser offers it;
//  - when the printer is turned off and on, or goes out of range and comes back (reconnect loop + advertisements);
//  - when the tab comes back to the front.
// Browsers without getDevices() forget the permission when the page closes: the printer is then chosen again once
// per visit (one tap), which the print popup asks for.

export type PrinterState =
  | { kind: 'unsupported' }
  | { kind: 'none' }
  | { kind: 'choose-again'; name: string }
  | { kind: 'connecting'; name: string }
  | { kind: 'connected'; name: string }
  | { kind: 'offline'; name: string }

type BtCharacteristic = {
  properties: { write: boolean; writeWithoutResponse: boolean }
  writeValue?: (d: BufferSource) => Promise<void>
  writeValueWithResponse?: (d: BufferSource) => Promise<void>
  writeValueWithoutResponse?: (d: BufferSource) => Promise<void>
}
type BtServer = { connected: boolean; getPrimaryServices: () => Promise<{ uuid: string; getCharacteristics: () => Promise<BtCharacteristic[]> }[]> }
type BtDevice = EventTarget & {
  id: string
  name?: string
  gatt?: BtServer & { connect: () => Promise<BtServer>; disconnect: () => void }
  watchAdvertisements?: () => Promise<void>
}
type Bluetooth = {
  requestDevice: (o: unknown) => Promise<BtDevice>
  getDevices?: () => Promise<BtDevice[]>
}

const KEY = 'lendflow.printer'

/** Service UUIDs used by common BLE thermal printers (generic 58/80mm, Goojprt, Xprinter, MTP, PT-210, etc.). */
export const PRINTER_SERVICES = [
  '000018f0-0000-1000-8000-00805f9b34fb',
  '0000ff00-0000-1000-8000-00805f9b34fb',
  '0000ffe0-0000-1000-8000-00805f9b34fb',
  '0000fee7-0000-1000-8000-00805f9b34fb',
  '0000ae30-0000-1000-8000-00805f9b34fb',
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
  '49535343-fe7d-4ae5-8fa9-9fafd205e455',
]

const bluetooth = (): Bluetooth | undefined => (typeof navigator !== 'undefined' ? (navigator as Navigator & { bluetooth?: Bluetooth }).bluetooth : undefined)
export const bluetoothSupported = () => !!bluetooth()

const saved = (): { id: string; name: string } | null => {
  try { return JSON.parse(localStorage.getItem(KEY) ?? 'null') } catch { return null }
}

let state: PrinterState = { kind: 'none' }
const listeners = new Set<() => void>()
const set = (s: PrinterState) => { state = s; listeners.forEach((l) => l()) }
export const printerState = () => state
export const subscribePrinter = (l: () => void) => { listeners.add(l); return () => listeners.delete(l) }

let device: BtDevice | null = null
let channel: BtCharacteristic | null = null
let retry: ReturnType<typeof setTimeout> | null = null
let wait = 4000
let connecting: Promise<void> | null = null
let started = false

const nameOf = (d: BtDevice | null) => d?.name || saved()?.name || 'Bluetooth printer'

async function writableCharacteristic(server: BtServer): Promise<BtCharacteristic> {
  const services = await server.getPrimaryServices()
  // the printer services first, then any other writable channel
  const ordered = [...services.filter((s) => PRINTER_SERVICES.includes(s.uuid)), ...services.filter((s) => !PRINTER_SERVICES.includes(s.uuid))]
  for (const s of ordered) {
    for (const c of await s.getCharacteristics()) {
      if (c.properties.write || c.properties.writeWithoutResponse) return c
    }
  }
  throw new Error('This device has no printable channel. Choose your thermal printer from the list.')
}

function schedule() {
  if (retry) clearTimeout(retry)
  if (!device || document.visibilityState !== 'visible') return
  retry = setTimeout(() => { void connect() }, wait)
  wait = Math.min(Math.round(wait * 1.5), 20000)
}

/** Connects to the remembered device (once at a time). */
function connect(): Promise<void> {
  if (!device?.gatt) return Promise.resolve()
  if (device.gatt.connected && channel) return Promise.resolve()
  if (connecting) return connecting
  const d = device
  set({ kind: 'connecting', name: nameOf(d) })
  connecting = (async () => {
    try {
      const server = await d.gatt!.connect()
      channel = await writableCharacteristic(server)
      wait = 4000
      set({ kind: 'connected', name: nameOf(d) })
    } catch {
      channel = null
      set({ kind: 'offline', name: nameOf(d) })
      schedule()
    } finally {
      connecting = null
    }
  })()
  return connecting
}

function onLost() {
  channel = null
  set({ kind: 'offline', name: nameOf(device) })
  wait = 2000
  schedule()
}

function onAdvertisement() {
  // the printer was turned on again: it announces itself, connect at once
  if (state.kind === 'offline') { wait = 4000; void connect() }
}

function attach(d: BtDevice) {
  if (device && device !== d) {
    device.removeEventListener('gattserverdisconnected', onLost)
    device.removeEventListener('advertisementreceived', onAdvertisement)
    try { device.gatt?.disconnect() } catch { /* ignore */ }
  }
  device = d
  channel = null
  d.addEventListener('gattserverdisconnected', onLost)
  d.addEventListener('advertisementreceived', onAdvertisement)
  d.watchAdvertisements?.().catch(() => { /* not offered by every browser */ })
}

/** Called once when the app opens: reconnects to the printer this browser was given before. */
export async function startPrinter() {
  if (started) return
  started = true
  const bt = bluetooth()
  if (!bt) return set({ kind: 'unsupported' })
  const s = saved()
  if (!s) return set({ kind: 'none' })
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && device && state.kind !== 'connected') { wait = 4000; void connect() }
  })
  if (!bt.getDevices) return set({ kind: 'choose-again', name: s.name })
  try {
    const devices = await bt.getDevices()
    const d = devices.find((x) => x.id === s.id) ?? devices.find((x) => x.name && x.name === s.name)
    if (!d) return set({ kind: 'choose-again', name: s.name })
    attach(d)
    await connect()
  } catch {
    set({ kind: 'choose-again', name: s.name })
  }
}

/** Opens the browser's device list (must run in a tap) and remembers the printer chosen. */
export async function choosePrinter(): Promise<string> {
  const bt = bluetooth()
  if (!bt) throw new Error('Bluetooth printing is not available in this browser. Use Print / Save as PDF instead.')
  // many printers do not advertise a service, so every device is listed
  const d = await bt.requestDevice({ acceptAllDevices: true, optionalServices: PRINTER_SERVICES })
  localStorage.setItem(KEY, JSON.stringify({ id: d.id, name: d.name || 'Bluetooth printer' }))
  attach(d)
  wait = 4000
  await connect()
  if (state.kind !== 'connected') throw new Error(`Could not connect to ${nameOf(d)}. Make sure the printer is on and nearby.`)
  return nameOf(d)
}

export function forgetPrinter() {
  localStorage.removeItem(KEY)
  if (device) { try { device.gatt?.disconnect() } catch { /* ignore */ } }
  device = null
  channel = null
  set(bluetooth() ? { kind: 'none' } : { kind: 'unsupported' })
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Sends ESC/POS bytes to the printer (connecting first, or asking for it when this browser has none). */
export async function printBytes(data: Uint8Array): Promise<string> {
  if (!device) await choosePrinter()
  if (!channel || !device?.gatt?.connected) {
    wait = 4000
    await connect()
  }
  if (!channel) throw new Error(`${nameOf(device)} is not reachable. Turn the printer on — it connects by itself — then try again.`)
  const ch = channel
  // small chunks: many printers have a 20-byte BLE MTU and drop data on larger writes
  const CHUNK = 20
  try {
    for (let i = 0; i < data.length; i += CHUNK) {
      const part = data.slice(i, i + CHUNK)
      if (ch.properties.writeWithoutResponse && ch.writeValueWithoutResponse) {
        await ch.writeValueWithoutResponse(part)
        await sleep(8)
      } else if (ch.writeValueWithResponse) {
        await ch.writeValueWithResponse(part)
      } else {
        await ch.writeValue!(part)
      }
    }
  } catch {
    onLost()
    throw new Error(`The connection to ${nameOf(device)} was lost while printing. Try again.`)
  }
  return nameOf(device)
}
