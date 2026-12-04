// Test-only UDP TURN subset. Every listener, relay allocation and permitted peer
// is IPv4 loopback. Not a substitute for coturn or a public TURN deployment.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createSocket } from 'node:dgram';

const host = '127.0.0.1';
const cookie = 0x2112a442;
const realm = 'multi-live-test';
const attr = {
  username: 0x0006, integrity: 0x0008, error: 0x0009, channel: 0x000c,
  lifetime: 0x000d, peer: 0x0012, data: 0x0013, realm: 0x0014, nonce: 0x0015,
  relay: 0x0016, transport: 0x0019, mapped: 0x0020,
};

function encode(type, value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
  const field = Buffer.alloc(4 + ((bytes.length + 3) & ~3));
  field.writeUInt16BE(type);
  field.writeUInt16BE(bytes.length, 2);
  bytes.copy(field, 4);
  return field;
}

function uint(value) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

function message(type, transaction, fields, key) {
  const payload = Buffer.concat(fields);
  const header = Buffer.alloc(20);
  header.writeUInt16BE(type);
  header.writeUInt16BE(payload.length + (key ? 24 : 0), 2);
  header.writeUInt32BE(cookie, 4);
  transaction.copy(header, 8);
  const body = Buffer.concat([header, payload]);
  return key ? Buffer.concat([body, encode(attr.integrity, createHmac('sha1', key).update(body).digest())]) : body;
}

function parse(bytes) {
  if (bytes.length < 20 || bytes.readUInt32BE(4) !== cookie || bytes.readUInt16BE(2) !== bytes.length - 20) return;
  const fields = [];
  for (let offset = 20; offset < bytes.length;) {
    if (offset + 4 > bytes.length) return;
    const size = bytes.readUInt16BE(offset + 2);
    const end = offset + 4 + size;
    if (end > bytes.length) return;
    fields.push({ type: bytes.readUInt16BE(offset), offset, value: bytes.subarray(offset + 4, end) });
    offset += 4 + ((size + 3) & ~3);
    if (offset > bytes.length) return;
  }
  return { type: bytes.readUInt16BE(), tx: bytes.subarray(8, 20), fields };
}

function xorAddress(port) {
  const bytes = Buffer.alloc(8);
  bytes[1] = 1;
  bytes.writeUInt16BE(port ^ (cookie >>> 16), 2);
  bytes.writeUInt32BE((0x7f000001 ^ cookie) >>> 0, 4);
  return bytes;
}

function peerPort(bytes) {
  if (bytes?.length !== 8 || bytes[1] !== 1 || bytes.readUInt32BE(4) !== ((0x7f000001 ^ cookie) >>> 0)) return;
  return bytes.readUInt16BE(2) ^ (cookie >>> 16);
}

function listen(socket) {
  return new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, host, () => {
      socket.removeListener('error', reject);
      socket.on('error', (error) => console.error('Loopback TURN UDP:', error.message));
      resolve(socket.address().port);
    });
  });
}

export async function startLoopbackTurn(secret) {
  const server = createSocket('udp4');
  const port = await listen(server);
  const nonce = randomBytes(16).toString('hex');
  const allocations = new Map();
  // Only forward between this fixture's own allocations, never arbitrary local ports.
  const relayPorts = new Set();
  const pending = new Set();
  let closed = false;
  let lossEnabled = false;
  let mediaPackets = 0;

  function forward(allocation, payload, peer) {
    // Keep STUN, DTLS and RTCP intact. Drop RTP on the actual UDP relay path.
    const rtp = payload.length >= 12 && (payload[0] & 0xc0) === 0x80 && (payload[1] < 192 || payload[1] > 223);
    if (lossEnabled && rtp && ++mediaPackets % 3 === 0) return;
    allocation.socket.send(payload, peer, host, () => {});
  }

  function send(data, clientPort) {
    if (!closed && clientPort) server.send(data, clientPort, host, () => {});
  }

  function remove(clientPort) {
    const allocation = allocations.get(clientPort);
    if (!allocation) return;
    clearTimeout(allocation.timer);
    allocation.socket.close();
    relayPorts.delete(allocation.relayPort);
    allocations.delete(clientPort);
  }

  server.on('message', async (bytes, client) => {
    if (client.address !== host || bytes.length < 4) return;
    const clientPort = client.port;
    let allocation = allocations.get(clientPort);
    const first = bytes.readUInt16BE();
    if (first >= 0x4000 && first <= 0x7fff) {
      const peer = allocation?.channels.get(first);
      const size = bytes.readUInt16BE(2);
      if (peer && relayPorts.has(peer) && size <= bytes.length - 4) forward(allocation, bytes.subarray(4, 4 + size), peer);
      return;
    }
    const request = parse(bytes);
    if (!request) return;
    const { type, tx, fields } = request;
    const get = (name) => fields.find((entry) => entry.type === attr[name])?.value;
    const peer = peerPort(get('peer'));
    if (type === 0x0001) {
      send(message(0x0101, tx, [encode(attr.mapped, xorAddress(clientPort))]), clientPort);
      return;
    }
    if (type === 0x0016) {
      const payload = get('data');
      if (peer && relayPorts.has(peer) && allocation?.permitted && payload) forward(allocation, payload, peer);
      return;
    }
    if (![0x0003, 0x0004, 0x0008, 0x0009].includes(type)) return;

    const fail = (code, reason, key, extra = []) => send(message(type | 0x0110, tx, [
      encode(attr.error, Buffer.concat([Buffer.from([0, 0, Math.floor(code / 100), code % 100]), Buffer.from(reason)])),
      ...extra,
    ], key), clientPort);
    const username = get('username')?.toString();
    const integrity = fields.find((entry) => entry.type === attr.integrity);
    if (!username || !integrity || get('realm')?.toString() !== realm || get('nonce')?.toString() !== nonce) {
      fail(401, 'Unauthorized', undefined, [encode(attr.realm, realm), encode(attr.nonce, nonce)]);
      return;
    }
    const expiration = Number(username.split(':')[0]);
    if (!Number.isSafeInteger(expiration) || expiration < Date.now() / 1000) return;
    const password = createHmac('sha1', secret).update(username).digest('base64');
    const key = createHash('md5').update(`${username}:${realm}:${password}`).digest();
    const signed = Buffer.from(bytes.subarray(0, integrity.offset));
    signed.writeUInt16BE(integrity.offset + 24 - 20, 2);
    const expected = createHmac('sha1', key).update(signed).digest();
    if (integrity.value.length !== expected.length || !timingSafeEqual(integrity.value, expected)) return;
    if (allocation && allocation.username !== username) return;

    const success = (values = []) => send(message(type | 0x0100, tx, values, key), clientPort);
    if (type === 0x0003) {
      if (get('transport')?.[0] !== 17) return fail(442, 'Unsupported Transport', key);
      if (!allocation) {
        if (pending.has(clientPort)) return;
        if (allocations.size + pending.size >= 48) return fail(486, 'Allocation Quota Reached', key);
        pending.add(clientPort);
        const socket = createSocket('udp4');
        try {
          const relayPort = await listen(socket);
          if (closed) { socket.close(); return; }
          allocation = { socket, relayPort, username, permitted: false, channels: new Map() };
          allocations.set(clientPort, allocation);
          relayPorts.add(relayPort);
          allocation.timer = setTimeout(() => remove(clientPort), 600_000).unref();
          socket.on('message', (payload, remote) => {
            if (remote.address !== host || !relayPorts.has(remote.port) || !allocation.permitted) return;
            const channel = Array.from(allocation.channels).find(([, entry]) => entry === remote.port)?.[0];
            if (channel) {
              const header = Buffer.alloc(4);
              header.writeUInt16BE(channel);
              header.writeUInt16BE(payload.length, 2);
              send(Buffer.concat([header, payload]), clientPort);
            } else {
              send(message(0x0017, randomBytes(12), [encode(attr.peer, xorAddress(remote.port)), encode(attr.data, payload)]), clientPort);
            }
          });
        } catch {
          return fail(508, 'Insufficient Capacity', key);
        } finally { pending.delete(clientPort); }
      }
      success([encode(attr.relay, xorAddress(allocation.relayPort)), encode(attr.mapped, xorAddress(clientPort)), encode(attr.lifetime, uint(600))]);
    } else if (!allocation) fail(437, 'Allocation Mismatch', key);
    else if (type === 0x0004) {
      const requested = get('lifetime');
      const lifetime = requested?.length === 4 ? Math.min(requested.readUInt32BE(), 600) : 600;
      if (lifetime === 0) remove(clientPort);
      else {
        clearTimeout(allocation.timer);
        allocation.timer = setTimeout(() => remove(clientPort), lifetime * 1000).unref();
      }
      success([encode(attr.lifetime, uint(lifetime))]);
    } else if (type === 0x0008) {
      if (!peer || fields.some((field) => field.type === attr.peer && !peerPort(field.value))) return fail(403, 'Forbidden', key);
      allocation.permitted = true;
      success();
    } else {
      const channel = get('channel');
      const number = channel?.length === 4 ? channel.readUInt16BE() : 0;
      if (!peer || number < 0x4000 || number > 0x7fff) return fail(400, 'Invalid Channel', key);
      allocation.permitted = true;
      allocation.channels.set(number, peer);
      success();
    }
  });

  return {
    url: `turn:${host}:${port}?transport=udp`,
    setMediaLoss(enabled) { lossEnabled = enabled; },
    close() {
      if (closed) return;
      closed = true;
      for (const clientPort of allocations.keys()) remove(clientPort);
      server.close();
    },
  };
}
