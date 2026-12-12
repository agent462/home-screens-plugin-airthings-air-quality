import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import { createRelay, readConfig } from './airthings-relay.mjs';

// A fake Airthings cloud: token endpoint + consumer API.
let fake, base;
let calls = [];
let tokenCounter = 0;
let revokeNext = false;
const GOOD = Buffer.from('id-1:secret-1').toString('base64');
const DEVICES = [{ serialNumber: '2930000001', name: 'Kælder', type: 'WAVE_PLUS', home: 'Hjem', sensors: ['radonShortTermAvg'] }];
const SENSORS = [{ serialNumber: '2930000001', recorded: '2026-12-11T12:40:00', sensors: [{ sensorType: 'radonShortTermAvg', value: 42, unit: 'bq' }] }];

beforeAll(async () => {
  fake = http.createServer((req, res) => {
    calls.push(req.url);
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.url === '/token') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        if (req.method !== 'POST' || req.headers.authorization !== `Basic ${GOOD}` || JSON.parse(body).grant_type !== 'client_credentials') {
          return send(401, { error: 'invalid_client' });
        }
        send(200, { access_token: `tok-${++tokenCounter}`, token_type: 'Bearer', expires_in: 10800 });
      });
      return;
    }
    if (!req.headers.authorization?.startsWith('Bearer tok-') || revokeNext) {
      revokeNext = false;
      return send(401, { error: 'expired' });
    }
    if (req.url === '/v1/accounts') return send(200, { accounts: [{ id: 'acc-1', name: 'Hjem' }] });
    if (req.url === '/v1/accounts/acc-1/devices') return send(200, { devices: DEVICES });
    if (req.url.startsWith('/v1/accounts/acc-1/sensors?unit=metric&pageNumber=1')) return send(200, { results: SENSORS, hasNext: false });
    send(404, { error: 'nope' });
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${fake.address().port}`;
});

afterAll(() => fake?.close());
beforeEach(() => {
  calls = [];
});

function startRelay(env = {}) {
  const cfg = readConfig({ AIRTHINGS_AUTH_URL: `${base}/token`, AIRTHINGS_API_URL: `${base}/v1`, ...env });
  const srv = createRelay(cfg);
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, port: srv.address().port })));
}

async function get(port, path, id, secret, method = 'GET') {
  const headers = {};
  if (id) headers['X-Airthings-Client-Id'] = id;
  if (secret) headers['X-Airthings-Client-Secret'] = secret;
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers });
  return { status: res.status, body: await res.json() };
}

describe('airthings-relay', () => {
  it('logs in, returns devices and readings, and caches', async () => {
    const { srv, port } = await startRelay();
    const r = await get(port, '/v1/snapshot', 'id-1', 'secret-1');
    expect(r.status).toBe(200);
    expect(r.body.devices).toEqual(DEVICES);
    expect(r.body.sensors).toEqual(SENSORS);
    expect(calls).toEqual(['/token', '/v1/accounts', '/v1/accounts/acc-1/devices', '/v1/accounts/acc-1/sensors?unit=metric&pageNumber=1']);

    calls = [];
    await get(port, '/v1/snapshot', 'id-1', 'secret-1');
    expect(calls).toEqual([]); // token, devices and readings all cached
    srv.close();
  });

  it('logs in again once when the token is revoked', async () => {
    const { srv, port } = await startRelay();
    revokeNext = true; // the first API call after login answers 401
    const r = await get(port, '/v1/snapshot', 'id-1', 'secret-1');
    expect(r.status).toBe(200);
    expect(calls.filter((c) => c === '/token').length).toBe(2);
    srv.close();
  });

  it('reports a wrong secret as kind=auth', async () => {
    const { srv, port } = await startRelay();
    const r = await get(port, '/v1/snapshot', 'id-1', 'wrong');
    expect(r.status).toBe(401);
    expect(r.body).toMatchObject({ kind: 'auth', source: 'relay' });
    srv.close();
  });

  it('reports missing secrets as kind=missing, without calling Airthings', async () => {
    const { srv, port } = await startRelay();
    const r = await get(port, '/v1/snapshot', 'id-1', '');
    expect(r.status).toBe(401);
    expect(r.body).toMatchObject({ kind: 'missing', source: 'relay' });
    expect(calls).toEqual([]);
    srv.close();
  });

  it('only allows GET /v1/snapshot', async () => {
    const { srv, port } = await startRelay();
    expect((await get(port, '/v1/accounts', 'id-1', 'secret-1')).status).toBe(404);
    expect((await get(port, '/v1/snapshot', 'id-1', 'secret-1', 'DELETE')).status).toBe(405);
    expect((await get(port, '/health')).body.ok).toBe(true);
    srv.close();
  });

  it('reports an unreachable Airthings as 502', async () => {
    const { srv, port } = await startRelay({ AIRTHINGS_AUTH_URL: 'http://127.0.0.1:1/token' });
    const r = await get(port, '/v1/snapshot', 'id-1', 'secret-1');
    expect(r.status).toBe(502);
    expect(r.body).toMatchObject({ kind: 'upstream', source: 'relay' });
    srv.close();
  });
});
