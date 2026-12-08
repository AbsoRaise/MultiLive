import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { ClientMessage, LocalAccess, ServerMessage, Session } from '@multi-live/protocol';
import type { ManagedHostRoom } from './remote-share.ts';
import { runPublicShare } from './public-share.ts';
import { verifyPublicHealth, verifySignalUpgrade } from './public-probe.ts';
import { localOperator, MissingLinkedTokenError } from './local-operator.ts';
import { buildServer } from './server.ts';
import { readConfig } from './config.ts';

const openers = vi.hoisted(() => ({
  tunl: vi.fn(async () => { throw new Error('tunl test unavailable'); }),
  pinggy: vi.fn(async () => { throw new Error('Pinggy test unavailable'); }),
}));
vi.mock('./tunl.ts', () => ({ openTunl: openers.tunl }));
vi.mock('./pinggy.ts', () => ({ openPinggy: openers.pinggy }));

const publicOrigin = 'https://test-room-123.run.pinggy-free.link';
const turnUrls = 'turn:turn.example.org:3478, turns:turn.example.org:5349';
const turnSecret = 'test-only-turn-secret';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('public share', () => {
  const aborts: AbortController[] = [];
  afterEach(() => { for (const abort of aborts.splice(0)) abort.abort(); });

  function harness(options: {
    verifyHealth?: (origin: string, proof: string, signal: AbortSignal) => Promise<void>;
    verifySignal?: (origin: string, signal: AbortSignal, local: string) => Promise<void>;
    expiresAt?: number;
    turnUrls?: string;
    turnSecret?: string;
    runHost?: Parameters<typeof runPublicShare>[0]['runHost'];
  } = {}) {
    const control = new AbortController();
    aborts.push(control);
    const local = deferred<string>();
    const ready = vi.fn();
    const failure = new AbortController();
    const stop = vi.fn(async () => undefined);
    const proxy = {
      open: vi.fn(async (port: number) => {
        local.resolve(`http://127.0.0.1:${port}`);
        return { origin: publicOrigin, signal: failure.signal, stop, expiresAt: options.expiresAt ?? Date.now() + 60 * 60_000 };
      }),
      verifyHealth: vi.fn(options.verifyHealth ?? (async (_origin, proof) => {
        const origin = await local.promise;
        const response = await fetch(`${origin}/api/health`);
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(response.headers.get('x-multilive-health')).toBe(proof);
        expect(await response.json()).toEqual({ ok: true });
        await verifyPublicHealth(origin, proof, AbortSignal.timeout(1_000));
        const deadline = AbortSignal.timeout(30);
        await expect(verifyPublicHealth(origin, 'wrong-instance', deadline)).rejects.toThrow();
      })),
      verifySignal: vi.fn(async (origin: string, signal: AbortSignal) => {
        const address = await local.promise;
        if (options.verifySignal) return options.verifySignal(origin, signal, address);
        await verifySignalUpgrade(new URL('/api/signal', address.replace(/^http:/, 'ws:')), origin, signal);
      }),
    };
    const published = deferred<string>();
    const warning = vi.fn();
    ready.mockImplementationOnce(published.resolve);
    const completion = runPublicShare({
      signal: control.signal, ready, providers: [{ name: 'pinggy', ...proxy }], warning, stunUrls: 'stun:stun.example.org:3478',
      turnUrls: options.turnUrls, turnSecret: options.turnSecret, runHost: options.runHost,
    });
    void completion.catch(() => undefined);
    return { local, ready, published, completion, stop, proxy, control, failure, warning };
  }

  it('retries tunl.online three times by default before falling back to Pinggy once', async () => {
    const fallback = vi.fn();
    const diagnostic = vi.fn();
    await expect(runPublicShare({ signal: new AbortController().signal, ready: vi.fn(), fallback, diagnostic, retryDelayMs: 0 }))
      .rejects.toThrow('Pinggy test unavailable');
    expect(openers.tunl).toHaveBeenCalledTimes(4);
    expect(openers.pinggy).toHaveBeenCalledOnce();
    expect(openers.tunl.mock.invocationCallOrder[3]).toBeLessThan(openers.pinggy.mock.invocationCallOrder[0]);
    expect(diagnostic.mock.calls.flat()).toEqual([1, 2, 3].map((n) => expect.stringContaining(`第 ${n}/3 次重试`)));
    expect(fallback).toHaveBeenCalledExactlyOnceWith('tunl', 'pinggy', expect.any(Error));
  });

  it('publishes tunl.online on the first successful retry without trying Pinggy', async () => {
    const control = new AbortController();
    aborts.push(control);
    const origin = 'https://retry-room.tunl.online';
    const stop = vi.fn(async () => undefined);
    const open = vi.fn(async () => ({ origin, signal: new AbortController().signal, stop }));
    const verifySignal = vi.fn(async () => undefined).mockRejectedValueOnce(new Error('probe failure'));
    const primary = { name: 'tunl' as const, open, verifyHealth: vi.fn(async () => undefined), verifySignal };
    const secondOpen = vi.fn();
    const fallback = vi.fn();
    const ready = vi.fn(() => {
      expect(stop).toHaveBeenCalledOnce();
      expect(verifySignal).toHaveBeenCalledTimes(2);
      control.abort();
    });
    await runPublicShare({ signal: control.signal, ready, retryDelayMs: 0, fallback,
      providers: [primary, { ...primary, name: 'pinggy', open: secondOpen }] });
    expect(open).toHaveBeenCalledTimes(2);
    expect(ready).toHaveBeenCalledExactlyOnceWith(origin, 'tunl');
    expect(fallback).not.toHaveBeenCalled();
    expect(secondOpen).not.toHaveBeenCalled();
  });

  it('cancels during the retry delay without opening another tunnel', async () => {
    const control = new AbortController();
    aborts.push(control);
    const stop = vi.fn(async () => undefined);
    const open = vi.fn(async () => ({ origin: 'https://retry-room.tunl.online', signal: new AbortController().signal, stop }));
    const primary = { name: 'tunl' as const, open, verifyHealth: vi.fn(async () => { throw new Error('probe failure'); }),
      verifySignal: vi.fn(async () => undefined) };
    const secondOpen = vi.fn();
    const waiting = deferred<void>();
    const ready = vi.fn();
    const completion = runPublicShare({ signal: control.signal, ready, diagnostic: () => waiting.resolve(),
      providers: [primary, { ...primary, name: 'pinggy', open: secondOpen }] });
    void completion.catch(waiting.resolve);
    await waiting.promise;
    control.abort();
    await completion;
    expect(open).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
    expect(ready).not.toHaveBeenCalled();
    expect(secondOpen).not.toHaveBeenCalled();
  });

  it.each(['address', 'health', 'signal'] as const)('cleans up a failed tunl.online %s attempt before trying Pinggy', async (stage) => {
    const control = new AbortController();
    aborts.push(control);
    const primaryOrigin = 'https://test-room.tunl.online';
    const ready = vi.fn(() => control.abort());
    const stop = vi.fn(async () => undefined);
    const fallback = vi.fn();
    const failure = () => { throw new Error('test failure'); };
    const primary = {
      name: 'tunl' as const,
      open: vi.fn(async (_port: number) => {
        if (stage === 'address') failure();
        return { origin: primaryOrigin, signal: new AbortController().signal, stop };
      }),
      verifyHealth: vi.fn(async () => { if (stage === 'health') failure(); }),
      verifySignal: vi.fn(async () => { if (stage === 'signal') failure(); }),
    };
    const secondary = {
      name: 'pinggy' as const,
      open: vi.fn(async (port: number) => {
        expect(ready).not.toHaveBeenCalled();
        expect(port).toBe(primary.open.mock.calls[0][0]);
        if (stage !== 'address') expect(stop).toHaveBeenCalledTimes(4);
        const res = await fetch(`http://127.0.0.1:${port}/api/rooms`, { method: 'POST',
          body: JSON.stringify({ name: 'Host' }), headers: { origin: primaryOrigin, 'content-type': 'application/json' } });
        expect(res.status).toBe(403);
        return { origin: publicOrigin, signal: new AbortController().signal, stop: vi.fn(async () => undefined) };
      }),
      verifyHealth: vi.fn(async () => undefined),
      verifySignal: vi.fn(async () => undefined),
    };
    await runPublicShare({ signal: control.signal, ready, providers: [primary, secondary], fallback, retryDelayMs: 0 });
    expect(primary.open).toHaveBeenCalledTimes(4);
    expect(fallback).toHaveBeenCalledExactlyOnceWith('tunl', 'pinggy', expect.any(Error));
    expect(ready).toHaveBeenCalledExactlyOnceWith(publicOrigin, 'pinggy');
  });

  it('does not use Pinggy if the already published tunl.online tunnel disconnects', async () => {
    const control = new AbortController();
    aborts.push(control);
    const tunnelFailure = new AbortController();
    const firstOrigin = 'https://test-room.tunl.online';
    const expectedError = new Error('test disconnect');
    const warning = vi.fn();
    const fallback = vi.fn();
    const secondOpen = vi.fn();
    const primary = {
      name: 'tunl' as const,
      open: vi.fn(async () => ({ origin: firstOrigin, signal: tunnelFailure.signal, stop: vi.fn(async () => undefined) })),
      verifyHealth: vi.fn(async () => undefined),
      verifySignal: vi.fn(async () => undefined),
    };
    const ready = vi.fn(() => {
      expect(primary.verifyHealth).toHaveBeenCalledOnce();
      expect(primary.verifySignal).toHaveBeenCalledOnce();
      tunnelFailure.abort(expectedError);
    });
    await expect(runPublicShare({ signal: control.signal, ready, warning, fallback,
      providers: [primary, { ...primary, name: 'pinggy', open: secondOpen }] })).rejects.toBe(expectedError);
    expect(ready).toHaveBeenCalledExactlyOnceWith(firstOrigin, 'tunl');
    expect(warning).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
    expect(secondOpen).not.toHaveBeenCalled();
  });

  it('cancels the tunl initial probe without publishing or trying Pinggy', async () => {
    const control = new AbortController();
    aborts.push(control);
    const ready = vi.fn();
    const stop = vi.fn(async () => undefined);
    const secondOpen = vi.fn();
    const primary = {
      name: 'tunl' as const,
      open: vi.fn(async () => ({ origin: 'https://test-room.tunl.online', signal: new AbortController().signal, stop })),
      verifyHealth: vi.fn(async () => { control.abort(); }),
      verifySignal: vi.fn(async () => undefined),
    };
    await runPublicShare({ signal: control.signal, ready,
      providers: [primary, { ...primary, name: 'pinggy', open: secondOpen }] });
    expect(primary.verifySignal).not.toHaveBeenCalled();
    expect(primary.verifyHealth).toHaveBeenCalledOnce();
    expect(ready).not.toHaveBeenCalled();
    expect(secondOpen).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledOnce();
  });

  it('reports public WSS outage and recovery without closing or switching the published tunnel', async () => {
    const control = new AbortController();
    aborts.push(control);
    const ready = vi.fn();
    const stop = vi.fn(async () => undefined);
    const fallback = vi.fn();
    let checks = 0;
    let postPublishChecks = 0;
    const origin = 'https://test-room.tunl.online';
    const diagnostic = vi.fn((message: string) => {
      if (message.includes('已恢复')) {
        expect(stop).not.toHaveBeenCalled();
        control.abort();
      }
    });
    const primary = {
      name: 'tunl' as const,
      open: vi.fn(async () => ({ origin, signal: new AbortController().signal, stop })),
      verifyHealth: vi.fn(async () => undefined),
      verifySignal: vi.fn(async () => {
        checks++;
        if (ready.mock.calls.length && ++postPublishChecks <= 2) throw new Error('private-probe-output');
      }),
    };
    await runPublicShare({ signal: control.signal, ready, providers: [primary], diagnostic, fallback, monitorMs: 1 });
    expect(checks).toBe(4);
    expect(ready).toHaveBeenCalledExactlyOnceWith(origin, 'tunl');
    const messages = diagnostic.mock.calls.flat();
    expect(messages.filter((message) => message.includes('SSH 尚未报告退出'))).toEqual([expect.stringMatching(/WSS/)]);
    expect(messages.filter((message) => message.includes('已恢复'))).toHaveLength(1);
    expect(messages.join(' ')).not.toContain('private-probe-output');
    expect(fallback).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledOnce();
  });

  it.each([false, true])('verifies HTTPS and WSS before publishing with optional TURN: %s', async (withTurn) => {
    const checking = deferred<void>();
    const proceed = deferred<void>();
    const run = harness({
      ...(withTurn ? { turnUrls, turnSecret } : {}),
      verifySignal: async (origin, signal, local) => {
        await verifySignalUpgrade(new URL('/api/signal', local.replace(/^http:/, 'ws:')), origin, signal);
        checking.resolve();
        await proceed.promise;
      },
    });
    await checking.promise;
    expect(run.ready).not.toHaveBeenCalled();
    expect(run.proxy.verifyHealth).toHaveBeenCalledWith(publicOrigin, expect.any(String), expect.any(AbortSignal));
    expect(run.proxy.verifyHealth.mock.invocationCallOrder[0]).toBeLessThan(run.proxy.verifySignal.mock.invocationCallOrder[0]);
    proceed.resolve();
    expect(await run.published.promise).toBe(publicOrigin);
    const local = await run.local.promise;
    const signalUrl = new URL('/api/signal', local.replace(/^http:/, 'ws:'));
    await expect(verifySignalUpgrade(signalUrl, 'https://wrong.test', run.control.signal)).rejects.toThrow();
    async function post(path: string, body: unknown, origin = publicOrigin) {
      return fetch(`${local}${path}`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    }
    expect((await post('/api/rooms', { name: 'Blocked' }, local)).status).toBe(403);
    const created = await post('/api/rooms', { name: 'Host' });
    expect(created.status).toBe(201);
    const room = await created.json() as Session;
    const joined = await post(`/api/rooms/${room.roomId}/join`, { name: 'Guest', inviteToken: room.inviteToken });
    expect(joined.status).toBe(200);
    const guest = await joined.json() as Session;
    const ws = new WebSocket(signalUrl, { origin: publicOrigin });
    try {
      await once(ws, 'open');
      const message = once(ws, 'message');
      ws.send(JSON.stringify({ type: 'hello', roomId: guest.roomId, sessionToken: guest.sessionToken }));
      const [data] = await message;
      const welcome = JSON.parse(data.toString());
      expect(welcome.type).toBe('welcome');
      expect(welcome.iceServers).toHaveLength(withTurn ? 2 : 1);
      expect(welcome.iceServers[0]).toEqual({ urls: ['stun:stun.example.org:3478'] });
      if (withTurn) {
        const relay = welcome.iceServers[1];
        expect(relay.urls).toEqual(['turn:turn.example.org:3478', 'turns:turn.example.org:5349']);
        expect(relay.username).toMatch(new RegExp(`^\\d+:${guest.memberId}$`));
        expect(relay.credential).toBe(createHmac('sha1', turnSecret).update(relay.username).digest('base64'));
        expect(data.toString()).not.toContain(turnSecret);
      }
      expect(welcome).not.toHaveProperty('tunnelMinutes');
      const closed = once(ws, 'close');
      run.control.abort();
      await run.completion;
      await closed;
      expect(run.stop).toHaveBeenCalledTimes(1);
      await expect(fetch(`${local}/api/health`)).rejects.toThrow();
    } finally { ws.terminate(); }
  });

  it('rejects TURN URLs without a secret before opening the tunnel', async () => {
    const run = harness({ turnUrls, verifyHealth: async () => { throw new Error('Unexpected health probe'); } });
    await expect(run.completion).rejects.toThrow('TURN_SECRET');
    expect(run.proxy.open).not.toHaveBeenCalled();
    expect(run.ready).not.toHaveBeenCalled();
  });

  it('notifies the terminal and authenticated room users, including late arrivals', async () => {
    const run = harness({ expiresAt: Date.now() + 3 * 60_000 + 30_000 });
    await run.published.promise;
    expect(run.warning).toHaveBeenCalledExactlyOnceWith(4);
    const local = await run.local.promise;
    const response = await fetch(`${local}/api/rooms`, { method: 'POST',
      headers: { origin: publicOrigin, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Late arrival' }) });
    const session = await response.json() as Session;
    const ws = new WebSocket(`${local.replace(/^http:/, 'ws:')}/api/signal`, { origin: publicOrigin });
    try {
      await once(ws, 'open');
      const message = once(ws, 'message');
      ws.send(JSON.stringify({ type: 'hello', roomId: session.roomId, sessionToken: session.sessionToken }));
      const [data] = await message;
      expect(JSON.parse(data.toString())).toMatchObject({ type: 'welcome', tunnelMinutes: 4 });
    } finally {
      ws.terminate();
      run.control.abort();
      await run.completion;
    }
  });

  it.each(['HTTPS', 'WSS'] as const)('does not publish on a %s probe failure or start another tunnel', async (stage) => {
    const fail = async () => { throw new Error('probe failed'); };
    const run = harness(stage === 'HTTPS' ? { verifyHealth: fail } : { verifySignal: fail });
    await expect(run.completion).rejects.toThrow(stage);
    expect(run.ready).not.toHaveBeenCalled();
    expect(run.proxy.open).toHaveBeenCalledTimes(1);
    expect(run.proxy.verifySignal).toHaveBeenCalledTimes(stage === 'HTTPS' ? 0 : 1);
    expect(run.stop).toHaveBeenCalledTimes(1);
    await expect(fetch(`${await run.local.promise}/api/health`)).rejects.toThrow();
  });

  it('cancels a pending probe and closes the service without publishing', async () => {
    const checking = deferred<void>();
    const run = harness({ verifyHealth: (_origin, _proof, signal) => {
      checking.resolve();
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    } });
    await checking.promise;
    run.control.abort();
    await run.completion;
    expect(run.ready).not.toHaveBeenCalled();
    expect(run.stop).toHaveBeenCalledTimes(1);
    await expect(fetch(`${await run.local.promise}/api/health`)).rejects.toThrow();
  });

  function post(entry: string, path: string, body: unknown, origin = entry, host?: string) {
    return fetch(`${entry}${path}`, { method: 'POST', headers: { origin, 'content-type': 'application/json',
      ...(host && { host }) }, body: JSON.stringify(body) });
  }

  async function connect(entry: string, origin: string, session: Session, localAccess?: string, native = false) {
    const ws = new WebSocket(`${entry.replace(/^http:/, 'ws:')}/api/signal`, { origin });
    const events: ServerMessage[] = [];
    ws.on('message', (data) => events.push(JSON.parse(data.toString()) as ServerMessage));
    await once(ws, 'open');
    const send = (message: ClientMessage) => ws.send(JSON.stringify(message));
    send(native ? { type: 'native_hello', roomId: session.roomId, sessionToken: session.sessionToken }
      : { type: 'hello', roomId: session.roomId, sessionToken: session.sessionToken, localAccess });
    return { ws, events, send };
  }

  it('opens the original room entry, then publishes on behalf of the same member only on request', async () => {
    const started = deferred<ManagedHostRoom>();
    const runHost = vi.fn(async (host: ManagedHostRoom) => {
      started.resolve(host);
      await new Promise<void>((resolve) => host.signal.addEventListener('abort', () => resolve(), { once: true }));
    });
    const run = harness({ runHost });
    await run.published.promise;
    const entry = new URL(run.ready.mock.calls[0][2]);
    const local = entry.origin;
    const publicEntry = await run.local.promise;
    const token = new URLSearchParams(entry.hash.slice(1)).get('local');
    expect(local).not.toBe(publicEntry);
    expect(run.proxy.verifySignal).toHaveBeenCalledOnce();
    expect(runHost).not.toHaveBeenCalled();
    expect((await post(publicEntry, '/api/local-access', { token }, local, entry.host)).status).toBe(404);
    const accessResponse = await post(local, '/api/local-access', { token });
    expect(accessResponse.status).toBe(200);
    const access = await accessResponse.json() as LocalAccess;
    expect(access.publicOrigin).toBe(publicOrigin);
    expect((await post(local, '/api/local-access', { token })).status).toBe(403);
    const owner = await (await post(local, '/api/rooms', { name: '共享者本人' })).json() as Session;
    const viewer = await (await post(publicEntry, `/api/rooms/${owner.roomId}/join`,
      { name: '访客', inviteToken: owner.inviteToken }, publicOrigin)).json() as Session;
    const browser = await connect(local, local, owner, access.accessToken);
    const guest = await connect(publicEntry, publicOrigin, viewer, access.accessToken);
    await expect.poll(() => browser.events[0]).toMatchObject({ type: 'welcome', nativeAvailable: true });
    await expect.poll(() => guest.events[0]?.type).toBe('welcome');
    expect(guest.events[0]).not.toHaveProperty('nativeAvailable');
    guest.send({ type: 'native_start' });
    guest.send({ type: 'chat', text: '测试' });
    await expect.poll(() => browser.events.find(({ type }) => type === 'chat')).toBeDefined();
    expect(runHost).not.toHaveBeenCalled();

    browser.send({ type: 'native_start' });
    const launch = await started.promise;
    expect(launch).toMatchObject({ attached: true, signalOrigin: local, session: { roomId: owner.roomId, memberId: owner.memberId } });
    expect(launch.session.sessionToken).not.toBe(owner.sessionToken);
    const impostor = await connect(publicEntry, publicOrigin, launch.session, undefined, true);
    await expect.poll(() => impostor.events[0]).toMatchObject({ type: 'error', code: 'invalid_session' });
    const host = await connect(local, local, launch.session, undefined, true);
    host.send({ type: 'sharing', sharing: true });
    const share = () => guest.events.filter((event) => event.type === 'members').at(-1)?.members.find((member) => member.id === owner.memberId);
    await expect.poll(share).toMatchObject({ name: '共享者本人', nativeHost: true, sharing: true });
    expect(guest.events.filter((event) => event.type === 'members').at(-1)?.members).toHaveLength(2);
    const publication = share()!;
    expect(publication.connectionId).not.toBe(publication.nativeConnectionId);
    const sourceId = randomUUID();
    const shareId = publication.shareId!;
    host.send({ type: 'control_state', sourceId, shareId, status: 'available' });
    await expect.poll(() => share()?.remoteControl?.status).toBe('available');

    const range = { requestId: randomUUID(), sourceId, shareId };
    guest.send({ type: 'control_request', to: owner.memberId, toConnectionId: publication.nativeConnectionId!, ...range });
    const request = () => host.events.find((event) => event.type === 'control_request');
    await expect.poll(request).toMatchObject({ from: viewer.memberId, ...range });
    const watcher = request()!;
    const resultTarget = { to: watcher.from, toConnectionId: watcher.fromConnectionId, ...range };
    host.send({ type: 'operator_pending', ...resultTarget });
    await expect.poll(() => browser.events.at(-1)).toMatchObject({ type: 'native_status', request: { requestId: range.requestId, name: '访客' } });
    guest.send({ type: 'native_decision', requestId: range.requestId, approved: true });
    browser.send({ type: 'native_decision', requestId: randomUUID(), approved: true });
    expect(host.events.filter(({ type }) => type === 'operator_decision')).toHaveLength(0);
    browser.send({ type: 'native_decision', requestId: range.requestId, approved: true });
    await expect.poll(() => host.events.filter(({ type }) => type === 'operator_decision')).toEqual([
      { type: 'operator_decision', requestId: range.requestId, approved: true },
    ]);
    host.send({ type: 'control_result', ...resultTarget, status: 'allowed' });
    await expect.poll(() => guest.events.find(({ type }) => type === 'control_result')).toMatchObject({ ...range, status: 'allowed' });
    await expect.poll(() => browser.events.at(-1)).toMatchObject({ type: 'native_status', controller: '访客' });
    browser.send({ type: 'native_stop_control' });
    await expect.poll(() => host.events.find(({ type }) => type === 'operator_stop')).toBeDefined();
    browser.send({ type: 'native_stop' });
    await expect.poll(share).toMatchObject({ name: '共享者本人', sharing: false, shareId: null });
    expect(launch.signal.aborted).toBe(true);
    expect(run.stop).not.toHaveBeenCalled();
    expect((await fetch(`${publicEntry}/api/health`)).ok).toBe(true);
    run.failure.abort(new Error('模拟隧道退出'));
    await expect(run.completion).rejects.toThrow('模拟隧道退出');
    expect(run.stop).toHaveBeenCalledOnce();
    await expect(fetch(`${local}/api/health`)).rejects.toThrow();
  });

  it('reports a failed Host in the same room and keeps sharing service running', async () => {
    const failure = vi.fn(async () => { throw new Error('模拟 Host 启动失败'); });
    const run = harness({ runHost: failure });
    await run.published.promise;
    const entry = new URL(run.ready.mock.calls[0][2]);
    const token = new URLSearchParams(entry.hash.slice(1)).get('local');
    const access = await (await post(entry.origin, '/api/local-access', { token })).json() as LocalAccess;
    const session = await (await post(entry.origin, '/api/rooms', { name: '共享者本人' })).json() as Session;
    const browser = await connect(entry.origin, entry.origin, session, access.accessToken);
    browser.send({ type: 'native_start' });
    await expect.poll(() => browser.events.at(-1)).toMatchObject({ type: 'native_status', phase: 'idle', error: expect.stringContaining('已退出') });
    expect(failure).toHaveBeenCalledOnce();
    expect(run.stop).not.toHaveBeenCalled();
    run.control.abort();
    await run.completion;
  });

  it('does not offer administrator fallback through a temporary tunnel', async () => {
    const runHost = vi.fn(async (_host: ManagedHostRoom) => { throw new MissingLinkedTokenError(); });
    const run = harness({ runHost });
    await run.published.promise;
    const entry = new URL(run.ready.mock.calls[0][2]);
    const token = new URLSearchParams(entry.hash.slice(1)).get('local');
    const access = await (await post(entry.origin, '/api/local-access', { token })).json() as LocalAccess;
    const session = await (await post(entry.origin, '/api/rooms', { name: '共享者' })).json() as Session;
    const browser = await connect(entry.origin, entry.origin, session, access.accessToken);
    browser.send({ type: 'native_start' });
    await expect.poll(() => browser.events.at(-1)).toMatchObject({ type: 'native_status', phase: 'idle', error: expect.stringContaining('临时隧道') });
    expect(browser.events.every((event) => !('adminFallbackId' in event))).toBe(true);
    expect(runHost.mock.calls[0][0].allowAdminFallback).toBeUndefined();
    browser.send({ type: 'native_start', adminFallbackId: randomUUID() });
    await expect.poll(() => browser.events.at(-1)).toMatchObject({ error: expect.stringContaining('已失效') });
    expect(runHost).toHaveBeenCalledOnce();
    run.control.abort();
    await run.completion;
  });

  it('requires a fresh, single-use confirmation from the original local connection', async () => {
    const runHost = vi.fn(async (host: ManagedHostRoom) => {
      if (!host.allowAdminFallback) throw new MissingLinkedTokenError();
      host.ready(true);
      await new Promise<void>((resolve) => host.signal.addEventListener('abort', () => resolve(), { once: true }));
    });
    const operator = localOperator(runHost, () => publicOrigin, true);
    const { app } = await buildServer(readConfig({ REMOTE_CONTROL: '1', PUBLIC_ORIGINS: publicOrigin }, false), undefined, undefined, operator.config);
    const regular = await app.listen({ host: '127.0.0.1', port: 0 });
    try {
      await operator.listen(app.server);
      const entry = new URL(operator.entryURL());
      const local = entry.origin;
      const token = new URLSearchParams(entry.hash.slice(1)).get('local');
      const access = await (await post(local, '/api/local-access', { token })).json() as LocalAccess;
      const owner = await (await post(local, '/api/rooms', { name: '共享者' })).json() as Session;
      const viewer = await (await post(regular, `/api/rooms/${owner.roomId}/join`,
        { name: '访客', inviteToken: owner.inviteToken }, publicOrigin)).json() as Session;
      let browser = await connect(local, local, owner, access.accessToken);
      const guest = await connect(regular, publicOrigin, viewer, access.accessToken);
      const latestStatus = () => browser.events.filter((event) => event.type === 'native_status').at(-1);
      const offer = async () => {
        const previous = latestStatus()?.adminFallbackId;
        browser.send({ type: 'native_start' });
        await expect.poll(() => latestStatus()?.adminFallbackId).toEqual(expect.any(String));
        const id = latestStatus()!.adminFallbackId!;
        expect(id).not.toBe(previous);
        return id;
      };
      const sendConfirmation = (adminFallbackId: string) => browser.send({ type: 'native_start', adminFallbackId });
      const cancelled = await offer();
      expect(runHost).toHaveBeenCalledTimes(1);
      guest.send({ type: 'native_start', adminFallbackId: cancelled });
      guest.send({ type: 'chat', text: '访客未获得本机权限' });
      await expect.poll(() => browser.events.some(({ type }) => type === 'chat')).toBe(true);
      expect(guest.events.every(({ type }) => type !== 'native_status')).toBe(true);
      expect(runHost).toHaveBeenCalledTimes(1);
      browser.send({ type: 'native_stop' });
      await expect.poll(() => latestStatus()?.adminFallbackId).toBeUndefined();
      sendConfirmation(cancelled);
      await expect.poll(() => latestStatus()?.error).toContain('已失效');
      expect(runHost).toHaveBeenCalledTimes(1);

      const stale = await offer();
      browser = await connect(local, local, owner, access.accessToken);
      sendConfirmation(stale);
      await expect.poll(() => latestStatus()?.error).toContain('已失效');
      expect(runHost).toHaveBeenCalledTimes(2);

      const accepted = await offer();
      sendConfirmation(accepted);
      await expect.poll(() => latestStatus()?.administrator).toBe(true);
      expect(runHost).toHaveBeenCalledTimes(4);
      expect(runHost.mock.calls.map(([host]) => host.allowAdminFallback)).toEqual([undefined, undefined, undefined, true]);
      sendConfirmation(accepted);
      await expect.poll(() => latestStatus()?.error).toContain('已失效');
      expect(runHost).toHaveBeenCalledTimes(4);
      browser.send({ type: 'native_stop' });
      await expect.poll(latestStatus).toEqual({ type: 'native_status', phase: 'idle' });
      expect(runHost.mock.calls[3][0].signal.aborted).toBe(true);
    } finally {
      for (const socket of app.websocketServer.clients) socket.terminate();
      await Promise.all([app.close(), operator.close()]);
    }
  });

  it('closes the local service if the tunnel exits unexpectedly', async () => {
    const run = harness();
    await run.published.promise;
    run.failure.abort(new Error('模拟隧道退出'));
    await expect(run.completion).rejects.toThrow('模拟隧道退出');
    expect(run.stop).toHaveBeenCalledTimes(1);
    await expect(fetch(`${await run.local.promise}/api/health`)).rejects.toThrow();
  });
});
