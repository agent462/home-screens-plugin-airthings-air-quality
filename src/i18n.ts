// Translation helper over the host SDK's translate().
//
// The host registers one dictionary per session under the namespace
// `plugin:airthings-air-quality` (from manifest `translations`) and returns the
// RAW KEY on any miss. The English strings below are both the source of truth
// for translations/en-US.json and the fallback for hosts without plugin i18n,
// tests, and keys missing from a partial dictionary.

export const NAMESPACE = 'plugin:airthings-air-quality';

export const EN = {
  titleDefault: 'Indoor air',
  allGood: 'The air is good',
  fairOne: 'Fair air in 1 room',
  fairMany: 'Fair air in {n} rooms',
  poorOne: 'Poor air in 1 room',
  poorMany: 'Poor air in {n} rooms',
  noDevices: 'No Airthings devices found',
  good: 'Good',
  fair: 'Fair',
  poor: 'Poor',
  unknown: 'Unknown',
  radonShortTermAvg: 'Radon',
  co2: 'CO₂',
  voc: 'VOC',
  pm25: 'PM2.5',
  pm1: 'PM1',
  temp: 'Temp.',
  humidity: 'Humidity',
  pressure: 'Pressure',
  mold: 'Mold risk',
  ago: '{d} ago',
  noReading: 'No reading yet',
  batteryLow: 'Low battery',
  loading: 'Loading readings…',
  stale: 'No update since {t}',
  staleHint: 'Open the Airthings app near the devices to sync',
  errAuth: 'Airthings rejected the client ID or secret. Check the plugin secrets.',
  errMissing: 'Client ID or secret is missing. Save both in the plugin secrets.',
  errRateLimit: 'Airthings rate limit reached. Raise the refresh interval.',
  errUpstream: 'Cannot reach Airthings through the relay: {m}',
  errProxy: 'Home Screens refused the request: {m}',
  errProxyFailed: 'Could not fetch readings. Is airthings-relay running on the Pi, and are the client ID and secret saved in the plugin?',
  errNetwork: 'Network error: {m}',
  errFormat: 'Unexpected response from Airthings: {m}',
  min: '{n} min',
  hour: '{n} h',
  hourMin: '{h} h {m} min',
  day: '{n} d',
  justNow: 'just now',
  yes: 'Yes',
  no: 'No',
  keyStatus: 'Overall air quality (good/fair/poor/problem)',
  keyAnyPoor: 'Poor air somewhere',
  keyPoorCount: 'Rooms with poor air',
  keyPoorNames: 'Names of rooms with poor air',
  keyAnyStale: 'A device has not synced recently',
  keyLatest: 'Time of newest reading',
  groupDevices: 'Devices',
  groupSummary: 'Summary',
};

export type StringKey = keyof typeof EN;

function interpolate(text: string, vars?: Record<string, string | number>): string {
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (match, name: string) => (name in vars ? String(vars[name]) : match));
}

export function tr(key: StringKey, vars?: Record<string, string | number>): string {
  const full = `${NAMESPACE}.${key}`;
  let translate: ((k: string, v?: Record<string, string | number>) => string) | undefined;
  try {
    translate = typeof window !== 'undefined' ? window.__HS_SDK__?.translate : undefined;
  } catch {
    translate = undefined;
  }
  if (translate) {
    const out = translate(full, vars);
    if (out && out !== full) return out;
  }
  return interpolate(EN[key] ?? key, vars);
}

export function activeLocale(): string | undefined {
  try {
    return window.__HS_SDK__?.locale;
  } catch {
    return undefined;
  }
}

export function formatDuration(ms: number): string {
  const mins = Math.floor(ms / 60000);
  if (mins < 1) return tr('justNow');
  if (mins < 60) return tr('min', { n: mins });
  const h = Math.floor(mins / 60);
  if (h < 24) {
    const m = mins % 60;
    return m ? tr('hourMin', { h, m }) : tr('hour', { n: h });
  }
  return tr('day', { n: Math.floor(h / 24) });
}

/** "14.05" today, "10.12. 14.05" on another day (per the active locale). */
export function formatWhen(epochMs: number, now: number = Date.now()): string {
  const d = new Date(epochMs);
  const sameDay = new Date(now).toDateString() === d.toDateString();
  const opts: Intl.DateTimeFormatOptions = sameDay
    ? { hour: '2-digit', minute: '2-digit' }
    : { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' };
  try {
    return new Intl.DateTimeFormat(activeLocale(), opts).format(d);
  } catch {
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
}

export function formatValue(v: number, decimals: number): string {
  const opts = { minimumFractionDigits: decimals, maximumFractionDigits: decimals };
  try {
    const f = window.__HS_SDK__?.formatNumber;
    if (f) return f(v, opts);
  } catch {
    /* fall through */
  }
  try {
    return new Intl.NumberFormat(activeLocale(), opts).format(v);
  } catch {
    return v.toFixed(decimals);
  }
}
