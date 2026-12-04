import { once } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { Session } from '@multi-live/protocol';
import { parseQuickTunnelOrigin, QuickTunnelProvisioningError } from './quick-tunnel.ts';
import type { TunnelProvider } from './quick-tunnel.ts';
import { runPublicShare } from './public-share.ts';

const publicOrigin = 'https://test-room-123.trycloudflare.com';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

it('accepts a Cloudflare announcement but not a hostname suffix, path or credentials', () => {
  expect(parseQuickTunnelOrigin(`INF |  ${publicOrigin}  |`)).toBe(publicOrigin);
  for (const invalid of [
    `${publicOrigin}.example.org`, `${publicOrigin}/checkout`, `${publicOrigin}@example.org`,
    `http://test-room-123.trycloudflare.com`, 'https://trycloudflare.com',
    'https://-bad.trycloudflare.com', `${publicOrigin}:443`,
  ]) expect(parseQuickTunnelOrigin(`INF | ${invalid} |`)).toBeUndefined();
});

describe('public share', () => {
  const aborts: AbortController[] = [];
  afterEach(() => { for (const abort of aborts.splice(0)) abort.abort(); });

  function harness(verify: (origin: string, signal: AbortSignal) => Promise<void> = async () => undefined) {
    const control = new AbortController();
    aborts.push(control);
    const local = deferred<string>();
    const ready = deferred<string>();
    const failure = new AbortController();
    const stop = vi.fn(async () => undefined);
    const proxy = {
      open: async (port: number) => {
        local.resolve(`http://127.0.0.1:${port}`);
        return { origin: publicOrigin, signal: failure.signal, stop };
      },
      verify: vi.fn(verify),
    };
    const completion = runPublicShare({ signal: control.signal, ready: ready.resolve, proxy, stunUrls: 'stun:stun.example.org:3478' });
    void completion.catch(() => undefined);
    return { local, ready, completion, stop, proxy, control, failure };
  }

  it('publishes the announced origin, admits an invited guest and closes the active connection on stop', async () => {
    const run = harness();
    expect(await run.ready.promise).toBe(publicOrigin);
    expect(run.proxy.verify).toHaveBeenCalledWith(publicOrigin, expect.any(AbortSignal));
    const local = await run.local.promise;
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
    const ws = new WebSocket(`${local.replace(/^http:/, 'ws:')}/api/signal`, { origin: publicOrigin });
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

  it('does not publish an unverified endpoint and shuts down if the user cancels startup', async () => {
    const checking = deferred<void>();
    const run = harness((_origin, signal) => {
      checking.resolve();
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    });
    await checking.promise;
    run.control.abort();
    await run.completion;
    expect(await Promise.race([run.ready.promise, Promise.resolve('not announced')])).toBe('not announced');
    expect(run.stop).toHaveBeenCalledTimes(1);
    await expect(fetch(`${await run.local.promise}/api/health`)).rejects.toThrow();
  });

  it('waits before retrying the actual provisioning 429 and publishes only after verification', async () => {
    const rateLimited = new QuickTunnelProvisioningError(429, 'Tunnelstore request failed');
    const control = new AbortController();
    aborts.push(control);
    const waiting = deferred<number>();
    const proceed = deferred<void>();
    const ready = deferred<string>();
    const stop = vi.fn(async () => undefined);
    const open = vi.fn<TunnelProvider['open']>()
      .mockRejectedValueOnce(rateLimited)
      .mockResolvedValue({ origin: publicOrigin, signal: new AbortController().signal, stop });
    const verify = vi.fn(async () => undefined);
    const completion = runPublicShare({ signal: control.signal, ready: ready.resolve, proxy: { open, verify },
      onRetry: waiting.resolve, waitBeforeRetry: () => proceed.promise });
    void completion.catch(() => undefined);
    expect(await waiting.promise).toBe(60);
    expect(open).toHaveBeenCalledTimes(1);
    expect(verify).not.toHaveBeenCalled();
    proceed.resolve();
    expect(await ready.promise).toBe(publicOrigin);
    expect(open).toHaveBeenCalledTimes(2);
    expect(open.mock.calls[1][0]).toBe(open.mock.calls[0][0]);
    expect(verify).toHaveBeenCalledTimes(1);
    control.abort();
    await completion;
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it.each([429, 403])('stops after a bounded number of failed allocations (HTTP %i)', async (status) => {
    const error = new QuickTunnelProvisioningError(status, `failure ${status}`);
    const open = vi.fn<TunnelProvider['open']>().mockRejectedValue(error);
    const verify = vi.fn(async () => undefined);
    const ready = vi.fn();
    await expect(runPublicShare({ signal: new AbortController().signal, ready, proxy: { open, verify },
      waitBeforeRetry: async () => undefined })).rejects.toThrow(`failure ${status}`);
    expect(open).toHaveBeenCalledTimes(status === 429 ? 2 : 1);
    expect(verify).not.toHaveBeenCalled();
    expect(ready).not.toHaveBeenCalled();
  });

  it('cancels during the cooldown without a second allocation request', async () => {
    const control = new AbortController();
    aborts.push(control);
    const open = vi.fn<TunnelProvider['open']>().mockRejectedValue(new QuickTunnelProvisioningError(429, 'Try later'));
    await runPublicShare({ signal: control.signal, ready: vi.fn(), proxy: { open, verify: vi.fn() }, onRetry: () => control.abort() });
    expect(open).toHaveBeenCalledTimes(1);
  });

  it('closes the local service if the tunnel exits unexpectedly', async () => {
    const run = harness();
    await run.ready.promise;
    run.failure.abort(new Error('模拟隧道退出'));
    await expect(run.completion).rejects.toThrow('模拟隧道退出');
    expect(run.stop).toHaveBeenCalledTimes(1);
    await expect(fetch(`${await run.local.promise}/api/health`)).rejects.toThrow();
  });
});
