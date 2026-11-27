import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { listLocalPorts } from './discovery.js';
import { lanAddress } from './config.js';
import { upgradeToWebSocket } from './ws.js';

/** WebSocket endpoint that carries the same tunnel protocol over HTTPS/WSS. */
const WS_PATH = '/tunnel';

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const STATIC_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml'],
};

const CSP =
  "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; " +
  "script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'";

export function createApiServer(ctx) {
  const { config, store, tunnel, events, rootDir, version, startedAt } = ctx;
  const publicDir = path.join(rootDir, 'server', 'public');
  const termuxDir = path.join(rootDir, 'termux');

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      const status = err instanceof HttpError ? err.status : 500;
      if (status >= 500) {
        events.add('error', `${req.method} ${req.url} → ${err.stack || err.message}`);
      }
      if (res.headersSent) {
        res.destroy();
        return;
      }
      sendJson(res, status, { error: err.message || 'internal error' });
    });
  });

  function authorized(req, url) {
    const given = tokenFrom(req, url);
    if (!given) return false;
    const a = crypto.createHash('sha256').update(given).digest();
    const b = crypto.createHash('sha256').update(config.token).digest();
    return crypto.timingSafeEqual(a, b);
  }

  // The tunnel can also ride on a WebSocket, which is what makes it reachable
  // through an HTTPS tunnel (Cloudflare, ngrok, any TLS reverse proxy).
  server.on('upgrade', (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== WS_PATH) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      setTimeout(() => socket.destroy(), 500).unref?.();
      return;
    }
    if (!authorized(req, url)) {
      events.add('warn', 'Rejected a WebSocket tunnel client: invalid token');
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      setTimeout(() => socket.destroy(), 500).unref?.();
      return;
    }

    const remote = String(
      req.headers['cf-connecting-ip'] ||
        req.headers['x-real-ip'] ||
        req.headers['x-forwarded-for'] ||
        socket.remoteAddress ||
        'unknown',
    )
      .split(',')[0]
      .trim();

    const stream = upgradeToWebSocket(req, socket, head, { remote });
    if (!stream) return;
    events.add('info', `WebSocket tunnel client from ${remote}`);
    tunnel.attachStream(stream, { remote, transport: 'ws' });
  });

  async function handle(req, res) {
    setSecurityHeaders(res);
    const url = new URL(req.url || '/', 'http://localhost');
    let pathname;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      throw new HttpError(400, 'malformed path');
    }

    if (pathname.startsWith('/api/')) {
      if (!authorized(req, url)) throw new HttpError(401, 'unauthorized');
      return handleApi(req, res, pathname);
    }

    if (pathname === '/install.sh') {
      if (!authorized(req, url)) throw new HttpError(401, 'unauthorized');
      return serveInstall(req, res);
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      throw new HttpError(405, 'method not allowed');
    }

    if (pathname === '/client.py') {
      return sendFile(res, path.join(termuxDir, 'client.py'), 'text/x-python; charset=utf-8');
    }

    const entry = STATIC_FILES[pathname];
    if (!entry) throw new HttpError(404, 'not found');
    return sendFile(res, path.join(publicDir, entry[0]), entry[1], {
      csp: entry[0].endsWith('.html'),
    });
  }

  async function handleApi(req, res, pathname) {
    if (req.method === 'GET' && pathname === '/api/status') {
      return sendJson(res, 200, buildStatus());
    }

    if (req.method === 'GET' && pathname === '/api/ports') {
      const ports = await listLocalPorts({
        exclude: [config.httpPort, config.tunnelPort],
      });
      return sendJson(res, 200, { ports, scannedAt: Date.now() });
    }

    if (req.method === 'GET' && pathname === '/api/events') {
      return sendJson(res, 200, { events: events.list() });
    }

    if (req.method === 'POST' && pathname === '/api/events/clear') {
      events.clear();
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && pathname === '/api/routes') {
      const body = await readJson(req);
      const route = normalizeNewRoute(body);
      const routes = [...config.routes, route].sort((a, b) => a.android - b.android);
      store.setRoutes(routes);
      events.add('success', `Route added: Android ${route.android} → ${route.host}:${route.target}`);
      return sendJson(res, 200, { ok: true, route, ...routesPayload(routes) });
    }

    if (req.method === 'POST' && pathname === '/api/routes/auto') {
      const body = await readJson(req);
      const used = new Set(config.routes.map((route) => route.android));
      let android;
      if (body.android !== undefined && body.android !== null && body.android !== '') {
        android = asPort(body.android, 'android');
        if (used.has(android)) throw new HttpError(409, `Android port ${android} is already mapped`);
      } else {
        android = nextAndroidPort(config.routes);
      }
      const route = {
        android,
        host: asHost(body.host),
        target: asPort(body.target, 'target'),
        name: asName(body.name),
      };
      const routes = [...config.routes, route].sort((a, b) => a.android - b.android);
      store.setRoutes(routes);
      events.add('success', `Route added: Android ${route.android} → ${route.host}:${route.target}`);
      return sendJson(res, 200, { ok: true, route, ...routesPayload(routes) });
    }

    if (req.method === 'POST' && pathname === '/api/routes/mirror') {
      const body = await readJson(req);
      const from = body.from === undefined ? 1101 : asPort(body.from, 'from');
      const to = body.to === undefined ? Math.min(from + 9, 65535) : asPort(body.to, 'to');
      if (to < from) throw new HttpError(400, '"to" must be greater than or equal to "from"');
      if (to - from + 1 > 100) throw new HttpError(400, 'at most 100 mirror routes at a time');

      const used = new Set(config.routes.map((route) => route.android));
      const routes = [...config.routes];
      let added = 0;
      for (let port = from; port <= to; port += 1) {
        if (used.has(port)) continue;
        used.add(port);
        routes.push({
          android: port,
          host: '127.0.0.1',
          target: port,
          name: `localhost:${port}`,
        });
        added += 1;
      }
      if (added > 0) {
        store.setRoutes(routes.sort((a, b) => a.android - b.android));
        events.add('success', `Mirror preset: added ${added} route${added === 1 ? '' : 's'}`);
      } else {
        events.add('info', 'Mirror preset: nothing to add');
      }
      return sendJson(res, 200, { ok: true, added, ...routesPayload(config.routes) });
    }

    const routeMatch = /^\/api\/routes\/(\d+)$/.exec(pathname);
    if (routeMatch) {
      const android = asPort(routeMatch[1], 'android');
      const route = config.routes.find((item) => item.android === android);
      if (!route) throw new HttpError(404, `No route for Android port ${android}`);

      if (req.method === 'PATCH') {
        const body = await readJson(req);
        const next = { ...route };
        if (body.target !== undefined) next.target = asPort(body.target, 'target');
        if (body.host !== undefined) next.host = asHost(body.host);
        if (body.name !== undefined) next.name = asName(body.name);
        store.setRoutes(config.routes.map((item) => (item.android === android ? next : item)));
        events.add('info', `Route updated: Android ${android} → ${next.host}:${next.target}`);
        return sendJson(res, 200, { ok: true, route: next, ...routesPayload(config.routes) });
      }

      if (req.method === 'DELETE') {
        const routes = config.routes.filter((item) => item.android !== android);
        store.setRoutes(routes);
        events.add('info', `Route removed: Android ${android}`);
        return sendJson(res, 200, { ok: true, ...routesPayload(routes) });
      }
    }

    const disconnectMatch = /^\/api\/clients\/([a-f0-9]+)\/disconnect$/.exec(pathname);
    if (req.method === 'POST' && disconnectMatch) {
      const ok = tunnel.disconnect(disconnectMatch[1]);
      if (!ok) throw new HttpError(404, 'client not connected');
      events.add('warn', 'Client disconnected from the dashboard');
      return sendJson(res, 200, { ok: true });
    }

    throw new HttpError(404, 'not found');
  }

  /** Read the tunnel URL that scripts/cloudflare.js leaves behind. */
  function cloudflareUrl() {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(path.join(rootDir, '.cloudflare-url.json'), 'utf8'));
    } catch {
      return null;
    }
    if (!data || typeof data.url !== 'string' || !data.url.startsWith('https://')) return null;
    if (Date.now() - Number(data.startedAt || 0) > 24 * 60 * 60 * 1000) return null;
    // A killed launcher leaves the file behind; the pid tells us it is stale.
    if (Number.isInteger(data.pid)) {
      try {
        process.kill(data.pid, 0);
      } catch {
        return null;
      }
    }
    return data.url.replace(/\/+$/, '');
  }

  function buildStatus() {
    return {
      server: {
        name: os.hostname(),
        platform: process.platform,
        version,
        bind: config.bind,
        httpPort: config.httpPort,
        tunnelPort: config.tunnelPort,
        lanIp: lanAddress(),
        publicUrl: cloudflareUrl(),
        startedAt,
        uptime: Math.max(0, (Date.now() - startedAt) / 1000),
      },
      routes: config.routes,
      clients: [...tunnel.clients.values()].map((client) => client.info()),
      ...routesPayload(config.routes),
    };
  }

  function routesPayload(routes) {
    return {
      routes,
      nextAndroidPort: (() => {
        try {
          return nextAndroidPort(routes);
        } catch {
          return null;
        }
      })(),
    };
  }

  function normalizeNewRoute(body) {
    if (!body || typeof body !== 'object') throw new HttpError(400, 'expected a JSON object');
    if (config.routes.length >= 200) throw new HttpError(400, 'route limit reached (200)');
    const android = asPort(body.android, 'android');
    if (config.routes.some((route) => route.android === android)) {
      throw new HttpError(409, `Android port ${android} is already mapped`);
    }
    return {
      android,
      host: asHost(body.host),
      target: asPort(body.target, 'target'),
      name: asName(body.name),
    };
  }

  async function serveInstall(req, res) {
    const file = path.join(termuxDir, 'install.sh');
    let script;
    try {
      script = await fs.promises.readFile(file, 'utf8');
    } catch {
      throw new HttpError(404, 'install.sh is missing from the termux folder');
    }

    let host = String(req.headers['x-forwarded-host'] || req.headers.host || '')
      .split(',')[0]
      .trim();
    host = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    if (!host || host === 'localhost' || host === '127.0.0.1' || host === '::1') {
      host = lanAddress();
    }

    // Behind Cloudflare (or any HTTPS proxy) the phone must use the WebSocket
    // URL: the tunnel port is not reachable and the hostname is not the PC.
    const proxied = Boolean(
      req.headers['x-forwarded-host'] || req.headers['cf-connecting-ip'] || req.headers['x-forwarded-proto'],
    );
    let prelude;
    if (proxied) {
      const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
      const wsScheme = proto === 'http' ? 'ws' : 'wss';
      const wsUrl = `${wsScheme}://${host}/tunnel?token=${config.token}`;
      prelude = [`RLH_URL="${shellSafe(wsUrl)}"`, `RLH_TOKEN="${shellSafe(config.token)}"`, ''].join('\n');
    } else {
      prelude = [
        `RLH_HOST="${shellSafe(host)}"`,
        `RLH_TOKEN="${shellSafe(config.token)}"`,
        `RLH_TUNNEL_PORT="${config.tunnelPort}"`,
        `RLH_HTTP_PORT="${config.httpPort}"`,
        '',
      ].join('\n');
    }

    res.writeHead(200, {
      'content-type': 'text/x-shellscript; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(prelude + script);
  }

  return server;
}

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
}

function tokenFrom(req, url) {
  const header = req.headers['x-auth-token'];
  if (typeof header === 'string' && header) return header;
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  return url.searchParams.get('token') || '';
}

function shellSafe(value) {
  return String(value).replace(/(["\\$`])/g, '\\$1');
}

function asPort(value, field) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new HttpError(400, `${field} must be a port number between 1 and 65535`);
  }
  return port;
}

function asHost(value) {
  if (value === undefined || value === null || value === '') return '127.0.0.1';
  let host = String(value).trim();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (!host || host.length > 253 || /[\s/\\]/.test(host)) {
    throw new HttpError(400, 'invalid target host');
  }
  return host;
}

function asName(value) {
  if (value === undefined || value === null) return '';
  return String(value).trim().slice(0, 60);
}

function nextAndroidPort(routes, start = 1101) {
  const used = new Set(routes.map((route) => route.android));
  let port = start;
  while (port <= 65535 && used.has(port)) port += 1;
  if (port > 65535) throw new HttpError(400, 'no free Android ports left');
  return port;
}

async function readJson(req, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'request body too large');
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid JSON body');
  }
}

function sendJson(res, status, value) {
  const body = Buffer.from(`${JSON.stringify(value)}\n`);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': body.length,
  });
  res.end(body);
}

async function sendFile(res, file, contentType, opts = {}) {
  let data;
  try {
    data = await fs.promises.readFile(file);
  } catch {
    throw new HttpError(404, 'not found');
  }
  const headers = {
    'content-type': contentType,
    'cache-control': 'no-cache',
    'content-length': data.length,
  };
  if (opts.csp) headers['content-security-policy'] = CSP;
  res.writeHead(200, headers);
  res.end(data);
}
