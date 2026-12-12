// Data layer: fetches devices and latest readings from the Airthings Consumer
// API through airthings-relay on the hub (via the Home Screens proxy),
// normalizes them, rates each reading, and derives the shared summary.
// No React in here, so it can be unit-tested on its own.

export const PLUGIN_ID = 'airthings-air-quality';
export const SNAPSHOT_PATH = '/v1/snapshot';

export const DEFAULT_RELAY_URL = 'http://127.0.0.1:8788';
/** Without an Airthings Hub, new readings only arrive when the phone app syncs
 *  over Bluetooth, so polling often gains nothing. The API allows ~120 calls/h. */
export const DEFAULT_POLL_SECONDS = 300;
export const MIN_POLL_SECONDS = 60;
export const DEFAULT_STALE_MINUTES = 180;

export type Level = 'good' | 'fair' | 'poor';
export type DeviceLevel = Level | 'unknown';

export const READING_TYPES = ['radonShortTermAvg', 'co2', 'voc', 'pm25', 'pm1', 'temp', 'humidity', 'pressure', 'mold'] as const;
export type ReadingType = (typeof READING_TYPES)[number];

export const DEFAULT_READINGS: ReadingType[] = ['radonShortTermAvg', 'co2', 'voc', 'temp', 'humidity', 'mold'];

export interface Reading {
  type: ReadingType;
  value: number;
  level: Level | null;
}

export interface Device {
  serial: string;
  name: string;
  model: string | null;
  readings: Reading[];
  /** Epoch ms of the device's latest reading (= the app's last sync without a hub). */
  recordedAt: number | null;
  batteryPct: number | null;
  level: DeviceLevel;
}

// ─── Rating (Airthings' own thresholds) ──────────────────────────────────────

const UNITS: Record<ReadingType, string> = {
  radonShortTermAvg: 'Bq/m³',
  co2: 'ppm',
  voc: 'ppb',
  pm25: 'µg/m³',
  pm1: 'µg/m³',
  temp: '°C',
  humidity: '%',
  pressure: 'hPa',
  mold: '/10',
};

export function unitOf(t: ReadingType): string {
  return UNITS[t];
}

/** Decimals shown for each reading. */
export const DECIMALS: Record<ReadingType, number> = {
  radonShortTermAvg: 0, co2: 0, voc: 0, pm25: 0, pm1: 0, temp: 1, humidity: 0, pressure: 0, mold: 0,
};

export function rate(type: ReadingType, v: number): Level | null {
  switch (type) {
    case 'radonShortTermAvg': // Bq/m³; 100 is also the Danish reference level
      return v < 100 ? 'good' : v < 150 ? 'fair' : 'poor';
    case 'co2':
      return v < 800 ? 'good' : v < 1000 ? 'fair' : 'poor';
    case 'voc':
      return v < 250 ? 'good' : v < 2000 ? 'fair' : 'poor';
    case 'pm25':
    case 'pm1':
      return v < 10 ? 'good' : v < 25 ? 'fair' : 'poor';
    case 'humidity':
      return v < 25 || v >= 70 ? 'poor' : v < 30 || v >= 60 ? 'fair' : 'good';
    case 'temp':
      return v >= 18 && v <= 25 ? 'good' : 'fair';
    case 'mold': // Airthings mold risk index 0–10
      return v < 3 ? 'good' : v < 5 ? 'fair' : 'poor';
    default:
      return null;
  }
}

const LEVEL_RANK: Record<DeviceLevel, number> = { poor: 0, fair: 1, unknown: 2, good: 3 };

export function worstLevel(readings: Reading[]): DeviceLevel {
  const rated = readings.map((r) => r.level).filter((l): l is Level => l !== null);
  if (!rated.length) return 'unknown';
  return rated.reduce((w, l) => (LEVEL_RANK[l] < LEVEL_RANK[w] ? l : w), 'good' as Level);
}

// ─── Normalization ───────────────────────────────────────────────────────────

/** "2026-12-11T12:34:56" from Airthings has no zone and is UTC. */
export function toEpochMs(v: unknown): number | null {
  if (v == null || v === '') return null;
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v < 1e11 ? v * 1000 : v;
  if (typeof v === 'string') {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return toEpochMs(n);
    const iso = /[zZ]|[+-]\d\d:?\d\d$/.test(v) || !v.includes('T') ? v : v + 'Z';
    const t = Date.parse(iso);
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

function normalizeValue(type: ReadingType, value: number, unit: unknown): number {
  const u = typeof unit === 'string' ? unit.toLowerCase() : '';
  if (type === 'pressure' && (u === 'pa' || value > 5000)) return value / 100;
  if (type === 'temp' && u === 'f') return ((value - 32) * 5) / 9;
  return value;
}

function normalizeReadings(raw: unknown): Reading[] {
  if (!Array.isArray(raw)) return [];
  const out: Reading[] = [];
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    const type = o.sensorType as ReadingType;
    if (!READING_TYPES.includes(type)) continue;
    if (typeof o.value !== 'number' || !Number.isFinite(o.value)) continue;
    const value = normalizeValue(type, o.value, o.unit);
    out.push({ type, value, level: rate(type, value) });
  }
  return out.sort((a, b) => READING_TYPES.indexOf(a.type) - READING_TYPES.indexOf(b.type));
}

/** Joins the relay's { devices, sensors } into one list of devices. */
export function normalizeSnapshot(payload: unknown): Device[] {
  if (!payload || typeof payload !== 'object') throw new Error('not a snapshot');
  const p = payload as { devices?: unknown; sensors?: unknown };
  if (!Array.isArray(p.devices) || !Array.isArray(p.sensors)) throw new Error('missing devices or sensors');

  const bySerial = new Map<string, Record<string, unknown>>();
  for (const s of p.sensors) {
    if (s && typeof s === 'object' && typeof (s as { serialNumber?: unknown }).serialNumber === 'string') {
      bySerial.set((s as { serialNumber: string }).serialNumber, s as Record<string, unknown>);
    }
  }

  const out: Device[] = [];
  for (const d of p.devices) {
    if (!d || typeof d !== 'object') continue;
    const o = d as Record<string, unknown>;
    const serial = typeof o.serialNumber === 'string' ? o.serialNumber : null;
    if (!serial) continue;
    const s = bySerial.get(serial) ?? {};
    const readings = normalizeReadings(s.sensors);
    out.push({
      serial,
      name: typeof o.name === 'string' && o.name.trim() ? o.name.trim() : serial,
      model: typeof o.type === 'string' ? o.type : null,
      readings,
      recordedAt: toEpochMs(s.recorded),
      batteryPct: typeof s.batteryPercentage === 'number' ? s.batteryPercentage : null,
      level: worstLevel(readings),
    });
  }
  return out;
}

// ─── Settings ────────────────────────────────────────────────────────────────

export interface PluginSettings {
  relayUrl: string;
  pollSeconds: number;
  staleMinutes: number;
}

export function readSettings(raw: Record<string, unknown> | undefined | null): PluginSettings {
  const r = raw ?? {};
  const relay = typeof r.relayUrl === 'string' && r.relayUrl.trim() ? r.relayUrl.trim() : DEFAULT_RELAY_URL;
  const pollRaw = Number(r.pollSeconds);
  const poll = Number.isFinite(pollRaw) && pollRaw > 0 ? Math.max(MIN_POLL_SECONDS, pollRaw) : DEFAULT_POLL_SECONDS;
  const staleRaw = Number(r.staleMinutes);
  const stale = Number.isFinite(staleRaw) && staleRaw > 0 ? staleRaw : DEFAULT_STALE_MINUTES;
  return { relayUrl: relay.replace(/\/+$/, ''), pollSeconds: poll, staleMinutes: stale };
}

export function getSettings(): PluginSettings {
  let raw: Record<string, unknown> | undefined;
  try {
    raw = window.__HS_SDK__?.getPluginSettings?.(PLUGIN_ID);
  } catch {
    raw = undefined;
  }
  return readSettings(raw);
}

// ─── Selection ───────────────────────────────────────────────────────────────

/** Lines or commas → trimmed, lowercased names. */
export function parseNameList(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((x) => String(x).trim().toLowerCase()).filter(Boolean);
  if (typeof v !== 'string') return [];
  return v.split(/[\n,;]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
}

export function selectDevices(all: Device[], hiddenNames: string[] = []): Device[] {
  const hidden = new Set(hiddenNames.map((n) => n.toLowerCase()));
  return all.filter((d) => !hidden.has(d.name.toLowerCase()) && !hidden.has(d.serial.toLowerCase()));
}

function sortLocale(): string | undefined {
  try {
    return window.__HS_SDK__?.locale;
  } catch {
    return undefined;
  }
}

/** Worst air first, then by name. */
export function sortDevices(list: Device[]): Device[] {
  return [...list].sort((a, b) => LEVEL_RANK[a.level] - LEVEL_RANK[b.level] || a.name.localeCompare(b.name, sortLocale()));
}

// ─── Summary & shared state ──────────────────────────────────────────────────

export interface Summary {
  total: number;
  poor: Device[];
  fair: Device[];
  stale: Device[];
  batteryLow: Device[];
  /** Newest reading across all devices. */
  latest: number | null;
}

export const LOW_BATTERY_PCT = 15;

export function isStale(d: Device, now: number, staleMinutes: number): boolean {
  return d.recordedAt == null || now - d.recordedAt > staleMinutes * 60000;
}

export function summarize(list: Device[], now: number, staleMinutes: number): Summary {
  const times = list.map((d) => d.recordedAt).filter((t): t is number => t != null);
  return {
    total: list.length,
    poor: list.filter((d) => d.level === 'poor'),
    fair: list.filter((d) => d.level === 'fair'),
    stale: list.filter((d) => isStale(d, now, staleMinutes)),
    batteryLow: list.filter((d) => d.batteryPct != null && d.batteryPct <= LOW_BATTERY_PCT),
    latest: times.length ? Math.max(...times) : null,
  };
}

export function overallLevel(s: Summary): DeviceLevel {
  if (s.poor.length) return 'poor';
  if (s.fair.length) return 'fair';
  return s.total ? 'good' : 'unknown';
}

export const STATIC_STATE_KEYS = ['status', 'any_poor', 'poor_count', 'poor_names', 'any_stale', 'latest'] as const;
export const DEVICE_KEY_PREFIX = 'device.';

export function deviceStateKey(serial: string, reading?: ReadingType): string {
  const base = DEVICE_KEY_PREFIX + serial.toLowerCase().replace(/[^a-z0-9_:.-]/g, '_');
  return reading ? `${base}.${reading}` : base;
}

/** Every key this plugin can publish, computed from one snapshot. */
export function computeState(all: Device[], now: number, staleMinutes: number): Record<string, string> {
  const sum = summarize(all, now, staleMinutes);
  let names = sum.poor.map((d) => d.name).join(', ');
  if (names.length > 1000) names = names.slice(0, 997) + '...';
  const out: Record<string, string> = {
    status: overallLevel(sum) === 'unknown' ? 'problem' : overallLevel(sum),
    any_poor: String(sum.poor.length > 0),
    poor_count: String(sum.poor.length),
    poor_names: names,
    any_stale: String(sum.stale.length > 0),
    latest: sum.latest != null ? new Date(sum.latest).toISOString() : '',
  };
  for (const d of all) {
    out[deviceStateKey(d.serial)] = d.level;
    for (const r of d.readings) out[deviceStateKey(d.serial, r.type)] = String(Math.round(r.value * 10) / 10);
  }
  return out;
}

// ─── Fetching (shared, deduplicated) ─────────────────────────────────────────

export type FetchErrorKind = 'auth' | 'missing' | 'rateLimit' | 'upstream' | 'proxy' | 'proxyFailed' | 'network' | 'format';

export class FetchError extends Error {
  constructor(message: string, public readonly kind: FetchErrorKind, public readonly status?: number) {
    super(message);
  }
}

export interface Snapshot {
  at: number;
  devices: Device[];
}

let last: Snapshot | null = null;
let inflight: Promise<Snapshot> | null = null;
let inflightKey = '';

/** Exposed for tests. */
export function _resetCache(): void {
  last = null;
  inflight = null;
  inflightKey = '';
}

export function lastSnapshot(): Snapshot | null {
  return last;
}

async function readError(res: Response): Promise<{ msg: string; fromRelay: boolean; kind: string | null }> {
  let text = '';
  try {
    text = await res.text();
  } catch {
    /* ignore */
  }
  try {
    const j = JSON.parse(text) as Record<string, unknown>;
    const msg = j.error ?? j.message ?? j.err;
    return {
      msg: typeof msg === 'string' && msg ? msg : res.statusText || `HTTP ${res.status}`,
      fromRelay: j.source === 'relay',
      kind: typeof j.kind === 'string' ? j.kind : null,
    };
  } catch {
    return { msg: text.slice(0, 200) || res.statusText || `HTTP ${res.status}`, fromRelay: false, kind: null };
  }
}

async function doFetch(settings: PluginSettings): Promise<Snapshot> {
  const sdk = window.__HS_SDK__;
  if (!sdk?.pluginFetch) throw new FetchError('Home Screens SDK not ready yet', 'network');

  let res: Response;
  try {
    res = await sdk.pluginFetch(PLUGIN_ID, {
      url: settings.relayUrl + SNAPSHOT_PATH,
      method: 'GET',
      headers: { Accept: 'application/json' },
      secretInjections: {
        header: { 'X-Airthings-Client-Id': '{{client_id}}', 'X-Airthings-Client-Secret': '{{client_secret}}' },
      },
      // Server-side cache shared by every module and the state provider.
      cacheTtlMs: Math.max(1000, settings.pollSeconds * 1000 - 500),
    });
  } catch (e) {
    throw new FetchError(e instanceof Error ? e.message : 'request failed', 'network');
  }

  if (!res.ok) {
    const { msg, fromRelay, kind } = await readError(res);
    // The Home Screens proxy answers 500 "Plugin proxy request failed" both when
    // a secret isn't saved and when nothing listens on the relay URL.
    if (res.status === 500 && /plugin proxy request failed/i.test(msg)) throw new FetchError(msg, 'proxyFailed', res.status);
    if (fromRelay) {
      if (kind === 'missing') throw new FetchError(msg, 'missing', res.status);
      if (kind === 'auth') throw new FetchError(msg, 'auth', res.status);
      if (kind === 'rateLimit' || res.status === 429) throw new FetchError(msg, 'rateLimit', res.status);
      throw new FetchError(msg, 'upstream', res.status);
    }
    throw new FetchError(msg, 'proxy', res.status);
  }

  let json: unknown;
  try {
    json = await res.json();
  } catch {
    throw new FetchError('response was not valid JSON', 'format');
  }
  let devices: Device[];
  try {
    devices = normalizeSnapshot(json);
  } catch (e) {
    throw new FetchError(e instanceof Error ? e.message : 'unexpected response', 'format');
  }
  return { at: Date.now(), devices };
}

/**
 * Returns a snapshot no older than `maxAgeMs`, sharing one in-flight request
 * between every caller (display modules + state provider).
 */
export async function getSnapshot(settings: PluginSettings, maxAgeMs: number): Promise<Snapshot> {
  const key = settings.relayUrl;
  if (last && inflightKey === key && Date.now() - last.at < maxAgeMs) return last;
  if (inflight && inflightKey === key) return inflight;
  inflightKey = key;
  const p = doFetch(settings);
  inflight = p;
  try {
    const snap = await p;
    if (inflightKey === key) last = snap;
    return snap;
  } finally {
    if (inflight === p) inflight = null;
  }
}
