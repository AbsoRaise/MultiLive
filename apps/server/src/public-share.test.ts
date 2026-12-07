import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { Session } from '@multi-live/protocol';
import type { ManagedHostRoom } from './remote-share.ts';
import { runPublicShare } from './public-share.ts';
import { verifyPublicHealth, verifySignalUpgrade } from './public-probe.ts';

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

  it('connects the managed Host locally and lets guests join the same room with the public origin', async () => {
    const started = deferred<ManagedHostRoom>();
    const run = harness({ runHost: async (host) => {
      started.resolve(host);
      await new Promise<void>((resolve) => host.signal.addEventListener('abort', () => resolve(), { once: true }));
    } });
    const host = await started.promise;
    expect(host.publicOrigin).toBe(publicOrigin);
    expect(host.signalOrigin).toBe(await run.local.promise);
    expect(run.proxy.verifySignal).toHaveBeenCalledOnce();
    expect(run.ready).not.toHaveBeenCalled();
    const local = host.signalOrigin;
    const signalUrl = new URL('/api/signal', local.replace(/^http:/, 'ws:'));
    const localPost = await fetch(`${local}/api/rooms`, {
      method: 'POST', headers: { origin: local, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Blocked' }),
    });
    expect(localPost.status).toBe(403);
    const res = await fetch(`${local}/api/rooms/${host.session.roomId}/join`, {
      method: 'POST', headers: { origin: publicOrigin, 'content-type': 'application/json' },
      body: JSON.stringify({ name: '访客', inviteToken: host.session.inviteToken }),
    });
    expect(res.status).toBe(200);
    const guest = await res.json() as Session;
    async function connect(origin: string, session: Session) {
      const ws = new WebSocket(signalUrl, { origin });
      try {
        await once(ws, 'open');
        const next = once(ws, 'message');
        ws.send(JSON.stringify({ type: 'hello', roomId: session.roomId, sessionToken: session.sessionToken }));
        const [data] = await next;
        return JSON.parse(data.toString());
      } finally { ws.terminate(); }
    }
    expect(await connect(publicOrigin, host.session)).toMatchObject({ type: 'error', code: 'invalid_session' });
    expect(await connect(local, guest)).toMatchObject({ type: 'error', code: 'invalid_session' });
    expect(await connect(local, host.session)).toMatchObject({ type: 'welcome', members: [
      expect.objectContaining({ id: host.session.memberId, nativeHost: true, online: true }),
      expect.objectContaining({ id: guest.memberId }),
    ] });
    expect(await connect(publicOrigin, guest)).toMatchObject({ type: 'welcome' });
    host.ready();
    expect(run.ready).toHaveBeenCalledExactlyOnceWith(publicOrigin, 'pinggy',
      `https://${new URL(publicOrigin).host}/#invite=${host.session.roomId}.${host.session.inviteToken}`);
    expect(run.ready.mock.calls.flat().join(' ')).not.toContain(host.session.sessionToken);
    const disconnect = new Error('模拟隧道退出');
    run.failure.abort(disconnect);
    await expect(run.completion).rejects.toBe(disconnect);
    expect(host.signal.aborted).toBe(true);
    expect(run.stop).toHaveBeenCalledOnce();
  });

  it('starts the Host only after the fallback provider passes both probes', async () => {
    const unavailable = {
      name: 'tunl' as const,
      open: vi.fn(async () => { throw new Error('tunl unavailable'); }),
      verifyHealth: vi.fn(async () => undefined),
      verifySignal: vi.fn(async () => undefined),
    };
    const pinggy = {
      ...unavailable, name: 'pinggy' as const,
      open: vi.fn(async () => ({ origin: publicOrigin, signal: new AbortController().signal, stop: async () => undefined })),
      verifySignal: vi.fn(async () => undefined),
    };
    const ready = vi.fn();
    const runHost = vi.fn(async (host: ManagedHostRoom) => {
      expect(host.publicOrigin).toBe(publicOrigin);
      expect(pinggy.verifySignal).toHaveBeenCalledOnce();
      host.ready();
    });
    await runPublicShare({ signal: new AbortController().signal, ready, retryDelayMs: 0, providers: [unavailable, pinggy], runHost });
    expect(unavailable.open).toHaveBeenCalledTimes(4);
    expect(runHost).toHaveBeenCalledOnce();
    expect(ready).toHaveBeenCalledExactlyOnceWith(publicOrigin, 'pinggy', expect.stringContaining(`${publicOrigin}/#invite=`));
  });

  it('cleans up without publishing when the Host fails before becoming ready', async () => {
    const failure = new Error('模拟 Host 启动失败');
    const run = harness({ runHost: async () => { throw failure; } });
    await expect(run.completion).rejects.toBe(failure);
    expect(run.ready).not.toHaveBeenCalled();
    expect(run.stop).toHaveBeenCalledOnce();
    await expect(fetch(`${await run.local.promise}/api/health`)).rejects.toThrow();
  });

  it('cancels the Host while waiting for local consent without publishing an invite', async () => {
    const waiting = deferred<AbortSignal>();
    const run = harness({ runHost: async ({ signal, ready }) => {
      waiting.resolve(signal);
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      ready(); // A late readiness notification must not publish an invitation.
    } });
    const hostSignal = await waiting.promise;
    run.control.abort();
    await run.completion;
    expect(hostSignal.aborted).toBe(true);
    expect(run.ready).not.toHaveBeenCalled();
    expect(run.stop).toHaveBeenCalledOnce();
  });

  it('closes the tunnel when the ready Host stops sharing', async () => {
    const run = harness({ runHost: async ({ ready }) => { ready(); } });
    await run.completion;
    expect(run.ready).toHaveBeenCalledOnce();
    expect(run.stop).toHaveBeenCalledOnce();
    await expect(fetch(`${await run.local.promise}/api/health`)).rejects.toThrow();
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
