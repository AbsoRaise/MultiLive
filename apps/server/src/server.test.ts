import { createHmac, randomUUID } from 'node:crypto';
import { on, once } from 'node:events';
import { Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RawData, WebSocket } from 'ws';
import type { ClientMessage, Member, ServerMessage, Session, Signal } from '@multi-live/protocol';
import { readConfig } from '#config';
import { buildServer } from '#server';

const origin = 'http://localhost:5173';
const host = '127.0.0.1:3001';
const sameOrigin = `http://${host}`;
const idleShare = { sharing: false, shareId: null, shareTier: null, shareOrder: null };
const description = { kind: 'description', description: { type: 'offer', sdp: 'v=0\r\n' } } satisfies Signal;
const candidate = { kind: 'candidate', candidate: { candidate: '', sdpMid: null } } satisfies Signal;

function hello(session: Session): ClientMessage {
  return { type: 'hello', roomId: session.roomId, sessionToken: session.sessionToken };
}

describe('rooms and signaling', () => {
  let app: Awaited<ReturnType<typeof buildServer>>['app'];
  const sockets = new Set<WebSocket>();

  async function setup(env: NodeJS.ProcessEnv = {}, development = true) {
    const server = await buildServer(readConfig(env, development));
    app = server.app;
    await app.ready();
  }

  beforeEach(() => setup());

  afterEach(async () => {
    for (const socket of sockets) socket.terminate();
    sockets.clear();
    await app.close();
  });

  async function create(name = 'Alice') {
    const result = await app.inject({ method: 'POST', url: '/api/rooms', payload: { name } });
    expect(result.statusCode).toBe(201);
    expect(result.headers['cache-control']).toBe('no-store');
    return result.json<Session & { inviteToken: string }>();
  }

  function join(room: Session, inviteToken = room.inviteToken, name = 'Bob') {
    return app.inject({ method: 'POST', url: `/api/rooms/${room.roomId}/join`, payload: { name, inviteToken } });
  }

  function openSocket(requestOrigin: string | null) {
    const headers = requestOrigin === null ? { host } : { host, origin: requestOrigin };
    return app.injectWS('/api/signal', { headers, socket: new Socket() });
  }

  async function connect(requestOrigin = origin) {
    const socket = await openSocket(requestOrigin);
    sockets.add(socket);
    const messages = on(socket, 'message', { close: ['close'] });
    return {
      socket,
      send(message: ClientMessage) {
        socket.send(JSON.stringify(message));
      },
      async read<T extends ServerMessage['type']>(type: T) {
        const result = await messages.next();
        expect(result.done).toBe(false);
        const [data] = result.value as [RawData];
        const message = JSON.parse(data.toString()) as ServerMessage;
        expect(message.type).toBe(type);
        return message as Extract<ServerMessage, { type: T }>;
      },
    };
  }

  async function authenticate(session: Session) {
    const peer = await connect();
    peer.send(hello(session));
    const welcome = await peer.read('welcome');
    expect(await peer.read('members')).toEqual({ type: 'members', version: welcome.version, members: welcome.members });
    const toConnectionId = welcome.members.find((member) => member.id === session.memberId)?.connectionId;
    expect(toConnectionId).toEqual(expect.any(String));
    return { ...peer, welcome, target: { to: session.memberId, toConnectionId: toConnectionId! } };
  }

  async function connectRoom(size: number) {
    const alice = await create();
    const sessions: Session[] = [alice];
    for (let index = 1; index < size; index++) {
      sessions.push((await join(alice, alice.inviteToken, `Guest ${index}`)).json<Session>());
    }
    const peers: Awaited<ReturnType<typeof authenticate>>[] = [];
    for (const session of sessions) {
      const peer = await authenticate(session);
      for (const existing of peers) await existing.read('members');
      peers.push(peer);
    }
    return { sessions, peers };
  }

  it('stores room ICE URLs and creates per-member temporary TURN credentials', async () => {
    const serviceSecret = 'service-default-secret';
    const secret = 'room-specific-turn-secret';
    await setup({ TURN_SECRET: serviceSecret });
    const created = await app.inject({ method: 'POST', url: '/api/rooms', payload: {
      name: 'ICE room', stunUrls: ['stun:room.example:3478'], turnUrls: ['turn:relay.example:3478?transport=udp'], turnSecret: secret,
    } });
    expect(created.statusCode).toBe(201);
    const owner = created.json<Session & { inviteToken: string }>();
    expect(JSON.stringify(owner)).not.toContain(secret);
    const guest = (await join(owner, owner.inviteToken)).json<Session>();
    const first = await authenticate(owner);
    const second = await authenticate(guest);
    for (const welcome of [first.welcome, second.welcome]) {
      expect(welcome.iceServers).toEqual([
        { urls: ['stun:room.example:3478'] },
        { urls: ['turn:relay.example:3478?transport=udp'], username: expect.any(String), credential: expect.any(String) },
      ]);
      expect(JSON.stringify(welcome)).not.toContain(secret);
    }
    expect(first.welcome.iceServers[1].username).not.toBe(second.welcome.iceServers[1].username);
    await first.socket.close();
    await second.socket.close();
  });

  it('prefers a TURN shared secret configured in the room over the server default', async () => {
    const serviceSecret = 'service-default-secret';
    const roomSecret = 'room-specific-turn-secret';
    await setup({ TURN_SECRET: serviceSecret });
    const created = await app.inject({ method: 'POST', url: '/api/rooms', payload: {
      name: 'Private key room', turnUrls: ['turn:relay.example:3478'], turnSecret: roomSecret,
    } });
    expect(created.statusCode).toBe(201);
    expect(created.body).not.toContain(roomSecret);
    const owner = await authenticate(created.json());
    const [relay] = owner.welcome.iceServers;
    expect(relay.credential).toBe(createHmac('sha1', roomSecret).update(relay.username!).digest('base64'));
    expect(JSON.stringify(owner.welcome)).not.toContain(roomSecret);
    expect(relay.credential).not.toBe(createHmac('sha1', serviceSecret).update(relay.username!).digest('base64'));
    await owner.socket.close();
  });

  it('rejects TURN URLs without a room TURN secret or configured server default', async () => {
    const response = await app.inject({ method: 'POST', url: '/api/rooms', payload: {
      name: 'No secret', turnUrls: ['turn:relay.example:3478'],
    } });
    expect(response.statusCode).toBe(400);
    expect(response.json().message).toContain('TURN 共享密钥');
  });

  it.each([
    [{ stunUrls: ['stun:valid.example:3478', '203.0.113.10:3478'] }, 'STUN 地址第 2 项格式不正确'],
    [{ stunUrls: ['turn:relay.example:3478'] }, 'STUN 地址第 1 项格式不正确'],
    [{ stunUrls: ['STUN:valid.example:3478'] }, 'STUN 地址第 1 项格式不正确'],
    [{ stunUrls: ['stun:valid.example:3478?transport=udp'] }, 'STUN 地址第 1 项格式不正确'],
    [{ stunUrls: Array(5).fill('stun:valid.example:3478') }, 'STUN 地址最多可填 4 个'],
    [{ turnUrls: ['stun:valid.example:3478'], turnSecret: 'test-secret' }, 'TURN 地址第 1 项格式不正确'],
    [{ turnUrls: Array(5).fill('turn:valid.example:3478'), turnSecret: 'test-secret' }, 'TURN 地址最多可填 4 个'],
    [{ turnSecret: 'x'.repeat(513) }, 'TURN 共享密钥长度须为 1–512 个字符'],
    [{ name: '   ' }, '昵称须为 1–32 个字符'],
  ])('returns a field-specific room creation error (%#)', async (fields, message) => {
    const response = await app.inject({ method: 'POST', url: '/api/rooms', payload: { name: 'Test', ...fields } });
    expect(response.statusCode).toBe(400);
    expect(response.json().message).toContain(message);
    expect(response.body).not.toMatch(/test-secret|203\.0\.113\.10/);
  });

  it('rejects embedded ICE credentials and wrong URL schemes', async () => {
    const embedded = await app.inject({ method: 'POST', url: '/api/rooms', payload: {
      name: 'Bad', turnUrls: ['turn:user:password@relay.example:3478'],
    } });
    const wrong = await app.inject({ method: 'POST', url: '/api/rooms', payload: {
      name: 'Bad', stunUrls: ['turn:relay.example:3478'],
    } });
    expect(embedded.statusCode).toBe(400);
    expect(embedded.json().message).toContain('TURN 地址第 1 项格式不正确');
    expect(embedded.body).not.toContain('user:password');
    expect(wrong.statusCode).toBe(400);
    await app.close();
    await setup({ TURN_SECRET: 'server-test-secret' });
    const validTurn = await app.inject({ method: 'POST', url: '/api/rooms', payload: {
      name: 'Valid TURN', turnUrls: ['turn:relay.example:3478?transport=udp'], turnSecret: 'server-test-secret',
    } });
    expect(validTurn.statusCode).toBe(201);
  });

  it('uses configured defaults when room ICE URLs are omitted', async () => {
    await app.close();
    await setup({ STUN_URLS: 'stun:default.example:3478' });
    const session = await create();
    const peer = await authenticate(session);
    expect(peer.welcome.iceServers).toEqual([{ urls: ['stun:default.example:3478'] }]);
    await peer.socket.close();
  });

  it('only enables native joining on trusted deployments and requires a real invite', async () => {
    const room = await create();
    const attempt = (roomId: string, inviteToken: string) => app.inject({ method: 'POST', url: `/api/rooms/${roomId}/join`,
      payload: { name: 'Windows', inviteToken, nativeHost: true } });
    expect((await attempt(room.roomId, room.inviteToken)).statusCode).toBe(403);
    await app.close();
    await setup({ REMOTE_CONTROL: '1' });
    const target = await create();
    expect((await attempt(target.roomId, room.inviteToken)).statusCode).toBe(403);
    const result = await attempt(target.roomId, target.inviteToken);
    expect(result.statusCode).toBe(200);
    const native = await authenticate(result.json());
    expect(native.welcome.members.find(({ id }) => id === native.target.to)).toMatchObject({ nativeHost: true, shareId: null });
  });

  it('routes requests and results only for the current native capture and connection', async () => {
    await app.close();
    await setup({ REMOTE_CONTROL: '1' });
    const room = await create();
    const browser = await authenticate(room);
    const joined = await app.inject({ method: 'POST', url: `/api/rooms/${room.roomId}/join`,
      payload: { name: 'Windows', inviteToken: room.inviteToken, nativeHost: true } });
    await browser.read('members');
    const native = await authenticate(joined.json());
    await browser.read('members');
    native.send({ type: 'sharing', sharing: true });
    const source = (await native.read('members')).members.find(({ id }) => id === native.target.to)!;
    await browser.read('members');
    const shareId = source.shareId!;
    const sourceId = randomUUID();
    native.socket.send(JSON.stringify({ type: 'control_state', shareId, sourceId, status: 'available' }));
    expect((await browser.read('members')).members.find(({ id }) => id === source.id)?.remoteControl)
      .toEqual({ sourceId, status: 'available' });
    await native.read('members');

    const requestId = randomUUID();
    const request = { type: 'control_request', ...native.target, shareId, sourceId, requestId };
    browser.socket.send(JSON.stringify({ ...request, sourceId: randomUUID() }));
    expect(await browser.read('control_result')).toMatchObject({ requestId, status: 'unavailable' });
    browser.socket.send(JSON.stringify({ ...request, requestId: randomUUID() }));
    const pending = await native.read('control_request');
    expect(pending).toMatchObject({ from: browser.target.to, fromConnectionId: browser.target.toConnectionId, shareId, sourceId });
    native.socket.send(JSON.stringify({ type: 'control_result', ...browser.target, shareId, sourceId,
      requestId: pending.requestId, status: 'denied' }));
    expect(await browser.read('control_result')).toMatchObject({ from: source.id, requestId: pending.requestId, status: 'denied' });

    const replacementSource = randomUUID();
    native.socket.send(JSON.stringify({ type: 'control_state', shareId, sourceId: replacementSource, status: 'disabled' }));
    await native.read('members');
    await browser.read('members');
    browser.socket.send(JSON.stringify(request));
    expect(await browser.read('control_result')).toMatchObject({ requestId, status: 'unavailable' });
  });

  it('validates HTTP requests and admits eight members including the host', async () => {
    const health = await app.inject('/api/health');
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({ ok: true });
    const invalid = await app.inject({ method: 'POST', url: '/api/rooms', payload: { name: '   ' } });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json()).toEqual({ message: expect.any(String) });

    const alice = await create();
    expect(alice.inviteToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(alice.sessionToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await join(alice, alice.sessionToken)).statusCode).toBe(403);
    const joins = await Promise.all(Array.from({ length: 8 }, (_, index) => join(alice, alice.inviteToken, `Guest ${index}`)));
    expect(joins.map((result) => result.statusCode).sort()).toEqual([200, 200, 200, 200, 200, 200, 200, 409]);
    const sessions: Session[] = [alice];
    for (const result of joins.filter((entry) => entry.statusCode === 200)) {
      expect(result.headers['cache-control']).toBe('no-store');
      expect(result.json()).toEqual({ roomId: alice.roomId, memberId: expect.any(String), sessionToken: expect.any(String) });
      sessions.push(result.json<Session>());
    }
    expect(new Set(sessions.map((session) => session.memberId)).size).toBe(8);

    for (const session of sessions.slice(0, -1)) await authenticate(session);
    const last = await authenticate(sessions.at(-1)!);
    expect(last.welcome.members).toHaveLength(8);
    expect(last.welcome.members.every((member) => member.online)).toBe(true);
  });

  it('delivers authenticated, plain-text chat only inside the room and includes it on reconnect', async () => {
    const { peers: [host, guest], sessions } = await connectRoom(2);
    const stranger = await authenticate(await create('Stranger'));
    host.send({ type: 'chat', text: '  <b>你好</b>  ' });
    const reply = await host.read('chat');
    expect(reply.message).toMatchObject({ author: { id: sessions[0].memberId, name: 'Alice' }, text: '<b>你好</b>' });
    expect(await guest.read('chat')).toEqual(reply);
    host.send({ type: 'chat', text: 'too soon' });
    expect(await host.read('chat_error')).toMatchObject({ message: expect.any(String) });
    stranger.send({ type: 'chat', text: 'Only in the other room' });
    expect((await stranger.read('chat')).message.text).toBe('Only in the other room');
    const returned = await authenticate(sessions[1]);
    expect(returned.welcome.chat).toEqual([reply.message]);
  });

  it('checks origins and requires an authenticated hello before accepting messages', async () => {
    const crossOrigin = 'https://other.example';
    const http = await app.inject({
      method: 'POST', url: '/api/rooms', payload: { name: 'Alice' }, headers: { origin: crossOrigin },
    });
    expect(http.statusCode).toBe(403);
    await expect(openSocket(crossOrigin)).rejects.toThrow('403');
    await expect(openSocket(null)).rejects.toThrow('403');

    const premature = await connect(sameOrigin);
    premature.send({ type: 'sharing', sharing: true });
    expect((await premature.read('error')).code).toBe('hello_required');

    const alice = await create();
    const separate = await create('Carol');
    const forged = await connect();
    forged.send(hello({ ...alice, roomId: separate.roomId }));
    expect((await forged.read('error')).code).toBe('invalid_session');
  });

  it('forwards offers and ICE only to a current peer in the same room', async () => {
    const alice = await create('  Alice  ');
    const a = await authenticate(alice);
    expect(a.welcome.iceServers).toEqual([]);
    expect(a.welcome.members).toEqual([
      { id: alice.memberId, name: 'Alice', online: true, roomOwner: true, ...idleShare, connectionId: a.target.toConnectionId },
    ]);
    const bob = (await join(alice)).json<Session>();
    const joined = await a.read('members');
    expect(joined.version).toBe(a.welcome.version + 1);
    expect(joined.members[1]).toMatchObject({ id: bob.memberId, online: false, shareId: null, connectionId: null });
    a.send({ type: 'signal', to: bob.memberId, toConnectionId: randomUUID(), signal: candidate });
    a.send({ type: 'sharing', sharing: true });
    const started = await a.read('members');
    expect(started.version).toBe(joined.version + 1);

    const b = await authenticate(bob);
    expect(b.welcome.version).toBe(started.version + 1);
    expect(b.welcome.members[0]).toMatchObject({ id: alice.memberId, online: true, sharing: true, shareId: expect.any(String) });
    expect(await a.read('members')).toEqual({ type: 'members', version: b.welcome.version, members: b.welcome.members });

    const carol = await create('Carol');
    const c = await authenticate(carol);
    a.send({ type: 'signal', ...c.target, signal: candidate });
    a.send({ type: 'signal', ...a.target, signal: candidate });
    a.send({ type: 'signal', ...b.target, toConnectionId: randomUUID(), signal: candidate });
    a.send({ type: 'signal', ...b.target, signal: description });
    expect(await b.read('signal')).toEqual({
      type: 'signal', from: alice.memberId, fromConnectionId: a.target.toConnectionId, signal: description,
    });
    b.send({ type: 'signal', ...a.target, signal: candidate });
    expect(await a.read('signal')).toEqual({
      type: 'signal', from: bob.memberId, fromConnectionId: b.target.toConnectionId, signal: candidate,
    });
    c.send({ type: 'sharing', sharing: true });
    const separate = await c.read('members');
    expect(separate.version).toBe(c.welcome.version + 1);
    expect(separate.members).toEqual([
      {
        id: carol.memberId, name: 'Carol', online: true, roomOwner: true, sharing: true, shareId: expect.any(String),
        shareTier: 'standard', shareOrder: 1, connectionId: c.target.toConnectionId,
      },
    ]);

    b.socket.send(JSON.stringify({ type: 'signal', to: alice.memberId, signal: description }));
    expect((await b.read('error')).code).toBe('invalid_message');
  });

  it('clears offline sharing, preserves the seat on refresh, and releases it on leave', async () => {
    const alice = await create();
    const bob = (await join(alice)).json<Session>();
    for (let index = 0; index < 6; index++) {
      expect((await join(alice, alice.inviteToken, `Guest ${index}`)).statusCode).toBe(200);
    }
    const a = await authenticate(alice);
    const b = await authenticate(bob);
    await a.read('members');
    b.send({ type: 'sharing', sharing: true });
    expect((await a.read('members')).members[1]).toMatchObject({ sharing: true, shareId: expect.any(String) });

    b.socket.terminate();
    expect((await a.read('members')).members[1]).toMatchObject({
      id: bob.memberId, online: false, ...idleShare, connectionId: null,
    });
    expect((await join(alice)).statusCode).toBe(409);
    const refreshed = await authenticate(bob);
    const rejoined = await a.read('members');
    expect(rejoined.members).toHaveLength(8);
    expect(rejoined.members[1]).toMatchObject({
      id: bob.memberId, online: true, ...idleShare, connectionId: refreshed.target.toConnectionId,
    });
    expect(refreshed.target.toConnectionId).not.toBe(b.target.toConnectionId);
    refreshed.send({ type: 'sharing', sharing: true });
    expect((await a.read('members')).members[1].shareId).toEqual(expect.any(String));

    const replaced = once(refreshed.socket, 'close');
    const latest = await connect();
    latest.send(hello(bob));
    latest.send({ type: 'signal', ...a.target, signal: description });
    const [closeCode] = await replaced;
    expect(closeCode).toBe(4001);
    const replacedMembers = await a.read('members');
    expect(replacedMembers.members).toHaveLength(8);
    const replacement = replacedMembers.members[1];
    expect(replacement.connectionId).not.toBe(refreshed.target.toConnectionId);
    expect(replacement).toMatchObject({ id: bob.memberId, online: true, ...idleShare });
    expect(await a.read('signal')).toEqual({
      type: 'signal', from: bob.memberId, fromConnectionId: replacement.connectionId, signal: description,
    });
    const welcome = await latest.read('welcome');
    expect(welcome.members[1]).toEqual(replacement);
    expect(welcome.version).toBe(replacedMembers.version);
    expect(await latest.read('members')).toEqual(replacedMembers);
    a.send({ type: 'signal', ...refreshed.target, signal: description });
    a.send({ type: 'signal', to: bob.memberId, toConnectionId: replacement.connectionId!, signal: candidate });
    expect((await latest.read('signal')).signal).toEqual(candidate);
    expect((await join(alice)).statusCode).toBe(409);

    latest.send({ type: 'leave' });
    const remaining = (await a.read('members')).members;
    expect(remaining).toHaveLength(7);
    expect(remaining.map((member) => member.id)).not.toContain(bob.memberId);
    const left = await connect();
    left.send(hello(bob));
    expect((await left.read('error')).code).toBe('invalid_session');
    expect((await join(alice, alice.inviteToken, 'Carol')).statusCode).toBe(200);
  });

  it('requires overflow confirmation when two publishers race for the last standard seat', async () => {
    const { peers } = await connectRoom(5);

    async function readShareUpdate() {
      const updates = await Promise.all(peers.map((peer) => peer.read('members')));
      for (const update of updates) expect(update).toEqual(updates[0]);
      return updates[0];
    }

    for (const [index, peer] of peers.slice(0, 3).entries()) {
      peer.send({ type: 'sharing', sharing: true });
      expect((await readShareUpdate()).members.find(({ id }) => id === peer.target.to)).toMatchObject({
        shareTier: 'standard', shareOrder: index + 1,
      });
    }
    for (const peer of peers.slice(3)) peer.send({ type: 'sharing', sharing: true });
    const full = await readShareUpdate();
    const standard = full.members.filter(({ shareTier }) => shareTier === 'standard');
    expect(standard).toHaveLength(4);
    expect(new Set(standard.map(({ shareId }) => shareId)).size).toBe(4);
    const denied = peers.slice(3).find(({ target }) => full.members.some(({ id, sharing }) => id === target.to && !sharing))!;
    expect(full.members.find(({ id }) => id === denied.target.to)).toMatchObject(idleShare);
    expect((await denied.read('error')).code).toBe('share_confirmation_required');
    denied.send({ type: 'sharing', sharing: true, confirmedOverflow: false });
    expect((await denied.read('error')).code).toBe('share_confirmation_required');

    denied.send({ type: 'sharing', sharing: true, confirmedOverflow: true });
    const admitted = await readShareUpdate();
    expect(admitted.version).toBe(full.version + 1);
    expect(admitted.members.find(({ id }) => id === denied.target.to)).toMatchObject({
      sharing: true, shareId: expect.any(String), shareTier: 'overflow', shareOrder: 5,
    });
  });

  it('promotes overflow shares in start order after a stop, disconnect, or session replacement', async () => {
    const { sessions, peers } = await connectRoom(7);
    const [first, second, third, fourth, lastOverflow, middleOverflow, firstOverflow] = peers;

    async function readShareUpdate(excluded?: (typeof peers)[number]) {
      const updates = await Promise.all(peers.filter((peer) => peer !== excluded).map((peer) => peer.read('members')));
      for (const update of updates) expect(update).toEqual(updates[0]);
      return updates[0].members;
    }

    const starts = [first, second, third, fourth, firstOverflow, middleOverflow, lastOverflow];
    const shares = new Map<(typeof peers)[number], Member>();
    for (const [index, peer] of starts.entries()) {
      peer.send({ type: 'sharing', sharing: true, confirmedOverflow: true });
      const member = (await readShareUpdate()).find(({ id }) => id === peer.target.to)!;
      expect(member).toMatchObject({
        sharing: true, shareId: expect.any(String), shareTier: index < 4 ? 'standard' : 'overflow', shareOrder: index + 1,
      });
      shares.set(peer, member);
    }

    const initial = shares.get(firstOverflow)!;
    const request = { type: 'subscribe', ...firstOverflow.target, shareId: initial.shareId!, requestId: 1, quality: 'preview' } as const;
    const reply = { type: 'subscription', ...fourth.target, shareId: request.shareId, requestId: 1, quality: 'preview' } as const;
    fourth.send(request);
    await firstOverflow.read('subscribe');
    firstOverflow.send(reply);
    await fourth.read('subscription');
    firstOverflow.send({ type: 'sharing', sharing: true });
    firstOverflow.send({ type: 'signal', ...fourth.target, signal: candidate });
    await fourth.read('signal');

    first.send({ type: 'sharing', sharing: false });
    const stopped = await readShareUpdate();
    expect(stopped.find(({ id }) => id === first.target.to)).toMatchObject(idleShare);
    expect(stopped.find(({ id }) => id === firstOverflow.target.to)).toEqual({ ...initial, shareTier: 'standard' });
    expect(stopped.find(({ id }) => id === middleOverflow.target.to)).toEqual(shares.get(middleOverflow));
    firstOverflow.send({ ...reply, quality: 'preview-low', reason: 'pressure' });
    expect(await fourth.read('subscription')).toMatchObject({ shareId: request.shareId, requestId: 1, quality: 'preview-low', reason: 'pressure' });

    second.socket.terminate();
    const disconnected = await readShareUpdate(second);
    expect(disconnected.find(({ id }) => id === second.target.to)).toMatchObject({ online: false, ...idleShare });
    expect(disconnected.find(({ id }) => id === middleOverflow.target.to)).toEqual({ ...shares.get(middleOverflow), shareTier: 'standard' });
    expect(disconnected.find(({ id }) => id === lastOverflow.target.to)).toEqual(shares.get(lastOverflow));
    peers.splice(peers.indexOf(second), 1);

    const replacement = await authenticate(sessions[2]);
    const replaced = await readShareUpdate(third);
    expect(replaced).toEqual(replacement.welcome.members);
    expect(replaced.find(({ id }) => id === third.target.to)).toMatchObject({ online: true, ...idleShare });
    expect(replaced.find(({ id }) => id === lastOverflow.target.to)).toEqual({ ...shares.get(lastOverflow), shareTier: 'standard' });
    peers.splice(peers.indexOf(third), 1, replacement);

    first.send({ type: 'sharing', sharing: true, confirmedOverflow: true });
    const restarted = (await readShareUpdate()).find(({ id }) => id === first.target.to);
    expect(restarted).toMatchObject({ sharing: true, shareId: expect.any(String), shareTier: 'overflow', shareOrder: 8 });
    expect(restarted?.shareId).not.toBe(shares.get(first)?.shareId);
  });

  it('relays quality and reason updates for the latest subscription request', async () => {
    const alice = await create();
    const bob = (await join(alice)).json<Session>();
    const a = await authenticate(alice);
    const b = await authenticate(bob);
    await a.read('members');
    a.send({ type: 'sharing', sharing: true });
    const shareId = (await a.read('members')).members[0].shareId!;
    await b.read('members');

    const carol = await create('Carol');
    const c = await authenticate(carol);
    c.send({ type: 'sharing', sharing: true });
    const otherShareId = (await c.read('members')).members[0].shareId!;
    const request = { type: 'subscribe', ...a.target, shareId, requestId: 1, quality: 'preview' } as const;
    const response = { type: 'subscription', ...b.target, shareId, requestId: 1, quality: 'preview' } as const;
    const publisher = { from: alice.memberId, fromConnectionId: a.target.toConnectionId };
    const viewer = { from: bob.memberId, fromConnectionId: b.target.toConnectionId };

    a.send(request);
    a.send(response);
    a.send({ type: 'signal', ...b.target, signal: candidate });
    await b.read('signal');
    b.send({ ...request, ...c.target, shareId: otherShareId });
    b.send({ ...request, toConnectionId: randomUUID() });
    b.send({ ...request, shareId: randomUUID() });
    b.send(request);
    expect(await a.read('subscribe')).toEqual({ type: 'subscribe', ...viewer, shareId, requestId: 1, quality: 'preview' });
    c.send({ type: 'sharing', sharing: false });
    await c.read('members');

    b.send({ ...request, requestId: 2, quality: 'hd-low' });
    expect(await a.read('subscribe')).toEqual({ type: 'subscribe', ...viewer, shareId, requestId: 2, quality: 'hd-low' });
    b.send(request);
    b.send({ ...request, requestId: 2 });
    b.send({ type: 'signal', ...a.target, signal: candidate });
    await a.read('signal');

    const latest = { ...response, requestId: 2 };
    const forwarded = { type: 'subscription', ...publisher, shareId, requestId: 2 };
    a.send(response);
    a.send({ ...latest, shareId: randomUUID() });
    a.send({ ...latest, toConnectionId: randomUUID() });
    a.send({ ...latest, quality: null, reason: 'unsupported' });
    expect(await b.read('subscription')).toEqual({ ...forwarded, quality: null, reason: 'unsupported' });

    a.send({ ...latest, quality: null, reason: 'unsupported' });
    a.send({ ...latest, quality: 'preview-low', reason: 'pressure' });
    expect(await b.read('subscription')).toEqual({ ...forwarded, quality: 'preview-low', reason: 'pressure' });
    a.send({ ...latest, quality: 'preview-low', reason: 'budget' });
    expect(await b.read('subscription')).toEqual({ ...forwarded, quality: 'preview-low', reason: 'budget' });
    a.send({ ...latest, quality: 'hd-low' });
    expect(await b.read('subscription')).toEqual({ ...forwarded, quality: 'hd-low' });
    a.send({ ...response, quality: 'off' });
    a.send({ type: 'signal', ...b.target, signal: candidate });
    await b.read('signal');
  });

  it('clears subscription replies across viewer and publisher connections and share restarts', async () => {
    const alice = await create();
    const bob = (await join(alice)).json<Session>();
    const a = await authenticate(alice);
    const b = await authenticate(bob);
    await a.read('members');
    a.send({ type: 'sharing', sharing: true });
    const shareId = (await a.read('members')).members[0].shareId!;
    await b.read('members');
    const request = { type: 'subscribe', ...a.target, shareId, requestId: 1, quality: 'preview' } as const;
    const response = { type: 'subscription', ...b.target, shareId, requestId: 1, quality: 'preview' } as const;
    b.send(request);
    await a.read('subscribe');
    a.send(response);
    await b.read('subscription');

    const refreshed = await authenticate(bob);
    await a.read('members');
    a.send({ ...response, quality: 'off' });
    a.send({ ...response, ...refreshed.target, quality: 'off' });
    a.send({ type: 'signal', ...refreshed.target, signal: candidate });
    await refreshed.read('signal');
    refreshed.send(request);
    expect((await a.read('subscribe')).fromConnectionId).toBe(refreshed.target.toConnectionId);
    a.send({ ...response, ...refreshed.target });
    await refreshed.read('subscription');

    a.send({ type: 'sharing', sharing: false });
    a.send({ type: 'sharing', sharing: true });
    await a.read('members');
    const newShareId = (await a.read('members')).members[0].shareId!;
    await refreshed.read('members');
    await refreshed.read('members');
    expect(newShareId).not.toBe(shareId);
    a.send({ ...response, ...refreshed.target });
    a.send({ ...response, ...refreshed.target, shareId: newShareId });
    a.send({ type: 'signal', ...refreshed.target, signal: candidate });
    await refreshed.read('signal');

    refreshed.send({ ...request, shareId: newShareId });
    await a.read('subscribe');
    a.send({ ...response, ...refreshed.target, shareId: newShareId });
    expect(await refreshed.read('subscription')).toEqual({
      type: 'subscription', from: alice.memberId, fromConnectionId: a.target.toConnectionId,
      shareId: newShareId, requestId: 1, quality: 'preview',
    });

    const replacement = await authenticate(alice);
    await refreshed.read('members');
    replacement.send({ type: 'sharing', sharing: true });
    const replacementShareId = (await replacement.read('members')).members[0].shareId!;
    await refreshed.read('members');
    refreshed.send({ ...request, shareId: replacementShareId });
    refreshed.send({ type: 'signal', ...replacement.target, signal: candidate });
    await replacement.read('signal');
    replacement.send({ ...response, ...refreshed.target, shareId: replacementShareId, quality: 'off' });
    replacement.send({ type: 'signal', ...refreshed.target, signal: candidate });
    await refreshed.read('signal');

    refreshed.send({ ...request, ...replacement.target, shareId: replacementShareId });
    await replacement.read('subscribe');
    replacement.send({ ...response, ...refreshed.target, shareId: newShareId, quality: 'off' });
    replacement.send({ ...response, ...refreshed.target, shareId: replacementShareId, quality: 'preview-low' });
    expect(await refreshed.read('subscription')).toEqual({
      type: 'subscription', from: alice.memberId, fromConnectionId: replacement.target.toConnectionId,
      shareId: replacementShareId, requestId: 1, quality: 'preview-low',
    });
  });

  it('uses the configured origin and exposes coturn credentials only after hello', async () => {
    await app.close();
    const secret = 'test-only-secret';
    const publicOrigin = 'https://share.example';
    await setup({
      PUBLIC_ORIGINS: publicOrigin,
      STUN_URLS: 'stun:stun.example:3478',
      TURN_URLS: 'turn:turn.example:3478, turns:turn.example:5349',
      TURN_SECRET: secret,
    }, false);
    await expect(openSocket(sameOrigin)).rejects.toThrow('403');
    const alice = await create();
    const a = await connect(publicOrigin);
    const beforeHello = Math.floor(Date.now() / 1000);
    a.send(hello(alice));
    const welcome = await a.read('welcome');
    const { username, credential } = welcome.iceServers[1];
    expect(welcome.iceServers).toEqual([
      { urls: ['stun:stun.example:3478'] },
      { urls: ['turn:turn.example:3478', 'turns:turn.example:5349'], username: expect.any(String), credential: expect.any(String) },
    ]);
    expect(username).toMatch(new RegExp(`^\\d+:${alice.memberId}$`));
    const expiry = Number(username!.split(':')[0]);
    expect(expiry).toBeGreaterThanOrEqual(beforeHello + 3600);
    expect(expiry).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 3600);
    expect(credential).toBe(createHmac('sha1', secret).update(username!).digest('base64'));
    expect(JSON.stringify(welcome)).not.toContain(secret);
  });
});
