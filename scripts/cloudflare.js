#!/usr/bin/env node
/**
 * Put the dashboard (and the /tunnel WebSocket) behind a Cloudflare quick tunnel.
 *
 * Why: on a Wi-Fi network that isolates clients, or on mobile data, the phone
 * cannot open a TCP connection to this PC at all. cloudflared dials out to
 * Cloudflare, so the phone only needs HTTPS — which is always reachable.
 *
 * Quick tunnels need no Cloudflare account, but the hostname is random and dies
 * with this process. For something permanent, use a named tunnel and point it at
 * http://127.0.0.1:<httpPort>.
 *
 * Usage: node scripts/cloudflare.js [--port 8787] [--binary <path>]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../server/config.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const URL_FILE = path.join(rootDir, '.cloudflare-url.json');
const URL_RE = /https:\/\/[a-z0-9][a-z0-9-]*\.trycloudflare\.com/i;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      out.help = true;
      continue;
    }
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq !== -1) {
      out[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const value = argv[i + 1];
    if (value !== undefined && !value.startsWith('--')) {
      out[arg.slice(2)] = value;
      i += 1;
    } else {
      out[arg.slice(2)] = true;
    }
  }
  return out;
}

function findCloudflared(explicit) {
  const candidates = [
    explicit,
    path.join(rootDir, 'cloudflared.exe'),
    path.join(rootDir, 'cloudflared'),
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      /* keep looking */
    }
  }
  return 'cloudflared'; // fall back to PATH
}

function originFor(bind, port) {
  // cloudflared resolves "localhost" to ::1 first on Windows, and the server
  // listens on IPv4 only — dial an address the server actually answers on.
  let host = '127.0.0.1';
  if (bind === '::' || bind === '::1') host = '[::1]';
  else if (bind && !['0.0.0.0', '127.0.0.1', 'localhost'].includes(bind)) host = bind;
  return `http://${host}:${port}`;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      [
        'Usage: node scripts/cloudflare.js [--port 8787] [--binary <cloudflared>]',
        '',
        'Starts a Cloudflare quick tunnel in front of the dashboard so a phone on',
        'mobile data (or an isolating Wi-Fi network) can reach the relay through WSS.',
      ].join('\n'),
    );
    return;
  }

  let config;
  try {
    ({ config } = loadConfig(path.join(rootDir, 'config.json')));
  } catch (err) {
    console.error(`\n  ${err.message}\n`);
    process.exitCode = 1;
    return;
  }

  const port = Number(args.port) || config.httpPort;
  const binary = findCloudflared(args.binary);
  const origin = originFor(config.bind, port);
  console.log(`\n  Starting a Cloudflare quick tunnel to ${origin} …\n`);

  const child = spawn(binary, ['tunnel', '--no-autoupdate', '--url', origin], {
    cwd: rootDir,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let announced = false;
  const scan = (chunk, isError) => {
    const text = chunk.toString('utf8');
    if (isError) process.stderr.write(text);
    else process.stdout.write(text);
    if (announced) return;
    const match = URL_RE.exec(text);
    if (!match) return;
    announced = true;
    const publicUrl = match[0].replace(/\/+$/, '');
    const wsUrl = `${publicUrl.replace(/^https:/, 'wss:')}/tunnel?token=${encodeURIComponent(config.token)}`;
    try {
      fs.writeFileSync(
        URL_FILE,
        `${JSON.stringify(
          { url: publicUrl, wsUrl, port, pid: child.pid ?? null, startedAt: Date.now() },
          null,
          2,
        )}\n`,
      );
    } catch {
      /* the dashboard just will not see it */
    }
    console.log('\n  ─────────────────────────────────────────────────────────────');
    console.log(`  Public URL   ${publicUrl}`);
    console.log(`  Dashboard    ${publicUrl}/  (add ?token=… to use the API)`);
    console.log('');
    console.log('  On the phone (works on mobile data, no LAN needed):');
    console.log(`    rlh --url "${wsUrl}"`);
    console.log('  ─────────────────────────────────────────────────────────────\n');
  };

  child.stdout.on('data', (chunk) => scan(chunk, false));
  child.stderr.on('data', (chunk) => scan(chunk, true));

  const cleanup = () => {
    try {
      fs.unlinkSync(URL_FILE);
    } catch {
      /* already gone */
    }
  };

  child.on('error', (err) => {
    cleanup();
    if (err.code === 'ENOENT') {
      console.error(
        `\n  cloudflared was not found (${binary}).\n` +
          '  Download it from https://github.com/cloudflare/cloudflared/releases/latest\n' +
          '  and put cloudflared.exe next to start-server.cmd, or pass --binary <path>.\n',
      );
    } else {
      console.error(`\n  could not start cloudflared: ${err.message}\n`);
    }
    process.exitCode = 1;
  });

  child.on('exit', (code, signal) => {
    cleanup();
    console.log(`\n  cloudflared stopped (${signal || `code ${code}`})`);
    process.exitCode = code ?? 0;
  });

  const stop = () => {
    cleanup();
    child.kill();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main();
