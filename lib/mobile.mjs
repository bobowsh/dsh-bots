/**
 * The phone port (Bots 0.24): where the DSH Bots app reaches the panel's routes.
 *
 * Harness's own web server signs in a browser (a launch token traded for a cookie bound to a host and a port
 * that change on every start), so the app comes here instead, with a token of its own:
 *
 * - On `127.0.0.1:<port>` (7878 unless set otherwise; a free one when that is taken), for a phone that reaches
 *   the computer over SSH and forwards to it. The port and a token made at every start are written to
 *   `mobile.json` (only the account can read it), which the app reads over that SSH connection. An SSH key the
 *   app made may do nothing else: its line in `authorized_keys` forwards only to this port and prints only
 *   that file, which is why the port stays the same from start to start.
 * - On the computer's Tailscale address, same port number, when switched on in the panel: a phone in the tailnet
 *   comes straight here with a token of its own, which it got by scanning a pairing code in the panel. Tokens
 *   are kept as SHA-256 hashes in `devices.json`; a phone removed in the panel is refused from then on.
 *
 * Each request needs the token (`Authorization: Bearer …`). A request a browser made (`Origin` or
 * `Sec-Fetch-Site`) and one for a host name that is not the address listened on (DNS rebinding) are refused
 * before that. No CORS header is ever sent. Routes are the panel's, registered here as they are on Harness's
 * web server (`createRegistry`).
 *
 * `hooks/<id>…` on `127.0.0.1` is for scripts (Bots 0.34, lib/hooks.mjs): a hook's own token opens it, never the
 * app's, and that token opens nothing else. It is no registered route, so a phone's listeners do not have it.
 */

import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { hostname as osHostname, networkInterfaces } from 'node:os';
import { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** What the app checks in `mobile/hello`: raised whenever a route the app uses changes. */
export const API_VERSION = 1;
export const DEFAULT_PORT = 7878;
export const PAIR_TTL_MS = 5 * 60_000;
/** Wrong pairing codes in a minute before `mobile/claim` stops answering for the rest of it. */
export const CLAIM_TRIES = 10;
export const MAX_DEVICES = 20;
const NAME_MAX = 60;
/** How often the Tailscale address is looked for again (Tailscale may come up after Harness), and a taken port tried again. */
const RESCAN_MS = 60_000;
/** A Bots that is being reloaded may hold the port a moment longer: tries before taking a free one instead. */
const BUSY_TRIES = 5;
const BUSY_WAIT_MS = 400;
/** A device's last use is written at most this often. */
const SEEN_EVERY_MS = 10 * 60_000;
const ROUTE_PREFIX = '/__dsh_bots';

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (text) => createHash('sha256').update(String(text)).digest('hex');
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * Routes registered the way Harness's web server takes them (`{ kind: 'exact' | 'prefix', path, handler }`),
 * found the same way: an exact path first, then the longest prefix (the path itself or below it).
 */
export function createRegistry() {
  const exact = new Map();
  const prefixes = [];
  return {
    register({ kind, path, handler }) {
      if (kind === 'exact') {
        exact.set(path, handler);
        return () => exact.get(path) === handler && exact.delete(path);
      }
      const entry = { path, handler };
      prefixes.push(entry);
      prefixes.sort((a, b) => b.path.length - a.path.length);
      return () => {
        const i = prefixes.indexOf(entry);
        if (i >= 0) prefixes.splice(i, 1);
      };
    },
    find(pathname) {
      const hit = exact.get(pathname);
      if (hit) return hit;
      return prefixes.find((p) => pathname === p.path || pathname.startsWith(`${p.path}/`))?.handler;
    },
  };
}

/**
 * The machine's Tailscale addresses: in Tailscale's ranges (100.64.0.0/10, fd7a:115c:a1e0::/48) and on
 * Tailscale's interface (`utun*` on macOS, `tailscale*` elsewhere, "Tailscale" on Windows). A carrier's
 * CGNAT hands out 100.64.0.0/10 too, on the Wi-Fi or cellular interface: the port is never opened there.
 */
export function tailscaleAddresses(ifaces = networkInterfaces()) {
  const out = [];
  for (const [name, list] of Object.entries(ifaces ?? {})) {
    if (!/^(utun\d*|tailscale\d*)$/i.test(name) && !/tailscale/i.test(name)) continue;
    for (const a of list ?? []) {
      if (a.internal) continue;
      const v4 = a.family === 'IPv4' || a.family === 4;
      if (v4) {
        const [x, y] = String(a.address).split('.').map(Number);
        if (x === 100 && y >= 64 && y <= 127) out.push(a.address);
      } else if (/^fd7a:115c:a1e0:/i.test(a.address)) out.push(a.address);
    }
  }
  return [...new Set(out)];
}

/** The host part of a `Host` header, lowercased: `[v6]` keeps its brackets; a port is dropped. */
export function hostOf(header) {
  const h = String(header ?? '').trim().toLowerCase();
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end > 0 ? h.slice(0, end + 1) : '';
  }
  const colon = h.indexOf(':');
  return colon >= 0 ? h.slice(0, colon) : h;
}

/**
 * The computer's name as its owner knows it: on macOS the one in System Settings (`scutil --get ComputerName`),
 * since `os.hostname()` there is often what the network called it ("bogon"); elsewhere the host name.
 */
export function computerName() {
  if (process.platform === 'darwin') {
    try {
      const name = execFileSync('scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (name) return name;
    } catch {}
  }
  return osHostname();
}

const literal = (address) => (address.includes(':') ? `[${address.toLowerCase()}]` : address);

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

/** Written whole (a temporary file renamed over it), readable by the account only. */
function writePrivate(path, value) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

function sendJson(res, status, body) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(body));
}

/** A request's body as text; null when it is over `limit` bytes or did not arrive whole. */
function readText(req, limit) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size <= limit) chunks.push(c);
    });
    req.on('end', () => resolve(size > limit ? null : Buffer.concat(chunks).toString('utf8')));
    req.on('error', () => resolve(null));
  });
}

async function readBody(req, limit = 4096) {
  const text = await readText(req, limit);
  if (text === null) return null;
  try {
    const body = JSON.parse(text || '{}');
    return body && typeof body === 'object' ? body : null;
  } catch {
    return null;
  }
}

/**
 * The phone port. `dir` is Bots' folder (`mobile.json` and `devices.json` live there); `qr(text)` draws a
 * pairing code as SVG. Nothing listens until `start()`; `stop()` closes everything and takes `mobile.json` away
 * (only if it is still this process's: another Harness on the same folder may have written its own since).
 * Tests pass `defaultPort: 0` (any free port) and their own `tailnetAddresses`.
 */
export function createMobileGateway({
  dir,
  version = '',
  logger,
  qr = null,
  hooks = null,
  now = Date.now,
  defaultPort = DEFAULT_PORT,
  tailnetAddresses = () => tailscaleAddresses(networkInterfaces()),
  hostname = computerName,
  createHttpServer = createServer,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const registry = createRegistry();
  const configPath = join(dir, 'devices.json');
  const discoveryPath = join(dir, 'mobile.json');
  const log = (level, text) => (logger?.[level] ?? logger?.info)?.call(logger, `bots: ${text}`);
  let name = '';
  const nameOf = () => (name ||= hostname() || 'Computer');

  const loaded = readJson(configPath);
  const config = {
    local: loaded?.local !== false,
    tailscale: loaded?.tailscale === true,
    port: Number.isInteger(loaded?.port) && loaded.port >= 1024 && loaded.port <= 65535 ? loaded.port : defaultPort,
    devices: Array.isArray(loaded?.devices)
      ? loaded.devices.filter((d) => d && typeof d.id === 'string' && /^[0-9a-f]{64}$/.test(d.hash ?? '')).slice(0, MAX_DEVICES)
      : [],
  };
  const save = () =>
    writePrivate(configPath, { version: 1, local: config.local, tailscale: config.tailscale, port: config.port, devices: config.devices });

  let localToken = '';
  let local = null; // { server, port, error? }
  let tailnet = []; // [{ address, server, error? }]
  let tailnetError = '';
  let pairing = null; // { code, expiresAt }
  let claims = { minute: 0, count: 0 };
  let rescan = null;
  let running = false;

  const deviceByHash = (hash) => config.devices.find((d) => d.hash === hash);
  const sameSecret = (a, b) => {
    const x = Buffer.from(sha256(a), 'hex');
    const y = Buffer.from(sha256(b), 'hex');
    return a !== '' && b !== '' && timingSafeEqual(x, y);
  };
  const bearer = (req) => /^Bearer\s+(\S+)$/i.exec(String(req.headers?.authorization ?? ''))?.[1] ?? '';

  function hello(via) {
    return { ok: true, apiVersion: API_VERSION, botsVersion: version, host: { name: nameOf(), os: process.platform }, via };
  }

  /** `mobile/claim { code, name }`: a phone in the tailnet trades the pairing code for a token of its own. */
  function claim(body) {
    const minute = Math.floor(now() / 60_000);
    if (claims.minute !== minute) claims = { minute, count: 0 };
    if (claims.count >= CLAIM_TRIES) return { ok: false, reason: 'too many tries' };
    const code = typeof body?.code === 'string' ? body.code : '';
    if (!pairing || !sameSecret(code, pairing.code)) {
      claims.count += 1;
      return { ok: false, reason: 'invalid' };
    }
    if (now() > pairing.expiresAt) {
      pairing = null;
      return { ok: false, reason: 'expired' };
    }
    pairing = null;
    const token = b64u(randomBytes(32));
    const name = (typeof body?.name === 'string' ? body.name.replace(/\s+/g, ' ').trim() : '').slice(0, NAME_MAX) || 'Phone';
    const device = { id: `dev-${b64u(randomBytes(6))}`, name, hash: sha256(token), createdAt: now(), lastSeenAt: now() };
    config.devices = [...config.devices, device].slice(-MAX_DEVICES);
    save();
    log('info', `phone "${name}" paired over Tailscale`);
    return { ok: true, token, deviceId: device.id };
  }

  /** Answers one request on a listener: `via` is 'local' or 'tailscale'; `hosts` the host names it may be called by. */
  function handle(via, hosts) {
    return async (req, res) => {
      try {
        if (req.headers?.origin !== undefined || req.headers?.['sec-fetch-site'] !== undefined) {
          return sendJson(res, 403, { ok: false, reason: 'forbidden' });
        }
        if (!hosts.has(hostOf(req.headers?.host))) return sendJson(res, 403, { ok: false, reason: 'forbidden' });
        const url = new URL(req.url ?? '/', 'http://localhost');
        const path = url.pathname;
        if (via === 'tailscale' && path === `${ROUTE_PREFIX}/mobile/claim`) {
          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, reason: 'method not allowed' });
          const body = await readBody(req);
          return sendJson(res, 200, body ? claim(body) : { ok: false, reason: 'bad-request' });
        }
        const token = bearer(req);
        if (via === 'local' && hooks && path.startsWith(`${ROUTE_PREFIX}/hooks/`)) {
          const answer = await hooks({ method: req.method, path: path.slice(`${ROUTE_PREFIX}/hooks/`.length), token, read: (limit) => readText(req, limit) });
          for (const [name, value] of Object.entries(answer.headers ?? {})) res.setHeader(name, value);
          return sendJson(res, answer.status, answer.body);
        }
        let device = null;
        if (via === 'local') {
          if (!sameSecret(token, localToken)) return sendJson(res, 401, { ok: false, reason: 'unauthorized' });
        } else {
          device = token ? deviceByHash(sha256(token)) : null;
          if (!device) return sendJson(res, 401, { ok: false, reason: 'unauthorized' });
          if (now() - (device.lastSeenAt ?? 0) > SEEN_EVERY_MS) {
            device.lastSeenAt = now();
            try {
              save();
            } catch {}
          }
        }
        if (path === `${ROUTE_PREFIX}/mobile/hello` && req.method === 'GET') return sendJson(res, 200, hello(via));
        const handler = path.startsWith(`${ROUTE_PREFIX}/`) ? registry.find(path) : undefined;
        if (!handler) return sendJson(res, 404, { ok: false, reason: 'no such route' });
        return await handler(req, res);
      } catch (error) {
        if (!res.headersSent) sendJson(res, 500, { ok: false, reason: error?.message ?? 'error' });
        else res.destroy();
      }
    };
  }

  function listen(handler, port, host) {
    return new Promise((resolve) => {
      const server = createHttpServer(handler);
      const fail = (error) => resolve({ server: null, error });
      server.once('error', fail);
      server.listen({ port, host, exclusive: true }, () => {
        server.off('error', fail);
        server.on('error', (error) => log('warn', `the phone port on ${host}: ${error?.message ?? error}`));
        server.unref?.();
        resolve({ server, port: server.address().port });
      });
    });
  }
  const close = (server) => new Promise((resolve) => (server ? (server.close(() => resolve()), server.closeAllConnections?.()) : resolve()));

  function writeDiscovery() {
    try {
      writePrivate(discoveryPath, { v: 1, apiVersion: API_VERSION, port: local.port, token: localToken, botsVersion: version, pid: process.pid, startedAt: now() });
    } catch (error) {
      log('warn', `mobile.json could not be written: ${error?.message ?? error}`);
    }
  }

  /** Phone access switched off in the panel: the app reads that, instead of thinking Harness is not running. */
  function writeOff() {
    try {
      writePrivate(discoveryPath, { v: 1, off: true, apiVersion: API_VERSION, botsVersion: version, pid: process.pid });
    } catch (error) {
      log('warn', `mobile.json could not be written: ${error?.message ?? error}`);
    }
  }

  async function startLocal() {
    if (local) return;
    if (!config.local) return writeOff();
    localToken = b64u(randomBytes(32));
    const handler = handle('local', LOOPBACK);
    let opened = await listen(handler, config.port, '127.0.0.1');
    for (let i = 1; i < BUSY_TRIES && !opened.server && opened.error?.code === 'EADDRINUSE'; i++) {
      await wait(BUSY_WAIT_MS);
      if (!running || !config.local) return;
      opened = await listen(handler, config.port, '127.0.0.1');
    }
    let fallback = '';
    if (!opened.server) {
      fallback = opened.error?.code === 'EADDRINUSE' ? 'in use' : String(opened.error?.message ?? opened.error);
      opened = await listen(handler, 0, '127.0.0.1');
    }
    if (!opened.server) {
      local = { server: null, port: 0, error: String(opened.error?.message ?? opened.error) };
      log('warn', `no phone port: ${local.error}`);
      return;
    }
    local = { server: opened.server, port: opened.port, handler, ...(fallback ? { fallback } : {}) };
    writeDiscovery();
    if (fallback) log('warn', `the phone port ${config.port} is ${fallback}; using 127.0.0.1:${local.port} (an SSH key limited to ${config.port} cannot reach it)`);
    else log('info', `phone port on 127.0.0.1:${local.port}`);
  }

  /** On a free port because ours was taken: take ours back once it is free (an SSH key limited to it works again). */
  async function reclaimLocal() {
    if (!running || !local?.fallback || !local.server) return;
    const opened = await listen(local.handler, config.port, '127.0.0.1');
    if (!opened.server) return;
    if (!running || !local?.fallback) return void close(opened.server);
    const old = local.server;
    local = { server: opened.server, port: opened.port, handler: local.handler };
    writeDiscovery();
    log('info', `phone port back on 127.0.0.1:${local.port}`);
    await close(old);
  }

  /** Closes the local listener; `mobile.json` goes with it if it is this process's (another Harness may have written its own). */
  async function stopLocal() {
    const server = local?.server;
    local = null;
    localToken = '';
    if (readJson(discoveryPath)?.pid === process.pid) rmSync(discoveryPath, { force: true });
    await close(server);
  }

  /** Opens the port on every Tailscale address there is now, and closes it on ones that went away. */
  async function syncTailnet() {
    if (!running || !config.tailscale) return;
    const want = tailnetAddresses();
    tailnetError = want.length ? '' : 'no Tailscale address';
    for (const t of tailnet.filter((t) => !want.includes(t.address))) await close(t.server);
    tailnet = tailnet.filter((t) => want.includes(t.address) && t.server);
    for (const address of want) {
      if (tailnet.some((t) => t.address === address)) continue;
      const opened = await listen(handle('tailscale', new Set([literal(address)])), config.port, address);
      if (opened.server) {
        tailnet.push({ address, server: opened.server });
        log('info', `phone port on Tailscale ${literal(address)}:${config.port}`);
      } else {
        tailnetError = opened.error?.code === 'EADDRINUSE' ? 'in use' : String(opened.error?.message ?? opened.error);
        log('warn', `the phone port on Tailscale ${literal(address)}:${config.port}: ${tailnetError}`);
      }
    }
  }

  async function stopTailnet() {
    const all = tailnet;
    tailnet = [];
    await Promise.all(all.map((t) => close(t.server)));
  }

  async function start() {
    if (running) return;
    running = true;
    await startLocal();
    await syncTailnet();
    rescan = setInterval(() => void rescanNow(), RESCAN_MS);
    rescan.unref?.();
  }

  /** Once a minute: Tailscale addresses that came or went, and our port if we had to take another. */
  async function rescanNow() {
    await syncTailnet();
    await reclaimLocal();
  }

  async function stop() {
    running = false;
    if (rescan) clearInterval(rescan);
    rescan = null;
    pairing = null;
    // Both close at once: a Bots reloading in this process wants the port back as soon as it can.
    await Promise.all([stopTailnet(), stopLocal()]);
  }

  /** The panel's view (`GET mobile`). */
  function view() {
    return {
      ok: true,
      apiVersion: API_VERSION,
      port: config.port,
      local: {
        on: config.local,
        running: Boolean(local?.server),
        ...(local?.server ? { port: local.port } : {}),
        ...(local?.fallback ? { fallback: local.fallback } : {}),
        ...(local?.error ? { error: local.error } : {}),
        file: discoveryPath,
      },
      tailscale: {
        on: config.tailscale,
        addresses: tailnet.map((t) => t.address),
        ...(config.tailscale && tailnetError ? { error: tailnetError } : {}),
      },
      devices: config.devices.map(({ id, name, createdAt, lastSeenAt }) => ({ id, name, createdAt, lastSeenAt })),
      ...(pairing && now() <= pairing.expiresAt ? { pairing: { expiresAt: pairing.expiresAt } } : {}),
    };
  }

  /** `mobile/settings { local?, tailscale?, port? }`: switches and the port; listeners follow at once. */
  async function configure(body) {
    const next = { ...config };
    if (typeof body?.local === 'boolean') next.local = body.local;
    if (typeof body?.tailscale === 'boolean') next.tailscale = body.tailscale;
    if (body?.port !== undefined) {
      const port = Number(body.port);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) return { ok: false, reason: 'the port must be a number from 1024 to 65535' };
      next.port = port;
    }
    const portChanged = next.port !== config.port;
    const localChanged = next.local !== config.local || portChanged;
    const tailnetChanged = next.tailscale !== config.tailscale || portChanged;
    Object.assign(config, next);
    save();
    if (!config.tailscale) pairing = null;
    if (running) {
      if (localChanged) {
        await stopLocal();
        await startLocal();
      }
      if (tailnetChanged) {
        await stopTailnet();
        await syncTailnet();
      }
    }
    return view();
  }

  /** `mobile/pair`: a pairing code for the first Tailscale address, good for one phone within five minutes. */
  function pair() {
    if (!config.tailscale) return { ok: false, reason: 'Tailscale is switched off' };
    const address = tailnet.find((t) => !t.address.includes(':'))?.address ?? tailnet[0]?.address;
    if (!address) return { ok: false, reason: tailnetError || 'no Tailscale address' };
    pairing = { code: b64u(randomBytes(16)), expiresAt: now() + PAIR_TTL_MS };
    const q = new URLSearchParams({ h: address, p: String(config.port), c: pairing.code, n: nameOf() });
    const link = `dshbots://pair?${q.toString()}`;
    return { ok: true, link, expiresAt: pairing.expiresAt, address, port: config.port, ...(qr ? { svg: qr(link) } : {}) };
  }

  /** `mobile/revoke { id }`: that phone's token stops working now. */
  function revoke(body) {
    const id = typeof body?.id === 'string' ? body.id : '';
    if (!config.devices.some((d) => d.id === id)) return { ok: false, reason: 'no such phone' };
    config.devices = config.devices.filter((d) => d.id !== id);
    save();
    return view();
  }

  return { registry, start, stop, rescan: rescanNow, view, configure, pair, revoke, claim, hello, get localPort() { return local?.port ?? 0; } };
}
