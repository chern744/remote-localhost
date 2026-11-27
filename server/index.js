#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { exec } from 'node:child_process';
import { loadConfig, saveConfig, lanAddress } from './config.js';
import { TunnelServer } from './tunnel.js';
import { createApiServer } from './api.js';
import { EventLog } from './events.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
const version = pkg.version || '0.0.0';
const startedAt = Date.now();

const HELP = `Remote Localhost ${version}

Expose services running on this PC's localhost to an Android device running
Termux. The phone binds 127.0.0.1:1101, 1102, 1103, ... and every connection is
relayed over one TCP tunnel to a port on this machine. Android only lets apps
bind ports 1024 and up.

Usage:
  node server/index.js [options]

Options:
  --config <file>       Config file to use (default: ./config.json)
  --http-port <port>    Dashboard / API port (default: 8787)
  --tunnel-port <port>  Tunnel port the Termux client connects to (default: 8788)
  --bind <address>      Address to bind both servers to (default: 0.0.0.0)
  --open                Open the dashboard in the default browser
  --help, -h            Show this help
  --version, -v         Print the version

The token and port routes live in config.json, which is created on first run.
`;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      out.help = true;
      continue;
    }
    if (arg === '-v' || arg === '--version') {
      out.version = true;
      continue;
    }
    if (!arg.startsWith('--')) throw new Error(`unexpected argument: ${arg}`);
    const eq = arg.indexOf('=');
    if (eq !== -1) {
      out[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      out[key] = true;
    } else {
      out[key] = next;
      i += 1;
    }
  }
  return out;
}

function parsePort(value, label) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${label} must be a port number between 1 and 65535`);
  }
  return port;
}

function printLog(level, text) {
  const time = new Date().toTimeString().slice(0, 8);
  const colors = {
    info: '\x1b[36m',
    success: '\x1b[32m',
    warn: '\x1b[33m',
    error: '\x1b[31m',
  };
  const color = colors[level] || '';
  const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
  const prefix = useColor ? `\x1b[90m[${time}]\x1b[0m` : `[${time}]`;
  const tag = `${level.toUpperCase().padEnd(7)}`;
  console.log(`${prefix} ${useColor ? color : ''}${tag}${useColor ? '\x1b[0m' : ''} ${text}`);
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.removeListener('error', onError);
      resolve();
    });
  });
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
    return;
  }

  if (args.help) {
    console.log(HELP);
    return;
  }
  if (args.version) {
    console.log(version);
    return;
  }

  const configPath = path.resolve(args.config || path.join(rootDir, 'config.json'));
  let loaded;
  try {
    loaded = loadConfig(configPath);
  } catch (err) {
    console.error(`\n  ${err.message}\n`);
    process.exitCode = 1;
    return;
  }

  const { config, created } = loaded;
  try {
    if (args['http-port'] !== undefined) {
      config.httpPort = parsePort(args['http-port'], '--http-port');
    }
    if (args['tunnel-port'] !== undefined) {
      config.tunnelPort = parsePort(args['tunnel-port'], '--tunnel-port');
    }
    if (typeof args.bind === 'string') config.bind = args.bind;
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
    return;
  }

  const events = new EventLog();
  const log = (level, text) => {
    events.add(level, text);
    printLog(level, text);
  };

  const tunnel = new TunnelServer({ token: config.token, log });
  tunnel.setRoutes(config.routes);

  const store = {
    setRoutes(routes) {
      config.routes = routes;
      saveConfig(configPath, config);
      tunnel.setRoutes(routes);
    },
  };

  const httpServer = createApiServer({
    config,
    store,
    tunnel,
    events,
    rootDir,
    version,
    startedAt,
  });

  try {
    await tunnel.listen(config.tunnelPort, config.bind);
    await listen(httpServer, config.httpPort, config.bind);
  } catch (err) {
    const hint =
      err.code === 'EADDRINUSE'
        ? ' (another process is already using that port — change it in config.json or with a flag)'
        : '';
    console.error(`\n  Could not start: ${err.message}${hint}\n`);
    tunnel.close();
    httpServer.close(() => {});
    process.exitCode = 1;
    return;
  }

  const loopbackOnly = ['127.0.0.1', 'localhost', '::1'].includes(config.bind);
  const host = loopbackOnly ? '127.0.0.1' : lanAddress();
  const dashboard = `http://${host}:${config.httpPort}/`;

  console.log('');
  console.log(`  Remote Localhost ${version}`);
  console.log('  ─────────────────────────────────────────────');
  console.log(`  Dashboard  ${dashboard}`);
  console.log(`  Tunnel     ${host}:${config.tunnelPort}`);
  console.log(`  WebSocket  ws(s)://${host}:${config.httpPort}/tunnel`);
  console.log(`  Config     ${configPath}`);
  console.log(`  Token      ${config.token}`);
  if (created) {
    console.log('  Created config.json with default routes 1101 → 1101, 1102 → 1102, 1103 → 1103.');
  }
  if (loopbackOnly) {
    console.log('  Note: bound to loopback, so phones on the LAN cannot connect.');
  }
  const lowPorts = config.routes
    .filter((route) => route.android < 1024)
    .map((route) => route.android);
  if (lowPorts.length > 0) {
    const subject = lowPorts.length === 1 ? 'is' : 'are';
    console.log(
      `  Note: ${lowPorts.join(', ')} ${subject} below port 1024 — Android refuses to bind` +
        ' them; move the route to 1101 or higher.',
    );
  }
  console.log('');
  log('info', `Dashboard listening on ${dashboard}`);
  log('info', `Tunnel listening on ${host}:${config.tunnelPort}`);
  log('info', 'Waiting for a Termux client…');

  if (args.open) {
    const command =
      process.platform === 'win32'
        ? `start "" "${dashboard}"`
        : process.platform === 'darwin'
          ? `open "${dashboard}"`
          : `xdg-open "${dashboard}"`;
    exec(command, () => {});
  }

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log('info', `${signal} received, shutting down`);
    clearInterval(tunnel.timer);
    tunnel.close();
    httpServer.close();
    setTimeout(() => process.exit(0), 250).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

process.on('uncaughtException', (err) => {
  printLog('error', `Uncaught exception: ${err.stack || err.message}`);
});
process.on('unhandledRejection', (err) => {
  printLog('error', `Unhandled rejection: ${err?.stack || err}`);
});

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exitCode = 1;
});
