/**
 * cdp-client.cjs — Zero-dependency Chrome DevTools Protocol client
 *
 * Connects to external Node.js processes via CDP WebSocket.
 * Uses only node:http, node:crypto, node:net — no ws package.
 *
 * Why not node:inspector? inspector.Session only works for the CURRENT process.
 * We need to connect to EXTERNAL processes (user's app, Gemini CLI itself),
 * which requires CDP over WebSocket.
 *
 * Note: node --inspect uses TCP on ALL platforms (Windows, macOS, Linux).
 * Named pipes are only used for the internal IPC channel (process.send()),
 * not for the inspector WebSocket. TCP-based inspect works identically on Windows.
 */

'use strict';

const http = require('node:http');
const crypto = require('node:crypto');

class CDPClient {
  constructor() {
    this._socket = null;
    this._buf = Buffer.alloc(0);
    this._nextId = 1;
    this._pending = new Map();   // id → {resolve, reject}
    this._listeners = new Map(); // method → [callback, ...]
    this._fragments = [];        // for fragmented WebSocket frames
  }

  /**
   * Discover debugger WebSocket URL from /json endpoint
   */
  static discover(port = 9229) {
    return new Promise((resolve, reject) => {
      const req = http.get(`http://127.0.0.1:${port}/json`, (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          try {
            const targets = JSON.parse(data);
            if (!targets.length) {
              reject(new Error('No debuggable targets found on port ' + port));
              return;
            }
            resolve(targets[0]);
          } catch (e) {
            reject(new Error('Invalid JSON from /json endpoint: ' + e.message));
          }
        });
      });
      req.on('error', (err) => {
        if (err.code === 'ECONNREFUSED') {
          reject(new Error(
            'No inspect target on port ' + port + '. ' +
            'Start with: node --inspect=' + port + ' app.js'
          ));
        } else {
          reject(new Error('Discovery failed: ' + err.message));
        }
      });
      req.setTimeout(5000, () => {
        req.destroy();
        reject(new Error('Discovery timed out after 5s on port ' + port));
      });
    });
  }

  /**
   * Connect to a WebSocket debugger URL via HTTP upgrade
   */
  connect(wsUrl) {
    return new Promise((resolve, reject) => {
      const parsed = new URL(wsUrl);
      const key = crypto.randomBytes(16).toString('base64');

      const req = http.request({
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname + parsed.search,
        headers: {
          'Connection': 'Upgrade',
          'Upgrade': 'websocket',
          'Sec-WebSocket-Version': '13',
          'Sec-WebSocket-Key': key,
        },
      });

      const timeout = setTimeout(() => {
        req.destroy();
        reject(new Error('WebSocket upgrade timed out after 5s'));
      }, 5000);

      req.on('upgrade', (_res, socket) => {
        clearTimeout(timeout);
        this._socket = socket;
        socket.on('data', (chunk) => this._onData(chunk));
        socket.on('error', (err) => this._onError(err));
        socket.on('close', () => this._onClose());
        resolve();
      });

      req.on('error', (err) => {
        clearTimeout(timeout);
        if (err.code === 'ECONNREFUSED') {
          reject(new Error(
            'No inspect target on port ' + parsed.port + '. ' +
            'Start with: node --inspect=' + parsed.port + ' app.js'
          ));
        } else {
          reject(new Error('Connection failed: ' + err.message));
        }
      });

      req.end();
    });
  }

  /**
   * WebSocket frame parser (RFC 6455)
   * Server→client frames are unmasked. Handles text frames + control frames.
   */
  _onData(chunk) {
    this._buf = Buffer.concat([this._buf, chunk]);

    while (this._buf.length >= 2) {
      const b0 = this._buf[0];
      const b1 = this._buf[1];
      const fin = (b0 >> 7) & 1;
      const opcode = b0 & 0x0F;
      let payloadLen = b1 & 0x7F;
      let headerLen = 2;

      if (payloadLen === 126) {
        if (this._buf.length < 4) return;
        payloadLen = this._buf.readUInt16BE(2);
        headerLen = 4;
      } else if (payloadLen === 127) {
        if (this._buf.length < 10) return;
        // Read as two 32-bit values to avoid BigInt for portability
        const hi = this._buf.readUInt32BE(2);
        const lo = this._buf.readUInt32BE(6);
        payloadLen = hi * 0x100000000 + lo;
        headerLen = 10;
      }

      const totalLen = headerLen + payloadLen;
      if (this._buf.length < totalLen) return;

      const payload = this._buf.subarray(headerLen, totalLen);
      this._buf = this._buf.subarray(totalLen);

      if (opcode === 0x1) {
        // Text frame
        if (fin) {
          if (this._fragments.length > 0) {
            this._fragments.push(payload);
            const full = Buffer.concat(this._fragments).toString('utf8');
            this._fragments = [];
            this._onMessage(full);
          } else {
            this._onMessage(payload.toString('utf8'));
          }
        } else {
          this._fragments.push(payload);
        }
      } else if (opcode === 0x0) {
        // Continuation frame
        this._fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(this._fragments).toString('utf8');
          this._fragments = [];
          this._onMessage(full);
        }
      } else if (opcode === 0x8) {
        // Close frame
        this.disconnect();
      } else if (opcode === 0x9) {
        // Ping → send pong
        this._sendFrame(0xA, payload);
      }
      // 0xA (pong) — ignore
    }
  }

  /**
   * Build and send a masked client→server WebSocket frame
   */
  _sendFrame(opcode, payload) {
    if (!this._socket || this._socket.destroyed) return;

    const data = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
    const mask = crypto.randomBytes(4);
    let header;

    if (data.length < 126) {
      header = Buffer.alloc(2);
      header[0] = 0x80 | opcode; // FIN + opcode
      header[1] = 0x80 | data.length; // MASK + length
    } else if (data.length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(data.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 127;
      const hi = Math.floor(data.length / 0x100000000);
      const lo = data.length % 0x100000000;
      header.writeUInt32BE(hi, 2);
      header.writeUInt32BE(lo, 6);
    }

    const masked = Buffer.alloc(data.length);
    for (let i = 0; i < data.length; i++) {
      masked[i] = data[i] ^ mask[i & 3];
    }

    this._socket.write(Buffer.concat([header, mask, masked]));
  }

  /**
   * Route incoming CDP messages to pending promises or event listeners
   */
  _onMessage(text) {
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return; // malformed message, skip
    }

    if ('id' in msg) {
      // Response to a request
      const pending = this._pending.get(msg.id);
      if (pending) {
        this._pending.delete(msg.id);
        if (msg.error) {
          pending.reject(new Error(msg.error.message || 'CDP error'));
        } else {
          pending.resolve(msg.result);
        }
      }
    } else if (msg.method) {
      // CDP event
      const handlers = this._listeners.get(msg.method);
      if (handlers) {
        for (const fn of handlers) fn(msg.params);
      }
    }
  }

  _onError(err) {
    // Reject all pending requests
    for (const [, p] of this._pending) {
      p.reject(new Error('Socket error: ' + err.message));
    }
    this._pending.clear();
  }

  _onClose() {
    for (const [, p] of this._pending) {
      p.reject(new Error('Socket closed'));
    }
    this._pending.clear();
  }

  /**
   * Send a CDP command, returns Promise<result>
   */
  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = this._nextId++;
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`CDP request '${method}' timed out after 30s`));
      }, 30000);

      this._pending.set(id, {
        resolve: (result) => { clearTimeout(timer); resolve(result); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });

      this._sendFrame(0x1, JSON.stringify({ id, method, params }));
    });
  }

  /**
   * Register a CDP event listener
   */
  on(method, callback) {
    if (!this._listeners.has(method)) {
      this._listeners.set(method, []);
    }
    this._listeners.get(method).push(callback);
  }

  /**
   * Clean disconnect — send close frame, destroy socket
   */
  disconnect() {
    if (this._socket && !this._socket.destroyed) {
      this._sendFrame(0x8, Buffer.alloc(0));
      this._socket.destroy();
    }
    this._socket = null;
    for (const [, p] of this._pending) {
      p.reject(new Error('Disconnected'));
    }
    this._pending.clear();
    this._listeners.clear();
  }
}

module.exports = CDPClient;
