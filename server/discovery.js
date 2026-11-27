import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const CACHE_MS = 3000;

let cache = { at: 0, key: '', ports: [] };

const SYSTEM_PROCESS = /^(system|system idle process|svchost\.exe|services\.exe|lsass\.exe|wininit\.exe|spoolsv\.exe|smss\.exe|csrss\.exe)$/i;

/**
 * TCP ports listening on this machine, with process names where available.
 * Results are cached for a few seconds because the dashboard polls.
 */
export async function listLocalPorts({ exclude = [], force = false } = {}) {
  const key = exclude.join(',');
  if (!force && cache.key === key && Date.now() - cache.at < CACHE_MS) {
    return cache.ports;
  }

  let ports = [];
  try {
    ports = process.platform === 'win32' ? await scanWindows() : await scanUnix();
  } catch {
    ports = [];
  }

  const excluded = new Set(exclude.map(Number));
  const result = ports
    .filter((entry) => !excluded.has(entry.port))
    .sort((a, b) => a.port - b.port);

  cache = { at: Date.now(), key, ports: result };
  return result;
}

async function scanWindows() {
  const [netstat, tasklist] = await Promise.all([
    execFileAsync('netstat', ['-ano', '-p', 'tcp'], {
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      timeout: 5000,
    }),
    execFileAsync('tasklist', ['/FO', 'CSV', '/NH'], {
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      timeout: 5000,
    }).catch(() => ({ stdout: '' })),
  ]);

  const processes = new Map();
  for (const line of tasklist.stdout.split(/\r?\n/)) {
    const match = /^"([^"]*)","(\d+)"/.exec(line.trim());
    if (match) processes.set(Number(match[2]), match[1]);
  }

  const byPort = new Map();
  for (const line of netstat.stdout.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    // TCP  local  foreign  state  pid. Listening sockets always have an
    // all-zero foreign address, which avoids relying on the localized state word.
    if (parts.length < 5 || parts[0].toUpperCase() !== 'TCP') continue;
    const foreign = parts[2];
    if (foreign !== '0.0.0.0:0' && foreign !== '[::]:0') continue;

    const portMatch = /:(\d+)$/.exec(parts[1]);
    if (!portMatch) continue;
    const port = Number(portMatch[1]);
    if (!port) continue;

    const pid = Number(parts[4]);
    const address = parts[1].replace(/:\d+$/, '');
    const entry = byPort.get(port) || {
      port,
      pid,
      process: processes.get(pid) || (Number.isInteger(pid) ? `pid ${pid}` : 'unknown'),
      addresses: new Set(),
    };
    entry.addresses.add(address);
    byPort.set(port, entry);
  }

  return [...byPort.values()].map((entry) => ({
    port: entry.port,
    process: entry.process,
    pid: entry.pid,
    addresses: [...entry.addresses],
    system: entry.pid === 0 || entry.pid === 4 || SYSTEM_PROCESS.test(entry.process),
  }));
}

async function scanUnix() {
  let output = '';
  try {
    const { stdout } = await execFileAsync('ss', ['-ltnpH'], {
      maxBuffer: 8 * 1024 * 1024,
      timeout: 5000,
    });
    output = stdout;
  } catch {
    const { stdout } = await execFileAsync('netstat', ['-ltnp'], {
      maxBuffer: 8 * 1024 * 1024,
      timeout: 5000,
    });
    output = stdout;
  }

  const byPort = new Map();
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.trim().split(/\s+/);
    const local = parts.find((part) => /:\d+$/.test(part) && !part.endsWith(':*'));
    if (!local) continue;
    const port = Number(/:(\d+)$/.exec(local)[1]);
    if (!port || byPort.has(port)) continue;

    const proc = /users:\(\("([^"]+)",pid=(\d+)/.exec(line);
    const processName = proc ? proc[1] : 'unknown';
    const pid = proc ? Number(proc[2]) : -1;
    byPort.set(port, {
      port,
      process: processName,
      pid,
      addresses: [local.replace(/:\d+$/, '')],
      system: pid === 1 || SYSTEM_PROCESS.test(processName),
    });
  }
  return [...byPort.values()];
}
