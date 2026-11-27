import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

export const DEFAULTS = {
  httpPort: 8787,
  tunnelPort: 8788,
  bind: '0.0.0.0',
  routes: [],
};

/** Ports 1101..1103 mirrored to the same port on this PC, out of the box.
 *  Android only lets unprivileged apps bind 1024 and up, so the phone side
 *  must stay above that line — 1001..1003 would fail with EACCES. */
export function defaultRoutes() {
  return [1101, 1102, 1103].map((port) => ({
    android: port,
    host: '127.0.0.1',
    target: port,
    name: `localhost:${port}`,
  }));
}

export function newToken() {
  return crypto.randomBytes(16).toString('hex');
}

function portOr(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : fallback;
}

function sanitizeRoute(route) {
  const android = Number(route?.android);
  const target = Number(route?.target);
  if (!Number.isInteger(android) || android < 1 || android > 65535) return null;
  if (!Number.isInteger(target) || target < 1 || target > 65535) return null;
  let host = String(route?.host || '127.0.0.1').trim();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (!host || host.length > 253 || /[\s/\\]/.test(host)) host = '127.0.0.1';
  return {
    android,
    host,
    target,
    name: String(route?.name || '').trim().slice(0, 60),
  };
}

function sanitizeRoutes(routes) {
  if (!Array.isArray(routes)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of routes) {
    const route = sanitizeRoute(raw);
    if (!route || seen.has(route.android)) continue;
    seen.add(route.android);
    out.push(route);
  }
  return out.sort((a, b) => a.android - b.android);
}

/**
 * Load config.json, creating it with a fresh token and default routes if needed.
 * @returns {{config: object, created: boolean, path: string}}
 */
export function loadConfig(file) {
  const resolved = path.resolve(file);
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') {
      throw new Error(`Cannot read ${resolved}: ${err.message}`);
    }
  }

  const created = raw === null;
  const source = raw && typeof raw === 'object' ? raw : {};
  const hadToken = typeof source.token === 'string' && source.token.trim().length > 0;
  const config = {
    token: hadToken ? source.token.trim() : newToken(),
    httpPort: portOr(source.httpPort, DEFAULTS.httpPort),
    tunnelPort: portOr(source.tunnelPort, DEFAULTS.tunnelPort),
    bind: typeof source.bind === 'string' && source.bind.trim() ? source.bind.trim() : DEFAULTS.bind,
    routes: created ? defaultRoutes() : sanitizeRoutes(source.routes),
  };

  // Persist when creating the file, or when a missing token was repaired so it
  // stays stable across restarts.
  if (created || !hadToken) saveConfig(resolved, config);
  return { config, created, path: resolved };
}

export function saveConfig(file, config) {
  const resolved = path.resolve(file);
  const payload = {
    token: config.token,
    httpPort: config.httpPort,
    tunnelPort: config.tunnelPort,
    bind: config.bind,
    routes: config.routes,
  };
  const body = `${JSON.stringify(payload, null, 2)}\n`;
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const tmp = `${resolved}.tmp`;
  fs.writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, resolved);
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(resolved, 0o600);
    } catch {
      /* best effort */
    }
  }
}

/** Best guess at the LAN address an Android device can reach. */
export function lanAddress() {
  const candidates = [];
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const addr of addrs || []) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      candidates.push(addr.address);
    }
  }
  const score = (ip) => {
    if (ip.startsWith('192.168.')) return 0;
    if (ip.startsWith('10.')) return 1;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return 2;
    if (ip.startsWith('169.254.')) return 9;
    return 3;
  };
  candidates.sort((a, b) => score(a) - score(b));
  return candidates[0] || '127.0.0.1';
}
