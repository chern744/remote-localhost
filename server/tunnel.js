import net from 'node:net';
import os from 'node:os';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import {
  TYPE,
  PROTOCOL_VERSION,
  encodeFrame,
  encodeJson,
  parseJson,
  FrameParser,
} from './protocol.js';

const HANDSHAKE_TIMEOUT_MS = 10_000;
const HEARTBEAT_MS = 20_000;
const CLIENT_TIMEOUT_MS = 65_000;
const DIAL_TIMEOUT_MS = 10_000;
const MAX_CHANNELS = 256;
const MAX_PENDING_BYTES = 512 * 1024;

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export class TunnelServer extends EventEmitter {
  constructor({ token, log = () => {} }) {
    super();
    this.token = token;
    this.routes = [];
    this.clients = new Map();
    this.server = null;
    this.log = log;
    this.timer = null;
  }

  listen(port, host) {
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => new TunnelClient(this, socket));
      const onError = (err) => reject(err);
      server.once('error', onError);
      server.listen(port, host, () => {
        server.removeListener('error', onError);
        server.on('error', (err) => this.log('error', `Tunnel listener: ${err.message}`));
        this.server = server;
        this.timer = setInterval(() => this.#sweep(), HEARTBEAT_MS);
        this.timer.unref?.();
        resolve();
      });
    });
  }

  /**
   * Adopt an already-established stream (a WebSocket from the HTTP server) as a
   * tunnel client. Same protocol, different carrier.
   */
  attachStream(stream, meta = {}) {
    return new TunnelClient(this, stream, meta);
  }

  setRoutes(routes) {
    this.routes = routes;
    const frame = encodeJson(TYPE.ROUTES, 0, { routes });
    for (const client of this.clients.values()) client.sendFrame(frame);
  }

  disconnect(id) {
    const client = this.clients.get(id);
    if (!client) return false;
    client.destroy('disconnected from the dashboard');
    return true;
  }

  close() {
    clearInterval(this.timer);
    for (const client of [...this.clients.values()]) client.destroy('server shutting down');
    this.server?.close();
  }

  #sweep() {
    const now = Date.now();
    for (const client of [...this.clients.values()]) {
      if (now - client.lastSeen > CLIENT_TIMEOUT_MS) client.destroy('heartbeat timeout');
      else client.sendPing();
    }
  }
}

class TunnelClient {
  constructor(server, socket, meta = {}) {
    this.server = server;
    this.socket = socket;
    this.id = crypto.randomBytes(3).toString('hex');
    this.transport = meta.transport || socket.transport || 'tcp';
    this.remote = meta.remote || `${socket.remoteAddress || '?'}:${socket.remotePort || 0}`;
    this.connectedAt = Date.now();
    this.lastSeen = Date.now();
    this.device = { name: 'unknown', platform: 'unknown' };
    this.channels = new Map();
    this.status = { listeners: {} };
    this.lastListenerErrors = {};
    this.bytesIn = 0;
    this.bytesOut = 0;
    this.handshakeDone = false;
    this.registered = false;
    this.rejected = false;
    this.closed = false;
    this.writePaused = false;
    this.pausedSockets = new Set();
    this.parser = new FrameParser();

    this.handshakeTimer = setTimeout(() => {
      this.server.log('warn', `Client ${this.remote}: handshake timeout`);
      this.destroy('handshake timeout');
    }, HANDSHAKE_TIMEOUT_MS);
    this.handshakeTimer.unref?.();

    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30_000);
    socket.on('data', (chunk) => this.onData(chunk));
    socket.on('drain', () => this.onDrain());
    socket.on('error', (err) => {
      if (!this.closed) this.server.log('warn', `Client ${this.remote}: ${err.message}`);
    });
    socket.on('close', () => this.destroy('connection closed'));
  }

  info() {
    return {
      id: this.id,
      name: this.device.name,
      platform: this.device.platform,
      remote: this.remote,
      transport: this.transport,
      connectedAt: this.connectedAt,
      channels: this.channels.size,
      bytesIn: this.bytesIn,
      bytesOut: this.bytesOut,
      status: this.status,
    };
  }

  send(type, channel, payload) {
    if (this.closed) return;
    const isBuffer = Buffer.isBuffer(payload) || payload instanceof Uint8Array;
    // Control frames are JSON; stream frames are raw bytes.
    const frame = isBuffer || payload === undefined
      ? encodeFrame(type, channel, payload)
      : encodeJson(type, channel, payload);
    this.sendFrame(frame);
  }

  sendFrame(frame) {
    if (this.closed) return;
    this.bytesOut += frame.length;
    const ok = this.socket.write(frame);
    if (!ok && !this.writePaused) {
      this.writePaused = true;
      for (const channel of this.channels.values()) channel.pauseTarget();
    }
  }

  sendPing() {
    this.send(TYPE.PING, 0, Buffer.from(String(Date.now())));
  }

  onDrain() {
    if (!this.writePaused || this.closed) return;
    this.writePaused = false;
    for (const channel of this.channels.values()) channel.resumeTarget();
  }

  /** Pause the shared tunnel when one target socket asks for backpressure. */
  pauseReads(socket) {
    if (this.closed || this.pausedSockets.has(socket)) return;
    this.pausedSockets.add(socket);
    this.socket.pause();
    const release = () => this.releasePaused(socket);
    socket.once('drain', release);
    socket.once('close', release);
  }

  releasePaused(socket) {
    if (!this.pausedSockets.delete(socket)) return;
    if (this.pausedSockets.size === 0 && !this.closed) this.socket.resume();
  }

  onData(chunk) {
    if (this.closed || this.rejected) return;
    this.lastSeen = Date.now();
    this.bytesIn += chunk.length;

    let frames;
    try {
      frames = this.parser.push(chunk);
    } catch (err) {
      this.destroy(`protocol error: ${err.message}`);
      return;
    }

    for (const frame of frames) {
      if (this.closed || this.rejected) return;
      try {
        this.onFrame(frame);
      } catch (err) {
        this.destroy(`frame error: ${err.message}`);
        return;
      }
    }
  }

  onFrame(frame) {
    if (!this.handshakeDone) {
      if (frame.type !== TYPE.HELLO) {
        this.destroy('expected HELLO');
        return;
      }
      this.onHello(frame);
      return;
    }

    switch (frame.type) {
      case TYPE.OPEN:
        this.onOpen(frame);
        return;
      case TYPE.DATA:
        this.channels.get(frame.channel)?.onTunnelData(frame.payload);
        return;
      case TYPE.END:
        this.channels.get(frame.channel)?.onTunnelEnd();
        return;
      case TYPE.RESET:
        this.channels.get(frame.channel)?.onTunnelReset();
        return;
      case TYPE.PING:
        this.send(TYPE.PONG, 0, frame.payload);
        return;
      case TYPE.PONG:
        return;
      case TYPE.STATUS:
        this.onStatus(frame);
        return;
      default:
        return;
    }
  }

  onHello(frame) {
    let hello;
    try {
      hello = parseJson(frame.payload);
    } catch {
      this.destroy('invalid HELLO');
      return;
    }

    if (hello.protocol !== PROTOCOL_VERSION) {
      this.reject(`protocol mismatch (client ${hello.protocol}, server ${PROTOCOL_VERSION})`);
      return;
    }
    if (!safeEqual(hello.token || '', this.server.token)) {
      this.server.log('warn', `Rejected client ${this.remote}: invalid token`);
      this.reject('invalid token');
      return;
    }

    this.handshakeDone = true;
    clearTimeout(this.handshakeTimer);
    const device = hello.device && typeof hello.device === 'object' ? hello.device : {};
    this.device = {
      name: String(device.name || 'android').trim().slice(0, 64) || 'android',
      platform: String(device.platform || 'unknown').trim().slice(0, 32) || 'unknown',
    };
    this.registered = true;
    this.server.clients.set(this.id, this);
    this.sendFrame(
      encodeJson(TYPE.WELCOME, 0, {
        ok: true,
        protocol: PROTOCOL_VERSION,
        server: { name: os.hostname(), platform: process.platform },
        routes: this.server.routes,
        heartbeat: HEARTBEAT_MS / 1000,
      }),
    );
    this.server.log(
      'success',
      `Client connected: ${this.device.name} (${this.remote}, ${this.transport})`,
    );
    this.server.emit('client-connected', this.info());
  }

  reject(reason) {
    if (this.rejected) return;
    this.rejected = true;
    this.handshakeDone = true;
    clearTimeout(this.handshakeTimer);
    this.sendFrame(encodeJson(TYPE.WELCOME, 0, { ok: false, error: reason }));
    this.socket.end();
    const timer = setTimeout(() => this.destroy(`rejected: ${reason}`), 1500);
    timer.unref?.();
  }

  onOpen(frame) {
    const id = frame.channel;
    if (!id) return this.send(TYPE.RESET, id, { error: 'invalid channel id' });
    if (this.channels.size >= MAX_CHANNELS) {
      return this.send(TYPE.RESET, id, { error: 'too many open channels' });
    }
    if (this.channels.has(id)) {
      return this.send(TYPE.RESET, id, { error: 'duplicate channel id' });
    }

    let meta;
    try {
      meta = parseJson(frame.payload);
    } catch {
      return this.send(TYPE.RESET, id, { error: 'invalid OPEN payload' });
    }

    const port = Number(meta.port);
    const host = String(meta.host || '127.0.0.1').trim();
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return this.send(TYPE.RESET, id, { error: 'invalid target port' });
    }
    if (!host || host.length > 253 || /[\s/\\]/.test(host)) {
      return this.send(TYPE.RESET, id, { error: 'invalid target host' });
    }

    const socket = net.connect({ host, port });
    const channel = new TunnelChannel(this, id, socket, { host, port, name: meta.name });
    this.channels.set(id, channel);
    this.server.emit('channels-changed', this.info());
  }

  onStatus(frame) {
    let parsed;
    try {
      parsed = parseJson(frame.payload);
    } catch {
      return;
    }
    const listeners =
      parsed && typeof parsed.listeners === 'object' && parsed.listeners
        ? parsed.listeners
        : {};
    this.status = { listeners };

    for (const [port, info] of Object.entries(listeners)) {
      const error = info && info.ok === false ? String(info.error || 'unknown error') : '';
      if (error && this.lastListenerErrors[port] !== error) {
        this.server.log(
          'warn',
          `${this.device.name}: cannot listen on 127.0.0.1:${port} — ${error}`,
        );
      }
      this.lastListenerErrors[port] = error;
    }
    this.server.emit('client-status', this.info());
  }

  destroy(reason) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.handshakeTimer);

    if (this.registered) {
      this.server.clients.delete(this.id);
      this.server.log(
        'warn',
        `Client disconnected: ${this.device.name} (${this.remote}, ${this.transport}) — ${reason}`,
      );
      this.server.emit('client-disconnected', {
        id: this.id,
        name: this.device.name,
        remote: this.remote,
        transport: this.transport,
        reason,
      });
    }

    for (const channel of [...this.channels.values()]) channel.cleanup();
    this.channels.clear();
    this.pausedSockets.clear();
    this.socket.destroy();
  }
}

class TunnelChannel {
  constructor(client, id, socket, meta) {
    this.client = client;
    this.id = id;
    this.socket = socket;
    this.meta = meta;
    this.ready = false;
    this.destroyed = false;
    this.remoteEnded = false;
    this.localEnded = false;
    this.pending = [];
    this.pendingBytes = 0;
    this.startedAt = Date.now();
    this.bytesUp = 0;
    this.bytesDown = 0;

    socket.setNoDelay(true);
    socket.setTimeout(DIAL_TIMEOUT_MS, () => this.reset('connect timeout'));
    if (client.writePaused) socket.pause();

    socket.on('connect', () => {
      socket.setTimeout(0);
      this.ready = true;
      for (const chunk of this.pending) {
        this.bytesDown += chunk.length;
        if (!socket.write(chunk)) client.pauseReads(socket);
      }
      this.pending = [];
      this.pendingBytes = 0;
    });
    socket.on('data', (chunk) => {
      if (this.destroyed || this.remoteEnded) return;
      this.bytesUp += chunk.length;
      client.send(TYPE.DATA, this.id, chunk);
    });
    socket.on('end', () => {
      if (this.localEnded || this.destroyed) return;
      this.localEnded = true;
      client.send(TYPE.END, this.id);
      this.maybeFinish();
    });
    socket.on('error', (err) => this.reset(err.code || err.message || 'target socket error'));
    socket.on('close', () => this.cleanup());
  }

  onTunnelData(chunk) {
    if (this.destroyed || this.remoteEnded) return;
    if (!this.ready) {
      if (this.pendingBytes + chunk.length > MAX_PENDING_BYTES) {
        this.reset('too much data before target connected');
        return;
      }
      this.pending.push(Buffer.from(chunk));
      this.pendingBytes += chunk.length;
      return;
    }
    this.bytesDown += chunk.length;
    if (!this.socket.write(chunk)) this.client.pauseReads(this.socket);
  }

  onTunnelEnd() {
    if (this.destroyed || this.remoteEnded) return;
    this.remoteEnded = true;
    this.socket.end();
    this.maybeFinish();
  }

  onTunnelReset() {
    this.cleanup();
  }

  maybeFinish() {
    if (this.remoteEnded && this.localEnded && !this.destroyed) this.socket.end();
  }

  pauseTarget() {
    if (!this.destroyed) this.socket.pause();
  }

  resumeTarget() {
    if (!this.destroyed) this.socket.resume();
  }

  reset(reason) {
    if (this.destroyed) return;
    this.client.send(TYPE.RESET, this.id, { error: reason });
    this.cleanup();
  }

  cleanup() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.client.channels.delete(this.id);
    this.client.releasePaused(this.socket);
    this.socket.destroy();
    this.client.server.emit('channels-changed', this.client.info());
  }
}
