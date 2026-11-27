/**
 * Minimal server-side WebSocket (RFC 6455) transport — no dependencies.
 *
 * The tunnel protocol is already a byte stream, so the WebSocket layer is used
 * purely as a carrier: binary frames in, binary frames out. Fragmentation and
 * control frames are handled in arrival order, which is enough because the
 * receiver re-assembles the same byte stream it would get from a TCP socket.
 *
 * This is what lets one tunnel run over HTTPS/WSS through Cloudflare Tunnel (or
 * any TLS-terminating reverse proxy) instead of a raw TCP port.
 */
import crypto from 'node:crypto';
import { Duplex } from 'node:stream';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME_BYTES = 8 * 1024 * 1024;

export const OPCODE = Object.freeze({
  CONT: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
});

export function acceptKey(key) {
  return crypto.createHash('sha1').update(String(key) + GUID).digest('base64');
}

/** Complete the HTTP upgrade and wrap the socket. Returns null if it is not a valid handshake. */
export function upgradeToWebSocket(req, socket, head, meta = {}) {
  const key = req.headers['sec-websocket-key'];
  const version = String(req.headers['sec-websocket-version'] || '');
  const connection = String(req.headers.connection || '').toLowerCase();
  if (req.method !== 'GET' || !key || version !== '13' || !connection.includes('upgrade')) {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    return null;
  }

  const response = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${acceptKey(key)}`,
    '',
    '',
  ].join('\r\n');
  socket.setNoDelay?.(true);
  socket.write(response);
  return new WebSocketStream(socket, head, meta);
}

export class WebSocketStream extends Duplex {
  constructor(socket, head, meta = {}) {
    super({ readableHighWaterMark: 256 * 1024, writableHighWaterMark: 64 * 1024 });
    this.socket = socket;
    this.transport = 'wss';
    this.remoteAddress = meta.remote || socket.remoteAddress || '?';
    this.remotePort = socket.remotePort || 0;
    this._chunks = Buffer.alloc(0);
    this._peerClosed = false;
    this._socketClosed = false;

    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('end', () => {
      if (!this._peerClosed) {
        this._peerClosed = true;
        this.push(null);
      }
    });
    socket.on('error', (err) => {
      if (!this.destroyed) this.destroy(err);
    });
    socket.on('close', () => {
      this._socketClosed = true;
      this.socket = null;
      if (!this.destroyed) this.destroy();
    });

    if (head && head.length) this.#onData(head);
  }

  setNoDelay() {
    this.socket?.setNoDelay(true);
    return this;
  }

  setKeepAlive() {
    this.socket?.setKeepAlive(true, 30_000);
    return this;
  }

  setTimeout(ms, callback) {
    if (!this.socket) return this;
    this.socket.setTimeout(ms);
    if (callback) this.socket.once('timeout', callback);
    return this;
  }

  address() {
    return this.socket?.address?.() || {};
  }

  _read() {
    // Only resume the raw socket once the readable buffer has room again.
    this.socket?.resume();
  }

  _write(chunk, encoding, callback) {
    const socket = this.socket;
    if (!socket || this._socketClosed || this._peerClosed) {
      callback(new Error('websocket is closed'));
      return;
    }
    const payload = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
    socket.write(encodeFrame(OPCODE.BINARY, payload), (err) => callback(err || null));
  }

  _final(callback) {
    this.#send(OPCODE.CLOSE, Buffer.alloc(0));
    callback();
    this.socket?.end();
  }

  _destroy(err, callback) {
    this._chunks = Buffer.alloc(0);
    const socket = this.socket;
    this.socket = null;
    if (socket && !this._socketClosed) {
      socket.destroy();
    }
    callback(err);
  }

  #onData(chunk) {
    if (this.destroyed || !chunk || chunk.length === 0) return;
    this._chunks = this._chunks.length ? Buffer.concat([this._chunks, chunk]) : chunk;

    while (!this.destroyed && !this._peerClosed) {
      let frame;
      try {
        frame = readFrame(this._chunks);
      } catch (err) {
        this.destroy(err);
        return;
      }
      if (!frame) break;
      this._chunks = this._chunks.subarray(frame.size);
      this.#onFrame(frame);
    }
    if (this._chunks.length === 0) this._chunks = Buffer.alloc(0);
  }

  #onFrame({ opcode, payload }) {
    switch (opcode) {
      case OPCODE.CLOSE:
        this._peerClosed = true;
        this.#send(OPCODE.CLOSE, Buffer.alloc(0));
        this.push(null);
        return;
      case OPCODE.PING:
        this.#send(OPCODE.PONG, payload);
        return;
      case OPCODE.PONG:
        return;
      default:
        if (payload.length && !this.push(payload)) this.socket?.pause();
        return;
    }
  }

  #send(opcode, payload) {
    const socket = this.socket;
    if (!socket || this._socketClosed) return;
    socket.write(encodeFrame(opcode, payload));
  }
}

function encodeFrame(opcode, payload) {
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.allocUnsafe(2);
    header[1] = length;
  } else if (length < 65536) {
    header = Buffer.allocUnsafe(4);
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, payload]);
}

/** Read one frame from `buffer`. Returns null when more bytes are needed. */
function readFrame(buffer) {
  if (buffer.length < 2) return null;
  const first = buffer[0];
  const second = buffer[1];
  const opcode = first & 0x0f;
  const masked = (second & 0x80) !== 0;
  let length = second & 0x7f;
  let offset = 2;

  if (length === 126) {
    if (buffer.length < 4) return null;
    length = buffer.readUInt16BE(2);
    offset = 4;
  } else if (length === 127) {
    if (buffer.length < 10) return null;
    const big = buffer.readBigUInt64BE(2);
    if (big > BigInt(MAX_FRAME_BYTES)) throw new Error('websocket frame too large');
    length = Number(big);
    offset = 10;
  }
  if (length > MAX_FRAME_BYTES) throw new Error('websocket frame too large');

  const maskSize = masked ? 4 : 0;
  if (buffer.length < offset + maskSize + length) return null;

  let payload = buffer.subarray(offset + maskSize, offset + maskSize + length);
  if (masked) {
    const mask = buffer.subarray(offset, offset + 4);
    const plain = Buffer.allocUnsafe(length);
    for (let i = 0; i < length; i += 1) plain[i] = payload[i] ^ mask[i & 3];
    payload = plain;
  }

  return { opcode, payload, size: offset + maskSize + length };
}
