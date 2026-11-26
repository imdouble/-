/* ============================================================
 * cdp.js —— 极简 CDP WebSocket 客户端（不引第三方依赖）
 * e2e.js（本地假站）和 live.js（真实站点）共用
 * ============================================================ */
'use strict';
const crypto = require('crypto');
const net = require('net');

function wsConnect(url) {
  return new Promise(function (resolve, reject) {
    const u = new URL(url);
    const key = crypto.randomBytes(16).toString('base64');
    const sock = net.connect(Number(u.port), u.hostname, function () {
      sock.write(
        'GET ' + u.pathname + u.search + ' HTTP/1.1\r\n' +
        'Host: ' + u.host + '\r\n' +
        'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
        'Sec-WebSocket-Key: ' + key + '\r\nSec-WebSocket-Version: 13\r\n\r\n'
      );
    });
    let buf = Buffer.alloc(0), handshaked = false;
    const pending = {};
    let nextId = 1;
    const events = [];

    function frameParse() {
      for (;;) {
        if (buf.length < 2) return;
        const b1 = buf[0], b2 = buf[1];
        const fin = (b1 & 0x80) !== 0, opcode = b1 & 0x0f;
        const masked = (b2 & 0x80) !== 0;
        let len = b2 & 0x7f, off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        let mask = null;
        if (masked) { if (buf.length < off + 4) return; mask = buf.slice(off, off + 4); off += 4; }
        if (buf.length < off + len) return;
        let payload = buf.slice(off, off + len);
        if (mask) {
          payload = Buffer.alloc(len);
          for (let i = 0; i < len; i++) payload[i] = buf[off + i] ^ mask[i % 4];
        }
        buf = buf.slice(off + len);
        if (opcode === 1 && fin) {
          let msg;
          try { msg = JSON.parse(payload.toString('utf8')); } catch (e) { continue; }
          if (msg.id && pending[msg.id]) {
            const p = pending[msg.id];
            delete pending[msg.id];
            msg.error ? p.reject(new Error(JSON.stringify(msg.error))) : p.resolve(msg.result);
          } else if (msg.method) {
            api.events.push(msg);   // console / exception 等事件
          }
        }
      }
    }

    sock.on('data', function (chunk) {
      if (!handshaked) {
        buf = Buffer.concat([buf, chunk]);
        const idx = buf.indexOf('\r\n\r\n');
        if (idx < 0) return;
        const head = buf.slice(0, idx).toString();
        if (!/101/.test(head)) return reject(new Error('握手失败: ' + head.split('\r\n')[0]));
        buf = buf.slice(idx + 4);
        handshaked = true;
        resolve(api);
        frameParse();     // 握手响应里可能已带了数据帧
        return;           // 必须 return：不能把已消费的握手字节再拼回去
      }
      buf = Buffer.concat([buf, chunk]);
      frameParse();
    });
    sock.on('error', reject);

    function send(str) {
      const payload = Buffer.from(str, 'utf8');
      const mask = crypto.randomBytes(4);
      const masked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i++) masked[i] = payload[i] ^ mask[i % 4];
      let header;
      if (payload.length < 126) header = Buffer.from([0x81, 0x80 | payload.length]);
      else if (payload.length < 65536) {
        header = Buffer.alloc(4); header[0] = 0x81; header[1] = 0xFE;
        header.writeUInt16BE(payload.length, 2);
      } else {
        header = Buffer.alloc(10); header[0] = 0x81; header[1] = 0xFF;
        header.writeBigUInt64BE(BigInt(payload.length), 2);
      }
      sock.write(Buffer.concat([header, mask, masked]));
    }

    const api = {
      events: events,
      send: function (method, params, sessionId) {
        const id = nextId++;
        const msg = { id: id, method: method, params: params || {} };
        if (sessionId) msg.sessionId = sessionId;
        send(JSON.stringify(msg));
        return new Promise(function (resolve, reject) {
          pending[id] = { resolve: resolve, reject: reject };
          setTimeout(function () {
            if (pending[id]) { delete pending[id]; reject(new Error('CDP 超时: ' + method)); }
          }, 20000);
        });
      },
      close: function () { sock.destroy(); }
    };
  });
}

module.exports = { wsConnect };
