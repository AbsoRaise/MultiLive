import { once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { Session } from '@multi-live/protocol';
import { runPublicShare } from './public-share.ts';
import { verifyPublicHealth, verifySignalUpgrade } from './public-probe.ts';

const publicOrigin = 'https://test-room-123.lhr.life';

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
        return { origin: publicOrigin, signal: failure.signal, stop };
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
    ready.mockImplementationOnce(published.resolve);
    const completion = runPublicShare({ signal: control.signal, ready, proxy, stunUrls: 'stun:stun.example.org:3478' });
    void completion.catch(() => undefined);
    return { local, ready, published, completion, stop, proxy, control, failure };
  }

  it('verifies HTTPS before WSS and publishes only after the real signal route upgrades', async () => {
    const checking = deferred<void>();
    const proceed = deferred<void>();
    const run = harness({ verifySignal: async (origin, signal, local) => {
      await verifySignalUpgrade(new URL('/api/signal', local.replace(/^http:/, 'ws:')), origin, signal);
      checking.resolve();
      await proceed.promise;
    } });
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
      expect(JSON.parse(data.toString())).toMatchObject({ type: 'welcome', iceServers: [{ urls: ['stun:stun.example.org:3478'] }] });
      const closed = once(ws, 'close');
      run.control.abort();
      await run.completion;
      await closed;
      expect(run.stop).toHaveBeenCalledTimes(1);
      await expect(fetch(`${local}/api/health`)).rejects.toThrow();
    } finally { ws.terminate(); }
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

  it('closes the local service if the tunnel exits unexpectedly', async () => {
    const run = harness();
    await run.published.promise;
    run.failure.abort(new Error('模拟隧道退出'));
    await expect(run.completion).rejects.toThrow('模拟隧道退出');
    expect(run.stop).toHaveBeenCalledTimes(1);
    await expect(fetch(`${await run.local.promise}/api/health`)).rejects.toThrow();
  });
});
