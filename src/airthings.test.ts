import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  normalizeSnapshot,
  rate,
  worstLevel,
  selectDevices,
  sortDevices,
  summarize,
  overallLevel,
  computeState,
  readSettings,
  getSnapshot,
  toEpochMs,
  deviceStateKey,
  _resetCache,
  FetchError,
  SNAPSHOT_PATH,
} from './airthings';

// Shapes follow the Airthings Consumer API (GET /devices and /sensors?unit=metric),
// as the relay passes them through.
const NOW = Date.parse('2026-12-11T13:00:00Z');
const devices = [
  { serialNumber: '2930000001', name: 'Kælder', type: 'WAVE_PLUS', home: 'Hjem', sensors: ['radonShortTermAvg', 'temp', 'humidity', 'pressure', 'co2', 'voc'] },
  { serialNumber: '2920000002', name: 'Stue', type: 'WAVE_MINI', home: 'Hjem', sensors: ['temp', 'humidity', 'voc', 'mold'] },
  { serialNumber: '2920000003', name: 'Soveværelse', type: 'WAVE_MINI', home: 'Hjem', sensors: ['temp', 'humidity', 'voc', 'mold'] },
  { serialNumber: '2920000004', name: 'Badeværelse', type: 'WAVE_MINI', home: 'Hjem', sensors: ['temp', 'humidity', 'voc', 'mold'] },
];
const sensors = [
  {
    serialNumber: '2930000001',
    recorded: '2026-12-11T12:40:00',
    batteryPercentage: 80,
    sensors: [
      { sensorType: 'radonShortTermAvg', value: 162, unit: 'bq' },
      { sensorType: 'temp', value: 17.2, unit: 'c' },
      { sensorType: 'humidity', value: 55, unit: 'pct' },
      { sensorType: 'pressure', value: 1012.4, unit: 'hpa' },
      { sensorType: 'co2', value: 640, unit: 'ppm' },
      { sensorType: 'voc', value: 90, unit: 'ppb' },
    ],
  },
  {
    serialNumber: '2920000002',
    recorded: '2026-12-11T12:50:00Z',
    batteryPercentage: 100,
    sensors: [
      { sensorType: 'temp', value: 21.4, unit: 'c' },
      { sensorType: 'humidity', value: 42, unit: 'pct' },
      { sensorType: 'voc', value: 120, unit: 'ppb' },
      { sensorType: 'mold', value: 0, unit: 'riskIndex' },
    ],
  },
  {
    serialNumber: '2920000003',
    recorded: '2026-12-10T06:00:00',
    batteryPercentage: 9,
    sensors: [
      { sensorType: 'temp', value: 19.0, unit: 'c' },
      { sensorType: 'humidity', value: 63, unit: 'pct' },
      { sensorType: 'voc', value: 300, unit: 'ppb' },
    ],
  },
  // Badeværelse has never synced: no readings.
];
const payload = { fetchedAt: '2026-12-11T12:59:00Z', devices, sensors };

describe('rating', () => {
  it('uses Airthings thresholds', () => {
    expect(rate('radonShortTermAvg', 99)).toBe('good');
    expect(rate('radonShortTermAvg', 100)).toBe('fair');
    expect(rate('radonShortTermAvg', 150)).toBe('poor');
    expect(rate('co2', 799)).toBe('good');
    expect(rate('co2', 1000)).toBe('poor');
    expect(rate('voc', 250)).toBe('fair');
    expect(rate('humidity', 29)).toBe('fair');
    expect(rate('humidity', 70)).toBe('poor');
    expect(rate('temp', 17.9)).toBe('fair');
    expect(rate('pressure', 1000)).toBeNull();
    expect(worstLevel([])).toBe('unknown');
  });
});

describe('normalizeSnapshot', () => {
  const list = normalizeSnapshot(payload);

  it('joins devices with their readings', () => {
    expect(list.map((d) => d.name)).toEqual(['Kælder', 'Stue', 'Soveværelse', 'Badeværelse']);
    const cellar = list[0];
    expect(cellar.model).toBe('WAVE_PLUS');
    expect(cellar.level).toBe('poor'); // radon 162
    expect(cellar.readings[0]).toEqual({ type: 'radonShortTermAvg', value: 162, level: 'poor' });
    expect(cellar.recordedAt).toBe(Date.parse('2026-12-11T12:40:00Z')); // no zone = UTC
    expect(list[1].level).toBe('good');
    expect(list[2].level).toBe('fair');
    expect(list[3]).toMatchObject({ level: 'unknown', readings: [], recordedAt: null });
  });

  it('converts pascal and fahrenheit', () => {
    const [d] = normalizeSnapshot({
      devices: [devices[0]],
      sensors: [{ serialNumber: '2930000001', sensors: [{ sensorType: 'pressure', value: 101240, unit: 'pa' }, { sensorType: 'temp', value: 68, unit: 'f' }] }],
    });
    expect(d.readings.find((r) => r.type === 'pressure')!.value).toBeCloseTo(1012.4);
    expect(d.readings.find((r) => r.type === 'temp')!.value).toBeCloseTo(20);
  });

  it('rejects garbage', () => {
    expect(() => normalizeSnapshot([])).toThrow();
    expect(() => normalizeSnapshot({ devices: [] })).toThrow();
  });

  it('parses timestamps', () => {
    expect(toEpochMs('2026-12-11T12:00:00')).toBe(Date.parse('2026-12-11T12:00:00Z'));
    expect(toEpochMs('2026-12-11T12:00:00+01:00')).toBe(Date.parse('2026-12-11T11:00:00Z'));
    expect(toEpochMs(1765454400)).toBe(1765454400000);
    expect(toEpochMs(null)).toBeNull();
  });
});

describe('selection and summary', () => {
  const list = normalizeSnapshot(payload);

  it('hides by name or serial and sorts worst first', () => {
    expect(selectDevices(list, ['stue', '2920000004']).map((d) => d.name)).toEqual(['Kælder', 'Soveværelse']);
    expect(sortDevices(list).map((d) => d.name)).toEqual(['Kælder', 'Soveværelse', 'Badeværelse', 'Stue']);
  });

  it('summarizes levels, staleness and batteries', () => {
    const s = summarize(list, NOW, 180);
    expect(s.poor.map((d) => d.name)).toEqual(['Kælder']);
    expect(s.fair.map((d) => d.name)).toEqual(['Soveværelse']);
    expect(s.stale.map((d) => d.name)).toEqual(['Soveværelse', 'Badeværelse']);
    expect(s.batteryLow.map((d) => d.name)).toEqual(['Soveværelse']);
    expect(s.latest).toBe(Date.parse('2026-12-11T12:50:00Z'));
    expect(overallLevel(s)).toBe('poor');
  });

  it('computes shared state', () => {
    const st = computeState(list, NOW, 180);
    expect(st).toMatchObject({ status: 'poor', any_poor: 'true', poor_count: '1', poor_names: 'Kælder', any_stale: 'true', latest: '2026-12-11T12:50:00.000Z' });
    expect(st[deviceStateKey('2930000001')]).toBe('poor');
    expect(st['device.2930000001.radonShortTermAvg']).toBe('162');
    expect(st['device.2920000002.temp']).toBe('21.4');
    expect(computeState([], NOW, 180).status).toBe('problem');
  });

  it('reads settings with sane limits', () => {
    expect(readSettings({})).toEqual({ relayUrl: 'http://127.0.0.1:8788', pollSeconds: 300, staleMinutes: 180 });
    expect(readSettings({ relayUrl: 'http://127.0.0.1:9000/', pollSeconds: 5, staleMinutes: 30 })).toEqual({
      relayUrl: 'http://127.0.0.1:9000',
      pollSeconds: 60,
      staleMinutes: 30,
    });
  });
});

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function sdk(impl: (opts: any) => Promise<Response>) {
  (globalThis as any).window = {
    __HS_SDK__: { pluginFetch: vi.fn((_id: string, opts: any) => impl(opts)), locale: 'da-DK' },
  };
  return (globalThis as any).window.__HS_SDK__.pluginFetch as ReturnType<typeof vi.fn>;
}

describe('getSnapshot', () => {
  beforeEach(() => _resetCache());
  const settings = { relayUrl: 'http://127.0.0.1:8788', pollSeconds: 300, staleMinutes: 180 };

  it('calls the relay with both secrets injected server-side', async () => {
    const f = sdk(async () => json(payload));
    const snap = await getSnapshot(settings, 1000);
    expect(snap.devices).toHaveLength(4);
    const opts = f.mock.calls[0][1];
    expect(opts.url).toBe('http://127.0.0.1:8788' + SNAPSHOT_PATH);
    expect(opts.secretInjections.header).toEqual({
      'X-Airthings-Client-Id': '{{client_id}}',
      'X-Airthings-Client-Secret': '{{client_secret}}',
    });
    expect(opts.cacheTtlMs).toBe(299500);
  });

  it('shares one request between concurrent callers and reuses a fresh snapshot', async () => {
    const f = sdk(async () => json(payload));
    await Promise.all([getSnapshot(settings, 1000), getSnapshot(settings, 1000)]);
    await getSnapshot(settings, 60000);
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('classifies errors', async () => {
    const cases: [Response, string][] = [
      [json({ error: 'rejected', kind: 'auth', source: 'relay' }, 401), 'auth'],
      [json({ error: 'missing', kind: 'missing', source: 'relay' }, 401), 'missing'],
      [json({ error: 'slow down', kind: 'rateLimit', source: 'relay' }, 429), 'rateLimit'],
      [json({ error: 'Cannot reach Airthings', kind: 'upstream', source: 'relay' }, 502), 'upstream'],
      [json({ error: 'Plugin proxy request failed' }, 500), 'proxyFailed'],
      [json({ error: 'Upstream domain not in plugin allowedDomains' }, 403), 'proxy'],
      [new Response('<html>', { status: 200 }), 'format'],
    ];
    for (const [res, kind] of cases) {
      _resetCache();
      sdk(async () => res);
      const err = await getSnapshot(settings, 0).catch((e) => e);
      expect(err).toBeInstanceOf(FetchError);
      expect((err as FetchError).kind, `${res.status}`).toBe(kind);
    }
  });
});
