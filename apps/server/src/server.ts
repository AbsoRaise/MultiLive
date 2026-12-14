import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import Fastify from 'fastify';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { RawData, WebSocket } from 'ws';
import { CHAT_HISTORY_LIMIT, clientMessage, createBody, joinBody } from '@multi-live/protocol';
import type { ChatMessage, IceServer, Member, NativeStatus, Quality, QualityReason, RemoteControl, ServerMessage, Session, ShareTier } from '@multi-live/protocol';
import type { ServerConfig } from '#config';
import { MissingLinkedTokenError, type LocalOperator } from './local-operator.ts';
import { parseMediaSettings, type MediaSettings } from './local-media-settings.ts';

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
const ADMIN_FALLBACK_TTL_MS = 60_000;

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

type Connection = { id: string; socket: WebSocket };
type OperatorRequest = { requestId: string; memberId: string; connectionId: string; name: string; expires: number };
type NativePublication = {
  administrator?: true;
  awaitingPermissionMode?: true;
  sessionToken: string;
  abort: AbortController;
  connection?: Connection;
  pending?: OperatorRequest;
  controller?: OperatorRequest;
  requestTimer?: NodeJS.Timeout;
};

type RoomMember = {
  id: string;
  name: string;
  sessionToken: string;
  share: Share | null;
  connection?: Connection;
  native?: NativePublication;
  adminFallback?: { id: string; connectionId: string; expires: number; timer: NodeJS.Timeout };
  expiry?: NodeJS.Timeout;
  lastChatAt?: number;
  lastControlAt?: number;
  nativeHost?: true;
  roomOwner?: true;
};

type Room = {
  id: string;
  inviteToken: string;
  version: number;
  lastShareOrder: number;
  chat: ChatMessage[];
  members: Map<string, RoomMember>;
  stunUrls: string[];
  turnUrls: string[];
  turnSecret?: string;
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
    ...(member.roomOwner && { roomOwner: true as const }),
    ...((member.nativeHost || (member.native && member.share)) && { nativeHost: true as const }),
    ...(member.native?.connection && { nativeConnectionId: member.native.connection.id }),
    ...(member.share?.remoteControl && { remoteControl: member.share.remoteControl }),
  }));
}

function broadcastMembers(room: Room, welcome?: { socket: WebSocket; iceServers: IceServer[]; tunnelMinutes?: number; nativeAvailable?: true }) {
  const version = ++room.version;
  const members = membersOf(room);
  const message: ServerMessage = { type: 'members', version, members };
  if (welcome) {
    send(welcome.socket, { type: 'welcome', version, members, iceServers: welcome.iceServers, chat: room.chat,
      tunnelMinutes: welcome.tunnelMinutes, nativeAvailable: welcome.nativeAvailable });
  }
  for (const { connection, native } of room.members.values()) {
    if (connection) send(connection.socket, message);
    if (native?.connection) send(native.connection.socket, message);
  }
}

function shareConnection(member: RoomMember | undefined) {
  return member?.native ? member.native.connection : member?.connection;
}

function findConnection(member: RoomMember | undefined, id: string) {
  if (member?.connection?.id === id) return member.connection;
  if (member?.native?.connection?.id === id) return member.native.connection;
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

export async function buildServer(config: ServerConfig, staticRoot?: string, healthProof?: string, operator?: LocalOperator,
  mediaSettings?: { load(): Promise<MediaSettings>; save(settings: MediaSettings): Promise<void>; parse?(value: unknown): MediaSettings | undefined }) {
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

  let activeRunner: Promise<void> | undefined;

  function privateOrigin(request: FastifyRequest) {
    return operator?.isPrivate(request.raw) === true && request.headers.origin === operator.signalOrigin();
  }

  function allowedOrigin(request: FastifyRequest) {
    const { origin, host } = request.headers;
    return privateOrigin(request) || (origin !== undefined && config.allowsOrigin(origin, `${request.protocol}://${host}`));
  }

  function sendNativeState(member: RoomMember, error?: string) {
    if (!member.connection) return;
    const native = member.native;
    const message: NativeStatus = { type: 'native_status',
      phase: native ? (member.share && !native.awaitingPermissionMode ? 'sharing' : 'starting') : 'idle' };
    if (native?.pending) message.request = { requestId: native.pending.requestId, name: native.pending.name };
    if (native?.controller) message.controller = native.controller.name;
    if (native?.administrator) message.administrator = true;
    if (member.adminFallback && performance.now() < member.adminFallback.expires) message.adminFallbackId = member.adminFallback.id;
    if (error) message.error = error;
    send(member.connection.socket, message);
  }

  function clearPending(native: NativePublication) {
    clearTimeout(native.requestTimer);
    native.requestTimer = undefined;
    native.pending = undefined;
  }

  function clearAdminFallback(member: RoomMember) {
    clearTimeout(member.adminFallback?.timer);
    member.adminFallback = undefined;
  }

  function stopNative(room: Room, member: RoomMember, error?: string) {
    const native = member.native;
    const hadFallback = Boolean(member.adminFallback);
    clearAdminFallback(member);
    if (!native) {
      if (hadFallback) sendNativeState(member, error);
      return;
    }
    member.native = undefined;
    clearPending(native);
    native.abort.abort();
    native.connection?.socket.close(1000, 'Native source stopped');
    stopSharing(room, member);
    broadcastMembers(room);
    sendNativeState(member, error);
  }

  function startNative(room: Room, member: RoomMember, adminFallbackId?: string) {
    const connection = member.connection;
    if (!operator || !connection) return;
    const fallback = member.adminFallback;
    const allowAdminFallback = operator.allowAdminFallback && fallback && adminFallbackId === fallback.id &&
      connection.id === fallback.connectionId && performance.now() < fallback.expires ? true : undefined;
    clearAdminFallback(member);
    if (adminFallbackId && !allowAdminFallback) {
      sendNativeState(member, '管理员共享确认已失效。请重新选择本机主屏。');
      return;
    }
    if (activeRunner || member.share || member.native) {
      sendNativeState(member, '本机主屏尚不可用，请先停止当前共享后重试。');
      return;
    }
    if (Array.from(room.members.values()).filter(({ share }) => share?.tier === 'standard').length >= MAX_STANDARD_SHARES) {
      sendNativeState(member, '已有 4 路标准共享。请等一路结束后再共享本机主屏。');
      return;
    }
    const native: NativePublication = { sessionToken: randomBytes(32).toString('base64url'), abort: new AbortController(),
      awaitingPermissionMode: allowAdminFallback };
    member.native = native;
    sendNativeState(member);
    const timeout = setTimeout(() => {
      if (member.native === native && (!member.share || native.awaitingPermissionMode)) {
        stopNative(room, member, '本机主屏启动超时，请检查 Windows Host 和 FFmpeg。');
      }
    }, 25_000).unref();
    activeRunner = Promise.resolve().then(() => operator.runHost({
      signalOrigin: operator.signalOrigin(),
      session: { roomId: room.id, memberId: member.id, sessionToken: native.sessionToken },
      attached: true, allowAdminFallback, signal: native.abort.signal, ready(administrator) {
        if (member.native !== native) return;
        clearTimeout(timeout);
        if (administrator && !allowAdminFallback) {
          stopNative(room, member, '未确认管理员共享，已停止。');
          return;
        }
        native.administrator = administrator;
        if (native.awaitingPermissionMode) {
          native.awaitingPermissionMode = undefined;
          sendNativeState(member);
        }
      },
    })).then(
      () => { if (member.native === native) stopNative(room, member); },
      (error: unknown) => {
        if (member.native !== native) return;
        if (error instanceof MissingLinkedTokenError && !native.connection && member.connection === connection) {
          if (operator.allowAdminFallback && !allowAdminFallback) {
            stopNative(room, member);
            const id = randomUUID();
            const timer = setTimeout(() => {
              if (member.adminFallback?.id !== id) return;
              clearAdminFallback(member);
              sendNativeState(member, '管理员共享确认已过期。请重新选择本机主屏。');
            }, ADMIN_FALLBACK_TTL_MS).unref();
            member.adminFallback = { id, connectionId: connection.id, expires: performance.now() + ADMIN_FALLBACK_TTL_MS, timer };
            sendNativeState(member);
          } else {
            const reason = operator.allowAdminFallback ? '管理员共享未能启动，请查看启动终端。' : '当前模式不支持管理员回退，请从普通桌面启动。';
            stopNative(room, member, `Windows 未提供普通权限关联令牌。${reason}`);
          }
          return;
        }
        stopNative(room, member, 'Windows Host 已退出，请查看启动终端。');
      },
    ).finally(() => {
      clearTimeout(timeout);
      activeRunner = undefined;
    });
  }

  function endMemberActivity(room: Room, member: RoomMember) {
    stopNative(room, member);
    for (const publisher of room.members.values()) {
      const native = publisher.native;
      if (!native) continue;
      const pending = native.pending?.memberId === member.id;
      const controlling = native.controller?.memberId === member.id;
      if (pending) clearPending(native);
      if (controlling) native.controller = undefined;
      if (pending || controlling) sendNativeState(publisher);
    }
    clearMemberActivity(room, member);
  }

  function removeMember(room: Room, member: RoomMember) {
    clearTimeout(member.expiry);
    member.connection = undefined;
    endMemberActivity(room, member);
    room.members.delete(member.id);
    if (room.members.size === 0) rooms.delete(room.id);
    else broadcastMembers(room);
  }

  function reserveMember(room: Room, member: RoomMember, duration: number) {
    member.expiry = setTimeout(() => removeMember(room, member), duration).unref();
  }

  function addMember(room: Room, name: string, flags: Pick<RoomMember, 'nativeHost' | 'roomOwner'> = {}): Session {
    const member: RoomMember = {
      id: randomUUID(),
      name,
      sessionToken: randomBytes(32).toString('base64url'),
      share: null,
      ...flags,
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

  if (operator) app.post<{ Body: { token?: unknown } }>('/api/local-access', async (request, reply) => {
    if (!privateOrigin(request)) return reply.code(404).send({ message: 'Not found.' });
    const token = request.body?.token;
    const access = typeof token === 'string' && token.length === 43 ? operator.exchange(token) : undefined;
    if (!access) return reply.code(403).send({ message: '本机页面入口已失效。' });
    return reply.header('Cache-Control', 'no-store').send(access);
  });

  if (operator && mediaSettings) {
    const options = {
      async onRequest(request: FastifyRequest, reply: FastifyReply) {
        reply.header('Cache-Control', 'no-store');
        if (!privateOrigin(request)) return reply.code(404).send({ message: 'Not found.' });
        if (!operator.verify(request.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1])) {
          return reply.code(403).send({ message: '本机访问授权无效。' });
        }
      },
    };
    // Same-origin browser GET requests omit Origin, so use POST for the authorized read.
    app.post('/api/local-media-settings', options, async (_request, reply) => {
      try {
        return await mediaSettings.load();
      } catch {
        return reply.code(500).send({ message: '无法读取本机媒体配置。' });
      }
    });
    app.put<{ Body: { settings?: unknown } }>('/api/local-media-settings', options, async (request, reply) => {
      const settings = parseMediaSettings(request.body?.settings);
      if (!settings) return reply.code(400).send({ message: '请输入有效的 STUN/TURN 地址；填写 TURN 地址时必须提供共享密钥。' });
      try {
        await mediaSettings.save(settings);
        return reply.code(204).send();
      } catch {
        return reply.code(500).send({ message: '无法保存本机媒体配置。' });
      }
    });
  }

  function createRoom(name: string, stunUrls: string[], turnUrls: string[], turnSecret?: string) {
    if (rooms.size >= MAX_ROOMS) return;
    const room: Room = {
      id: randomUUID(),
      inviteToken: randomBytes(32).toString('base64url'),
      version: 0,
      lastShareOrder: 0,
      chat: [],
      members: new Map(),
      stunUrls,
      turnUrls,
      turnSecret,
    };
    rooms.set(room.id, room);
    return { ...addMember(room, name, { roomOwner: true }), inviteToken: room.inviteToken };
  }

  app.post('/api/rooms', postOptions, async (request, reply) => {
    const parsed = createBody.safeParse(request.body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const [field, index] = issue?.path ?? [];
      let message = '创建房间的请求格式不正确，请刷新页面后重试。';
      if (field === 'name') message = '昵称须为 1–32 个字符，不能只填空格。';
      else if (field === 'turnSecret') message = issue.code === 'custom'
        ? '配置 TURN 地址时，请在高级设置中填写与 coturn 匹配的 TURN 共享密钥。'
        : 'TURN 共享密钥长度须为 1–512 个字符。';
      else if (field === 'stunUrls' || field === 'turnUrls') {
        const stun = field === 'stunUrls';
        const label = stun ? 'STUN' : 'TURN';
        const format = stun ? '请用小写 stun: 或 stuns: 开头，例如 stun:stun.example.com:3478，不要加 ?transport=。'
          : '请用小写 turn: 或 turns: 开头，例如 turn:turn.example.com:3478?transport=udp，不要在地址里填账号或密码。';
        message = typeof index === 'number' ? `${label} 地址第 ${index + 1} 项格式不正确。${format} 多个地址请每行填一个。`
          : `${label} 地址最多可填 4 个，请每行填一个。`;
      }
      return reply.code(400).send({ message });
    }
    const session = createRoom(parsed.data.name, parsed.data.stunUrls, parsed.data.turnUrls, parsed.data.turnSecret);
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
    const session = addMember(room, parsed.data.name, { nativeHost: parsed.data.nativeHost });
    return reply.code(200).header('Cache-Control', 'no-store').send(session);
  });

  app.get('/api/signal', {
    websocket: true,
    async onRequest(request, reply) {
      if (!allowedOrigin(request)) {
        return reply.code(403).send({ message: 'Origin is not allowed.' });
      }
      if (app.websocketServer.clients.size >= MAX_WEBSOCKETS) {
        return reply.code(503).send({ message: 'Too many signaling connections.' });
      }
    },
  }, (socket, request) => {
    socket.on('error', () => socket.terminate());
    if (app.websocketServer.clients.size > MAX_WEBSOCKETS) {
      socket.terminate();
      return;
    }
    sockets.set(socket, true);
    const onPrivateEntry = privateOrigin(request);
    let session: { room: Room; member: RoomMember; native?: NativePublication; local?: true } | undefined;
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
      const { room, member, native } = session;
      if (native) {
        if (member.native === native) stopNative(room, member, '本机主屏连接已结束。');
        return;
      }
      if (member.connection?.socket !== socket) return;
      member.connection = undefined;
      endMemberActivity(room, member);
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
        if (message.type !== 'hello' && message.type !== 'native_hello') {
          reject('hello_required', 'Send hello as the first message.');
          return;
        }
        const room = rooms.get(message.roomId);
        if (message.type === 'native_hello') {
          const member = onPrivateEntry && room && Array.from(room.members.values()).find((entry) =>
            entry.connection && entry.native && matchesToken(message.sessionToken, entry.native.sessionToken));
          const native = member && member.native;
          if (!room || !member || !native || native.connection || native.abort.signal.aborted) {
            reject('invalid_session', 'Invalid native share session.');
            return;
          }
          clearTimeout(helloTimer);
          native.connection = { id: randomUUID(), socket };
          session = { room, member, native };
          broadcastMembers(room, { socket, iceServers: config.iceServers(member.id, room.stunUrls, room.turnUrls, room.turnSecret), tunnelMinutes });
          return;
        }
        const member = room && Array.from(room.members.values()).find((entry) =>
          matchesToken(message.sessionToken, entry.sessionToken));
        if (!room || !member) {
          reject('invalid_session', 'Invalid room session.');
          return;
        }

        clearTimeout(helloTimer);
        clearTimeout(member.expiry);
        member.expiry = undefined;
        const previous = member.connection?.socket;
        endMemberActivity(room, member);
        const local = onPrivateEntry && !member.nativeHost && operator?.verify(message.localAccess) ? true : undefined;
        member.connection = { id: randomUUID(), socket };
        session = { room, member, local };
        previous?.close(4001, 'Session replaced');
        broadcastMembers(room, { socket, iceServers: config.iceServers(member.id, room.stunUrls, room.turnUrls, room.turnSecret), tunnelMinutes, nativeAvailable: local });
        if (local) sendNativeState(member);
        return;
      }

      const { room, member, native, local } = session;
      const connection = native ? native.connection : member.connection;
      if (connection?.socket !== socket || (native && member.native !== native)) return;
      if (native && !['sharing', 'signal', 'subscription', 'control_state', 'control_result', 'operator_pending'].includes(message.type)) return;
      switch (message.type) {
        case 'hello':
        case 'native_hello':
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
        case 'native_start':
          if (local) startNative(room, member, message.adminFallbackId);
          break;
        case 'native_stop':
          if (local) stopNative(room, member);
          break;
        case 'native_stop_control': {
          if (!local || !member.native?.connection) break;
          const publication = member.native;
          if (publication.pending) {
            clearPending(publication);
            sendNativeState(member);
          }
          send(publication.connection!.socket, { type: 'operator_stop' });
          break;
        }
        case 'native_decision': {
          const publication = member.native;
          if (!local || !publication?.connection || publication.awaitingPermissionMode || publication.pending?.requestId !== message.requestId ||
              performance.now() >= publication.pending.expires) break;
          clearPending(publication);
          sendNativeState(member);
          send(publication.connection.socket, { type: 'operator_decision', requestId: message.requestId, approved: message.approved });
          break;
        }
        case 'sharing': {
          if (member.native && !native) break;
          if (message.sharing === (member.share !== null)) break;
          if (message.sharing) {
            const standardShares = Array.from(room.members.values()).filter(({ share }) => share?.tier === 'standard').length;
            const tier = standardShares < MAX_STANDARD_SHARES ? 'standard' : 'overflow';
            if (tier === 'overflow' && (message.confirmedOverflow !== true || native)) {
              send(socket, { type: 'error', code: 'share_confirmation_required', message: '当前已有 4 路标准共享，请确认后开始超额共享。' });
              if (native) stopNative(room, member, '当前已有 4 路标准共享。请等一路结束后再共享本机主屏。');
              break;
            }
            member.share = { id: randomUUID(), tier, order: ++room.lastShareOrder, subscriptions: new Map() };
          } else if (native) {
            stopNative(room, member);
            break;
          } else {
            stopSharing(room, member);
          }
          broadcastMembers(room);
          if (native) sendNativeState(member);
          break;
        }
        case 'control_state': {
          const share = member.share;
          if (!config.remoteControl || (!member.nativeHost && !native) || !share || share.id !== message.shareId) break;
          const { sourceId, status } = message;
          if (share.remoteControl?.sourceId !== sourceId || status === 'disabled') share.controlRequests?.clear();
          if (native && status !== 'busy' && native.controller) {
            native.controller = undefined;
            sendNativeState(member);
          }
          if (share.remoteControl?.sourceId === sourceId && share.remoteControl.status === status) break;
          share.remoteControl = { sourceId, status };
          broadcastMembers(room);
          break;
        }
        case 'control_request':
        case 'control_cancel':
        case 'control_result':
        case 'operator_pending': {
          if (!config.remoteControl) break;
          const { type, shareId, sourceId, requestId } = message;
          const range = { shareId, sourceId, requestId };
          const target = room.members.get(message.to);
          const outgoing = type === 'control_result' || type === 'operator_pending';
          const host = outgoing ? member : target;
          const viewer = outgoing ? target : member;
          const dest = outgoing ? target?.connection : shareConnection(target);
          const source = { from: member.id, fromConnectionId: connection.id };
          const share = host?.share;
          const valid = target && target !== member && dest?.id === message.toConnectionId && dest.socket.readyState === dest.socket.OPEN &&
            share?.id === shareId && share.remoteControl?.sourceId === sourceId && (host?.native || host?.nativeHost) &&
            !viewer?.nativeHost && (outgoing ? shareConnection(member) === connection : !native);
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
            const publication = target.native;
            if (publication?.pending?.requestId === requestId && publication.pending.memberId === member.id &&
                publication.pending.connectionId === connection.id) {
              clearPending(publication);
              sendNativeState(target);
            }
            send(dest.socket, { type, ...source, ...range });
          } else {
            const pending = requests.get(target.id);
            if ((type !== 'control_result' || message.status !== 'ended') &&
                (pending?.id !== requestId || pending.connectionId !== dest.id || now >= pending.expires)) break;
            if (type === 'operator_pending') {
              if (!native || native.pending || native.controller || !pending) break;
              const request = { requestId, memberId: target.id, connectionId: dest.id, name: target.name, expires: pending.expires };
              native.pending = request;
              native.requestTimer = setTimeout(() => {
                if (member.native === native && native.pending === request) {
                  clearPending(native);
                  sendNativeState(member);
                }
              }, Math.min(25_000, pending.expires - now)).unref();
              sendNativeState(member);
              break;
            }
            if (pending?.id === requestId) requests.delete(target.id);
            if (native) {
              if (native.pending?.requestId === requestId && native.pending.memberId === target.id) clearPending(native);
              if (message.status === 'allowed') {
                native.controller = { requestId, memberId: target.id, connectionId: dest.id, name: target.name, expires: 0 };
              } else if (native.controller?.requestId === requestId && native.controller.memberId === target.id) {
                native.controller = undefined;
              }
              sendNativeState(member);
            }
            send(dest.socket, { type, ...source, ...range, status: message.status });
          }
          break;
        }
        case 'signal':
        case 'subscribe':
        case 'subscription': {
          const target = room.members.get(message.to);
          const targetConnection = findConnection(target, message.toConnectionId);
          if (!target || target === member || !targetConnection || targetConnection.socket.readyState !== targetConnection.socket.OPEN) break;

          const source = { from: member.id, fromConnectionId: connection.id };
          if (message.type === 'signal') {
            const targetNative = target.native?.connection === targetConnection || target.nativeHost;
            if ((native || member.nativeHost) && targetNative) break;
            if (target.native?.connection === targetConnection && !target.share) break;
            if (message.signal.generation !== undefined && (native || member.nativeHost || targetNative)) break;
            send(targetConnection.socket, { type: 'signal', ...source, signal: message.signal });
            break;
          }

          const { type, shareId, requestId } = message;
          if (type === 'subscribe') {
            const share = target.share;
            if (native || member.nativeHost || share?.id !== shareId || shareConnection(target) !== targetConnection) break;
            const latest = share.subscriptions.get(member.id);
            if (latest && requestId <= latest.requestId) break;
            share.subscriptions.set(member.id, { requestId });
            send(targetConnection.socket, { type, ...source, shareId, requestId, quality: message.quality });
          } else {
            const share = member.share;
            if (share?.id !== shareId || shareConnection(member) !== connection || target.connection !== targetConnection) break;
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
      for (const member of room.members.values()) {
        clearTimeout(member.expiry);
        stopNative(room, member);
      }
    }
    await activeRunner;
  });

  if (staticRoot) await app.register(fastifyStatic, { root: staticRoot });
  return { app, warnTunnelExpiration };
}
