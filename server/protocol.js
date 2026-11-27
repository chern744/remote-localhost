/**
 * Wire protocol shared by the Node host server and the Termux Python client.
 *
 * Every frame is: 1 byte type | 4 bytes channel (uint32 BE) | 4 bytes length (uint32 BE) | payload
 * JSON control frames use channel 0. Stream data uses the channel id the client
 * allocated for that local connection.
 */
export const PROTOCOL_VERSION = 1;

export const TYPE = Object.freeze({
  HELLO: 1, // client -> server  {protocol, token, device:{name, platform, version}}
  WELCOME: 2, // server -> client {ok, error?, routes, server, heartbeat}
  OPEN: 3, // client -> server  {host, port, name}
  DATA: 4, // both directions   raw bytes
  END: 5, // both directions   half-close (no more data from sender)
  RESET: 6, // both directions   abort this channel
  PING: 7, // both directions
  PONG: 8, // both directions
  ROUTES: 9, // server -> client {routes}
  STATUS: 10, // client -> server {listeners:{port:{ok,error}}}
});

export const HEADER_SIZE = 9;
export const MAX_PAYLOAD = 64 * 1024;

export function encodeFrame(type, channel = 0, payload = Buffer.alloc(0)) {
  if (!Buffer.isBuffer(payload)) payload = Buffer.from(payload);
  if (payload.length > MAX_PAYLOAD) {
    throw new Error(`payload too large (${payload.length} bytes)`);
  }
  const frame = Buffer.allocUnsafe(HEADER_SIZE + payload.length);
  frame.writeUInt8(type, 0);
  frame.writeUInt32BE(channel >>> 0, 1);
  frame.writeUInt32BE(payload.length, 5);
  payload.copy(frame, HEADER_SIZE);
  return frame;
}

export function encodeJson(type, channel = 0, value = {}) {
  return encodeFrame(type, channel, Buffer.from(JSON.stringify(value)));
}

export function parseJson(payload) {
  if (!payload.length) return {};
  try {
    return JSON.parse(payload.toString('utf8'));
  } catch {
    throw new Error('invalid JSON payload');
  }
}

/** Incremental frame parser. Feed it socket chunks, get back complete frames. */
export class FrameParser {
  #buffer = Buffer.alloc(0);

  push(chunk) {
    if (!chunk || chunk.length === 0) return [];
    this.#buffer = this.#buffer.length ? Buffer.concat([this.#buffer, chunk]) : chunk;

    const frames = [];
    while (this.#buffer.length >= HEADER_SIZE) {
      const type = this.#buffer.readUInt8(0);
      const channel = this.#buffer.readUInt32BE(1);
      const length = this.#buffer.readUInt32BE(5);
      if (length > MAX_PAYLOAD) {
        throw new Error(`frame payload too large (${length} bytes)`);
      }
      if (this.#buffer.length < HEADER_SIZE + length) break;
      frames.push({
        type,
        channel,
        payload: this.#buffer.subarray(HEADER_SIZE, HEADER_SIZE + length),
      });
      this.#buffer = this.#buffer.subarray(HEADER_SIZE + length);
    }
    if (this.#buffer.length === 0) this.#buffer = Buffer.alloc(0);
    return frames;
  }
}
