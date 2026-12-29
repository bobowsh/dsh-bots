import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer, request as httpRequest } from 'node:http';
import { mkdtempSync, readFileSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CLAIM_TRIES, PAIR_TTL_MS, createMobileGateway, createRegistry, hostOf, tailscaleAddresses } from '../lib/mobile.mjs';
import { qrMatrix, qrSvg } from '../lib/qr.mjs';

const R = '/__dsh_bots';

/** One HTTP request: `host` is what the Host header says (the address dialled is `address`). */
function call({ address = '127.0.0.1', port, path, method = 'GET', headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = httpRequest(
      { host: address, port, path, method, headers: { ...(data ? { 'content-type': 'application/json' } : {}), ...headers } },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode, json, text, headers: res.headers });
        });
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

function gateway(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'bots-mobile-'));
  const logs = [];
  const logger = { info: (t) => logs.push(t), warn: (t) => logs.push(t) };
  const g = createMobileGateway({ dir, version: '9.9.9', logger, qr: qrSvg, defaultPort: 0, tailnetAddresses: () => [], wait: async () => {}, ...extra });
  return { g, dir, logs };
}

const discovery = (dir) => JSON.parse(readFileSync(join(dir, 'mobile.json'), 'utf8'));

test('the registry finds an exact path first, then the longest prefix', () => {
  const r = createRegistry();
  const seen = [];
  r.register({ kind: 'prefix', path: `${R}/needs`, handler: () => seen.push('needs*') });
  r.register({ kind: 'exact', path: `${R}/needs/create`, handler: () => seen.push('create') });
  const off = r.register({ kind: 'prefix', path: `${R}/needs/x`, handler: () => seen.push('x*') });
  r.find(`${R}/needs/create`)();
  r.find(`${R}/needs/OPC-1`)();
  r.find(`${R}/needs/x/y`)();
  r.find(`${R}/needs`)();
  assert.equal(r.find(`${R}/needsy`), undefined);
  off();
  r.find(`${R}/needs/x/y`)();
  assert.deepEqual(seen, ['create', 'needs*', 'x*', 'needs*', 'needs*']);
});

test('Tailscale addresses: its ranges on its interface only, never a carrier CGNAT address', () => {
  const ifaces = {
    en0: [{ family: 'IPv4', address: '100.70.1.2', internal: false }],
    utun4: [
      { family: 'IPv4', address: '100.101.102.103', internal: false },
      { family: 'IPv6', address: 'fd7a:115c:a1e0::1234', internal: false },
      { family: 'IPv6', address: 'fe80::1', internal: false },
    ],
    utun5: [{ family: 'IPv4', address: '10.8.0.2', internal: false }],
    tailscale0: [{ family: 4, address: '100.64.0.9', internal: false }],
    'Tailscale': [{ family: 'IPv4', address: '100.127.255.1', internal: false }],
    lo0: [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
    utun6: [{ family: 'IPv4', address: '100.128.0.1', internal: false }],
  };
  assert.deepEqual(tailscaleAddresses(ifaces), ['100.101.102.103', 'fd7a:115c:a1e0::1234', '100.64.0.9', '100.127.255.1']);
});

test('the Host header is read without its port', () => {
  assert.equal(hostOf('127.0.0.1:7878'), '127.0.0.1');
  assert.equal(hostOf('LocalHost'), 'localhost');
  assert.equal(hostOf('[::1]:9'), '[::1]');
  assert.equal(hostOf('[FD7A:115C:A1E0::1]:7878'), '[fd7a:115c:a1e0::1]');
  assert.equal(hostOf(undefined), '');
});

test('the local port: mobile.json for the SSH side, the token on every request, no browser', async () => {
  const { g, dir } = gateway();
  g.registry.register({ kind: 'exact', path: `${R}/state`, handler: (req, res) => res.end(JSON.stringify({ ok: true, bots: [] })) });
  await g.start();
  try {
    const found = discovery(dir);
    assert.equal(found.v, 1);
    assert.equal(found.apiVersion, 1);
    assert.equal(found.botsVersion, '9.9.9');
    assert.equal(found.pid, process.pid);
    assert.match(found.token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(found.port, g.localPort);
    // Windows keeps mode at 0o666 and chmod never fails there, so the mode bits are a POSIX-only check.
    if (process.platform !== 'win32') assert.equal(statSync(join(dir, 'mobile.json')).mode & 0o777, 0o600);
    const port = found.port;
    const auth = { authorization: `Bearer ${found.token}` };

    assert.equal((await call({ port, path: `${R}/mobile/hello` })).status, 401);
    assert.equal((await call({ port, path: `${R}/mobile/hello`, headers: { authorization: 'Bearer nope' } })).status, 401);
    const hello = await call({ port, path: `${R}/mobile/hello`, headers: auth });
    assert.equal(hello.status, 200);
    assert.deepEqual({ ...hello.json, host: undefined }, { ok: true, apiVersion: 1, botsVersion: '9.9.9', host: undefined, via: 'local' });
    assert.equal(typeof hello.json.host.name, 'string');
    assert.equal(hello.headers['access-control-allow-origin'], undefined);

    // Any loopback name and port will do (a phone's forward arrives as its own 127.0.0.1:<port>).
    assert.equal((await call({ port, path: `${R}/state`, headers: { ...auth, host: 'localhost:54321' } })).json.ok, true);
    // A browser, or a name that resolves here (DNS rebinding), is refused even with the token.
    assert.equal((await call({ port, path: `${R}/state`, headers: { ...auth, origin: 'http://127.0.0.1:1' } })).status, 403);
    assert.equal((await call({ port, path: `${R}/state`, headers: { ...auth, 'sec-fetch-site': 'same-origin' } })).status, 403);
    assert.equal((await call({ port, path: `${R}/state`, headers: { ...auth, host: 'evil.example:7878' } })).status, 403);
    assert.equal((await call({ port, path: `${R}/nothing`, headers: auth })).status, 404);
    assert.equal((await call({ port, path: '/api/x', headers: auth })).status, 404);
    // Pairing codes are for the Tailscale port only.
    assert.equal((await call({ port, path: `${R}/mobile/claim`, method: 'POST', body: { code: 'x' } })).status, 401);
  } finally {
    await g.stop();
  }
  assert.equal(existsSync(join(dir, 'mobile.json')), false);
});

test('a taken port: a free one meanwhile, and ours back once it is free', async () => {
  const blocker = createServer();
  await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
  const busy = blocker.address().port;
  const { g, dir } = gateway();
  await g.configure({ port: busy });
  await g.start();
  try {
    assert.notEqual(g.localPort, busy);
    assert.equal(discovery(dir).port, g.localPort);
    assert.equal(g.view().local.fallback, 'in use');
    await new Promise((r) => blocker.close(r));
    // What happens once a minute.
    await g.rescan();
    assert.equal(g.localPort, busy);
    assert.equal(discovery(dir).port, busy);
    assert.equal(g.view().local.fallback, undefined);
  } finally {
    await g.stop();
    if (blocker.listening) blocker.close();
  }
});

test('switched off, mobile.json says so (not that Harness is closed); on again, a new token', async () => {
  const { g, dir } = gateway();
  await g.start();
  try {
    const first = discovery(dir).token;
    await g.configure({ local: false });
    assert.deepEqual(discovery(dir), { v: 1, off: true, apiVersion: 1, botsVersion: '9.9.9', pid: process.pid });
    // Windows keeps mode at 0o666 and chmod never fails there, so the mode bits are a POSIX-only check.
    if (process.platform !== 'win32') assert.equal(statSync(join(dir, 'mobile.json')).mode & 0o777, 0o600);
    assert.equal(g.view().local.running, false);
    await g.configure({ local: true });
    assert.notEqual(discovery(dir).token, first);
    assert.equal(JSON.parse(readFileSync(join(dir, 'devices.json'), 'utf8')).local, true);
    assert.deepEqual(await g.configure({ port: 80 }), { ok: false, reason: 'the port must be a number from 1024 to 65535' });
  } finally {
    await g.stop();
  }
});

test('mobile.json of another Harness on the same folder is left alone when this one stops', async () => {
  const { g, dir } = gateway();
  await g.start();
  const { writeFileSync } = await import('node:fs');
  writeFileSync(join(dir, 'mobile.json'), JSON.stringify({ v: 1, port: 1, token: 'theirs', pid: process.pid + 1 }));
  await g.stop();
  assert.equal(discovery(dir).token, 'theirs');
});

test('Tailscale: pairing, claiming, revoking', async () => {
  const probe = createServer();
  await new Promise((r) => probe.listen(0, '::1', r));
  const port = probe.address().port;
  await new Promise((r) => probe.close(r));

  let clock = 1_000_000;
  const { g, dir } = gateway({ tailnetAddresses: () => ['::1'], now: () => clock, hostname: () => 'mini' });
  await g.configure({ local: false, tailscale: true, port });
  await g.start();
  const at = { address: '::1', port };
  try {
    assert.deepEqual(g.view().tailscale.addresses, ['::1']);
    const p = g.pair();
    assert.equal(p.ok, true);
    const link = new URL(p.link);
    assert.equal(link.protocol, 'dshbots:');
    assert.equal(link.searchParams.get('h'), '::1');
    assert.equal(link.searchParams.get('p'), String(port));
    assert.equal(link.searchParams.get('n'), 'mini');
    const code = link.searchParams.get('c');
    assert.match(code, /^[A-Za-z0-9_-]{22}$/);
    assert.match(p.svg, /^<svg /);
    assert.equal(g.view().pairing.expiresAt, clock + PAIR_TTL_MS);

    const claim = (body, headers = {}) => call({ ...at, path: `${R}/mobile/claim`, method: 'POST', body, headers });
    assert.deepEqual((await claim({ code: 'wrong' })).json, { ok: false, reason: 'invalid' });
    // A browser may not claim either.
    assert.equal((await claim({ code }, { origin: 'http://evil.example' })).status, 403);
    const ok = (await claim({ code, name: '  Kada 的 iPhone  ' })).json;
    assert.equal(ok.ok, true);
    assert.match(ok.token, /^[A-Za-z0-9_-]{43}$/);
    assert.deepEqual((await claim({ code })).json, { ok: false, reason: 'invalid' }, 'a code is good once');

    const saved = JSON.parse(readFileSync(join(dir, 'devices.json'), 'utf8'));
    // Windows keeps mode at 0o666 and chmod never fails there, so the mode bits are a POSIX-only check.
    if (process.platform !== 'win32') assert.equal(statSync(join(dir, 'devices.json')).mode & 0o777, 0o600);
    assert.equal(saved.devices.length, 1);
    assert.equal(saved.devices[0].name, 'Kada 的 iPhone');
    assert.equal(JSON.stringify(saved).includes(ok.token), false, 'only a hash of the token is kept');
    assert.deepEqual(g.view().devices.map((d) => d.name), ['Kada 的 iPhone']);

    const auth = { authorization: `Bearer ${ok.token}` };
    const hello = await call({ ...at, path: `${R}/mobile/hello`, headers: auth });
    assert.equal(hello.json.via, 'tailscale');
    // Only the address it listens on may be named.
    assert.equal((await call({ ...at, path: `${R}/mobile/hello`, headers: { ...auth, host: 'localhost' } })).status, 403);

    // Codes run out.
    const late = new URL(g.pair().link).searchParams.get('c');
    clock += PAIR_TTL_MS + 1;
    assert.deepEqual((await claim({ code: late })).json, { ok: false, reason: 'expired' });

    await g.revoke({ id: ok.deviceId });
    assert.equal((await call({ ...at, path: `${R}/mobile/hello`, headers: auth })).status, 401);
    assert.deepEqual(g.revoke({ id: ok.deviceId }), { ok: false, reason: 'no such phone' });

    // Guessing is cut off for the rest of the minute.
    clock += 60_000;
    for (let i = 0; i < CLAIM_TRIES; i++) assert.equal((await claim({ code: `guess${i}` })).json.reason, 'invalid');
    const fresh = new URL(g.pair().link).searchParams.get('c');
    assert.equal((await claim({ code: fresh })).json.reason, 'too many tries');
    clock += 60_000;
    assert.equal((await claim({ code: fresh })).json.ok, true);
  } finally {
    await g.stop();
  }
});

test('the pairing QR code is a valid size and has its finder patterns', () => {
  const m = qrMatrix('dshbots://pair?h=100.101.102.103&p=7878&c=abcdefghijklmnopqrstuv&n=mini');
  assert.equal(m.length, 37); // version 5
  const finder = (x0, y0) => [0, 1, 2, 3, 4, 5, 6].map((y) => [0, 1, 2, 3, 4, 5, 6].map((x) => (m[y0 + y][x0 + x] ? 1 : 0)).join('')).join('/');
  const want = '1111111/1000001/1011101/1011101/1011101/1000001/1111111';
  assert.equal(finder(0, 0), want);
  assert.equal(finder(30, 0), want);
  assert.equal(finder(0, 30), want);
  assert.throws(() => qrMatrix('x'.repeat(3000)), /too long/);
});
