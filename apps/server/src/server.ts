import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import Fastify from 'fastify';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { RawData, WebSocket } from 'ws';
import { CHAT_HISTORY_LIMIT, clientMessage, createBody, joinBody } from '@multi-live/protocol';
import type { ChatMessage, IceServer, Member, Quality, QualityReason, RemoteControl, ServerMessage, Session, ShareTier } from '@multi-live/protocol';
import type { ServerConfig } from '#config';

const MAX_ROOMS = 256;
const MAX_MEMBERS = 8;
const MAX_STANDARD_SHARES = 4;
const MAX_WEBSOCKETS = 256;
const MAX_FRAME_BYTES = 128 * 1024;
const MAX_BUFFERED_BYTES = 512 * 1024;
const HELLO_TIMEOUT_MS = 5_000;
const HEARTBEAT_MS = 15_000;
const JOIN_TIMEOUT_MS = 60_000;
const RECONNECT_TIMEOUT_MS = 15_000;
const MESSAGE_WINDOW_MS = 10_000;
const MAX_MESSAGES_PER_WINDOW = 120;
const CHAT_INTERVAL_MS = 750;
const CONTROL_REQUEST_TTL_MS = 30_000;
const CONTROL_REQUEST_INTERVAL_MS = 2_000;

type Share = {
  id: string;
  tier: ShareTier;
  order: number;
  remoteControl?: RemoteControl;
  controlRequests?: Map<string, { id: string; connectionId: string; expires: number }>;
  subscriptions: Map<string, {
    requestId: number;
    response?: { quality: Quality | null; reason?: QualityReason };
  }>;
};

type RoomMember = {
  id: string;
  name: string;
  sessionToken: string;
  share: Share | null;
  connection?: { id: string; socket: WebSocket };
  expiry?: NodeJS.Timeout;
  lastChatAt?: number;
  lastControlAt?: number;
  nativeHost?: true;
  managedHostOnly?: boolean;
};

type Room = {
  id: string;
  inviteToken: string;
  version: number;
  lastShareOrder: number;
  chat: ChatMessage[];
  members: Map<string, RoomMember>;
};

function send(socket: WebSocket, message: ServerMessage) {
  if (socket.readyState !== socket.OPEN) return;
  const payload = JSON.stringify(message);
  if (socket.bufferedAmount + Buffer.byteLength(payload) > MAX_BUFFERED_BYTES) {
    socket.terminate();
    return;
  }
  socket.send(payload, (error) => {
    if (error) socket.terminate();
  });
}

function decodeMessage(data: RawData, isBinary: boolean) {
  if (isBinary) return;
  try {
    const parsed = clientMessage.safeParse(JSON.parse(data.toString()));
    if (parsed.success) return parsed.data;
  } catch {
    // Untrusted input is rejected without logging its contents.
  }
}

function membersOf(room: Room): Member[] {
  return Array.from(room.members.values(), (member) => ({
    id: member.id,
    name: member.name,
    online: member.connection !== undefined,
    sharing: member.share !== null,
    shareId: member.share?.id ?? null,
    shareTier: member.share?.tier ?? null,
    shareOrder: member.share?.order ?? null,
    connectionId: member.connection?.id ?? null,
    ...(member.nativeHost && { nativeHost: true as const }),
    ...(member.share?.remoteControl && { remoteControl: member.share.remoteControl }),
  }));
}

function broadcastMembers(room: Room, welcome?: { socket: WebSocket; iceServers: IceServer[]; tunnelMinutes?: number }) {
  const version = ++room.version;
  const members = membersOf(room);
  const message: ServerMessage = { type: 'members', version, members };
  if (welcome) {
    send(welcome.socket, { type: 'welcome', version, members, iceServers: welcome.iceServers, chat: room.chat, tunnelMinutes: welcome.tunnelMinutes });
  }
  for (const { connection } of room.members.values()) {
    if (connection) send(connection.socket, message);
  }
}

function stopSharing(room: Room, member: RoomMember) {
  const stoppedShare = member.share;
  member.share = null;
  if (stoppedShare?.tier !== 'standard') return;

  // Ending one standard share frees one seat. Keep the promoted share's identity and subscriptions.
  let earliest: Share | undefined;
  for (const { share } of room.members.values()) {
    if (share?.tier === 'overflow' && (!earliest || share.order < earliest.order)) earliest = share;
  }
  if (earliest) earliest.tier = 'standard';
}

function clearMemberActivity(room: Room, member: RoomMember) {
  stopSharing(room, member);
  for (const publisher of room.members.values()) {
    publisher.share?.subscriptions.delete(member.id);
    publisher.share?.controlRequests?.delete(member.id);
  }
}

function matchesToken(provided: string, expected: string): boolean {
  const token = Buffer.from(provided);
  const secret = Buffer.from(expected);
  return token.length === secret.length && timingSafeEqual(token, secret);
}

export async function buildServer(config: ServerConfig, staticRoot?: string, healthProof?: string) {
  const app = Fastify({ bodyLimit: 4096, requestTimeout: 15_000, logger: false });
  app.server.maxConnections = 512;
  app.server.headersTimeout = 10_000;
  await app.register(fastifyWebsocket, {
    options: { maxPayload: MAX_FRAME_BYTES, perMessageDeflate: false },
  });

  const rooms = new Map<string, Room>();
  const sockets = new Map<WebSocket, boolean>();
  let tunnelMinutes: number | undefined;
  function warnTunnelExpiration(minutes: number) {
    tunnelMinutes = minutes;
    for (const room of rooms.values()) {
      for (const member of room.members.values()) {
        if (member.connection) send(member.connection.socket, { type: 'tunnel_expiring', minutes });
      }
    }
  }

  function allowedOrigin(request: FastifyRequest) {
    const { origin, host } = request.headers;
    return origin !== undefined && config.allowsOrigin(origin, `${request.protocol}://${host}`);
  }

  function removeMember(room: Room, member: RoomMember) {
    clearTimeout(member.expiry);
    member.connection = undefined;
    clearMemberActivity(room, member);
    room.members.delete(member.id);
    if (room.members.size === 0) rooms.delete(room.id);
    else broadcastMembers(room);
  }

  function reserveMember(room: Room, member: RoomMember, duration: number) {
    member.expiry = setTimeout(() => removeMember(room, member), duration).unref();
  }

  function addMember(room: Room, name: string, nativeHost?: true, managedHostOnly = false): Session {
    const member: RoomMember = {
      id: randomUUID(),
      name,
      sessionToken: randomBytes(32).toString('base64url'),
      share: null,
      nativeHost,
      managedHostOnly,
    };
    room.members.set(member.id, member);
    reserveMember(room, member, JOIN_TIMEOUT_MS);
    broadcastMembers(room);
    return { roomId: room.id, memberId: member.id, sessionToken: member.sessionToken };
  }

  app.setErrorHandler((error, _request, reply) => {
    const status = typeof error === 'object' && error !== null && 'statusCode' in error
      ? error.statusCode : undefined;
    if (status === 413) return reply.code(status).send({ message: 'Request body is too large.' });
    if (typeof status === 'number' && status >= 400 && status < 500) {
      return reply.code(status).send({ message: 'Invalid request.' });
    }
    return reply.code(500).send({ message: 'Internal server error.' });
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ message: 'Not found.' }));

  const postOptions = {
    async onRequest(request: FastifyRequest, reply: FastifyReply) {
      if (request.headers.origin !== undefined && !allowedOrigin(request)) {
        return reply.code(403).send({ message: 'Origin is not allowed.' });
      }
    },
  };

  app.get('/api/health', async (_request, reply) => {
    if (healthProof) reply.header('X-MultiLive-Health', healthProof).header('Cache-Control', 'no-store');
    return { ok: true };
  });

  function createRoom(name: string, nativeHost?: true, managedHostOnly = false) {
    if (rooms.size >= MAX_ROOMS) return;
    const room: Room = {
      id: randomUUID(),
      inviteToken: randomBytes(32).toString('base64url'),
      version: 0,
      lastShareOrder: 0,
      chat: [],
      members: new Map(),
    };
    rooms.set(room.id, room);
    return { ...addMember(room, name, nativeHost, managedHostOnly), inviteToken: room.inviteToken };
  }

  app.post('/api/rooms', postOptions, async (request, reply) => {
    const parsed = createBody.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ message: 'Invalid room creation request.' });
    const session = createRoom(parsed.data.name);
    if (!session) return reply.code(503).send({ message: 'Too many active rooms.' });
    return reply.code(201).header('Cache-Control', 'no-store').send(session);
  });

  app.post<{ Params: { roomId: string } }>('/api/rooms/:roomId/join', postOptions, async (request, reply) => {
    const parsed = joinBody.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ message: 'Invalid room join request.' });
    const room = rooms.get(request.params.roomId);
    if (!room) return reply.code(404).send({ message: 'Room not found.' });
    if (!matchesToken(parsed.data.inviteToken, room.inviteToken)) {
      return reply.code(403).send({ message: 'Invalid invitation.' });
    }
    if (parsed.data.nativeHost && !config.remoteControl) {
      return reply.code(403).send({ message: 'Native remote control is disabled on this server.' });
    }
    if (room.members.size >= MAX_MEMBERS) return reply.code(409).send({ message: 'Room is full.' });
    const session = addMember(room, parsed.data.name, parsed.data.nativeHost);
    return reply.code(200).header('Cache-Control', 'no-store').send(session);
  });

  app.get('/api/signal', {
    websocket: true,
    async onRequest(request, reply) {
      if (!allowedOrigin(request) && !config.isManagedHostOrigin?.(request.headers.origin ?? '')) {
        return reply.code(403).send({ message: 'Origin is not allowed.' });
      }
      if (app.websocketServer.clients.size >= MAX_WEBSOCKETS) {
        return reply.code(503).send({ message: 'Too many signaling connections.' });
      }
    },
  }, (socket, request) => {
    // An SSH tunnel also connects from loopback. Only a reserved Host session
    // may use this Origin, and it still has to prove its session token.
    const managedHostOrigin = config.isManagedHostOrigin?.(request.headers.origin ?? '') === true;
    socket.on('error', () => socket.terminate());
    if (app.websocketServer.clients.size > MAX_WEBSOCKETS) {
      socket.terminate();
      return;
    }
    sockets.set(socket, true);
    let session: { room: Room; member: RoomMember } | undefined;
    let rejected = false;
    let count = 0;
    let windowStart = performance.now();
    const helloTimer = setTimeout(() => socket.terminate(), HELLO_TIMEOUT_MS).unref();

    function reject(code: string, message: string) {
      rejected = true;
      send(socket, { type: 'error', code, message });
      socket.close(1008, code);
    }

    socket.on('pong', () => sockets.set(socket, true));
    socket.on('close', () => {
      clearTimeout(helloTimer);
      sockets.delete(socket);
      if (!session) return;
      const { room, member } = session;
      if (member.connection?.socket !== socket) return;
      member.connection = undefined;
      clearMemberActivity(room, member);
      reserveMember(room, member, RECONNECT_TIMEOUT_MS);
      broadcastMembers(room);
    });

    socket.on('message', (data, isBinary) => {
      if (rejected) return;
      const now = performance.now();
      if (now - windowStart >= MESSAGE_WINDOW_MS) {
        windowStart = now;
        count = 0;
      }
      if (++count > MAX_MESSAGES_PER_WINDOW) {
        reject('rate_limited', 'Too many signaling messages.');
        return;
      }
      const message = decodeMessage(data, isBinary);
      if (!message) {
        reject('invalid_message', 'Invalid signaling message.');
        return;
      }

      if (!session) {
        if (message.type !== 'hello') {
          reject('hello_required', 'Send hello as the first message.');
          return;
        }
        const room = rooms.get(message.roomId);
        const member = room && Array.from(room.members.values()).find((entry) =>
          matchesToken(message.sessionToken, entry.sessionToken));
        if (!room || !member || Boolean(member.managedHostOnly) !== managedHostOrigin) {
          reject('invalid_session', 'Invalid room session.');
          return;
        }

        clearTimeout(helloTimer);
        clearTimeout(member.expiry);
        member.expiry = undefined;
        const previous = member.connection?.socket;
        clearMemberActivity(room, member);
        member.connection = { id: randomUUID(), socket };
        session = { room, member };
        previous?.close(4001, 'Session replaced');
        broadcastMembers(room, { socket, iceServers: config.iceServers(member.id), tunnelMinutes });
        return;
      }

      const { room, member } = session;
      const connection = member.connection;
      if (connection?.socket !== socket) return;
      switch (message.type) {
        case 'hello':
          reject('already_authenticated', 'This connection already has a room session.');
          break;
        case 'chat': {
          if (member.lastChatAt !== undefined && now - member.lastChatAt < CHAT_INTERVAL_MS) {
            send(socket, { type: 'chat_error', message: '发送过快，请稍后再试。' });
            break;
          }
          member.lastChatAt = now;
          const entry: ChatMessage = { id: randomUUID(), author: { id: member.id, name: member.name }, text: message.text, sentAt: Date.now() };
          room.chat.push(entry);
          if (room.chat.length > CHAT_HISTORY_LIMIT) room.chat.shift();
          for (const { connection } of room.members.values()) {
            if (connection) send(connection.socket, { type: 'chat', message: entry });
          }
          break;
        }
        case 'sharing': {
          if (message.sharing === (member.share !== null)) break;
          if (message.sharing) {
            const standardShares = Array.from(room.members.values()).filter(({ share }) => share?.tier === 'standard').length;
            const tier = standardShares < MAX_STANDARD_SHARES ? 'standard' : 'overflow';
            if (tier === 'overflow' && message.confirmedOverflow !== true) {
              send(socket, { type: 'error', code: 'share_confirmation_required', message: '当前已有 4 路标准共享，请确认后开始超额共享。' });
              break;
            }
            member.share = { id: randomUUID(), tier, order: ++room.lastShareOrder, subscriptions: new Map() };
          } else {
            stopSharing(room, member);
          }
          broadcastMembers(room);
          break;
        }
        case 'control_state': {
          const share = member.share;
          if (!config.remoteControl || !member.nativeHost || !share || share.id !== message.shareId) break;
          const { sourceId, status } = message;
          if (share.remoteControl?.sourceId !== sourceId || status === 'disabled') share.controlRequests?.clear();
          if (share.remoteControl?.sourceId === sourceId && share.remoteControl.status === status) break;
          share.remoteControl = { sourceId, status };
          broadcastMembers(room);
          break;
        }
        case 'control_request':
        case 'control_cancel':
        case 'control_result': {
          if (!config.remoteControl) break;
          const { type, shareId, sourceId, requestId } = message;
          const range = { shareId, sourceId, requestId };
          const target = room.members.get(message.to);
          const dest = target?.connection;
          const source = { from: member.id, fromConnectionId: connection.id };
          const share = type === 'control_result' ? member.share : target?.share;
          const host = type === 'control_result' ? member : target;
          const valid = target && target !== member && dest?.id === message.toConnectionId && dest.socket.readyState === dest.socket.OPEN &&
            share?.id === shareId && share.remoteControl?.sourceId === sourceId && host?.nativeHost;
          if (!valid || !share || !dest || !target) {
            if (type === 'control_request') send(socket, { type: 'control_result', ...range, from: message.to,
              fromConnectionId: message.toConnectionId, status: 'unavailable' });
            break;
          }
          const requests = share.controlRequests ??= new Map();
          if (type === 'control_request') {
            const previous = requests.get(member.id);
            if (share.remoteControl?.status !== 'available' || (previous && now < previous.expires) ||
                (member.lastControlAt !== undefined && now - member.lastControlAt < CONTROL_REQUEST_INTERVAL_MS)) {
              send(socket, { type: 'control_result', ...range, from: target.id, fromConnectionId: dest.id, status: 'unavailable' });
              break;
            }
            member.lastControlAt = now;
            requests.set(member.id, { id: requestId, connectionId: connection.id, expires: now + CONTROL_REQUEST_TTL_MS });
            send(dest.socket, { type, ...source, ...range });
          } else if (type === 'control_cancel') {
            const previous = requests.get(member.id);
            if (previous?.id === requestId && previous.connectionId === connection.id) requests.delete(member.id);
            send(dest.socket, { type, ...source, ...range });
          } else {
            const pending = requests.get(target.id);
            if (message.status !== 'ended' && (pending?.id !== requestId || pending.connectionId !== dest.id || now >= pending.expires)) break;
            if (pending?.id === requestId) requests.delete(target.id);
            send(dest.socket, { type, ...source, ...range, status: message.status });
          }
          break;
        }
        case 'signal':
        case 'subscribe':
        case 'subscription': {
          const target = room.members.get(message.to);
          const targetConnection = target?.connection;
          if (!target || target === member || !targetConnection || targetConnection.id !== message.toConnectionId ||
              targetConnection.socket.readyState !== targetConnection.socket.OPEN) break;

          const source = { from: member.id, fromConnectionId: connection.id };
          if (message.type === 'signal') {
            send(targetConnection.socket, { type: 'signal', ...source, signal: message.signal });
            break;
          }

          const { type, shareId, requestId } = message;
          if (type === 'subscribe') {
            const share = target.share;
            if (share?.id !== shareId) break;
            const latest = share.subscriptions.get(member.id);
            if (latest && requestId <= latest.requestId) break;
            share.subscriptions.set(member.id, { requestId });
            send(targetConnection.socket, { type, ...source, shareId, requestId, quality: message.quality });
          } else {
            const share = member.share;
            if (share?.id !== shareId) break;
            const latest = share.subscriptions.get(target.id);
            if (latest?.requestId !== requestId) break;
            const { quality, reason } = message;
            const previous = latest.response;
            if (previous && previous.quality === quality && previous.reason === reason) break;
            latest.response = { quality, reason };
            send(targetConnection.socket, { type, ...source, shareId, requestId, quality, reason });
          }
          break;
        }
        case 'leave':
          removeMember(room, member);
          socket.close(1000, 'Left room');
          break;
      }
    });
  });

  const heartbeat = setInterval(() => {
    for (const [socket, alive] of sockets) {
      if (!alive) socket.terminate();
      else if (socket.readyState === socket.OPEN) {
        sockets.set(socket, false);
        socket.ping();
      }
    }
  }, HEARTBEAT_MS).unref();
  app.addHook('onClose', async () => {
    clearInterval(heartbeat);
    for (const room of rooms.values()) {
      for (const member of room.members.values()) clearTimeout(member.expiry);
    }
  });

  if (staticRoot) await app.register(fastifyStatic, { root: staticRoot });
  return { app, warnTunnelExpiration, createNativeRoom(name: string) {
    const parsed = createBody.safeParse({ name });
    return config.remoteControl && parsed.success ? createRoom(parsed.data.name, true, config.isManagedHostOrigin !== undefined) : undefined;
  } };
}
