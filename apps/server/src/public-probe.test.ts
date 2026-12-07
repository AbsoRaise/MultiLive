import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterEach, expect, it, vi } from 'vitest';
import { verifyPublicHealth, verifySignalUpgrade } from './public-probe.ts';

const origin = 'https://probe.example.test';
const signal = () => AbortSignal.timeout(200);

afterEach(() => vi.unstubAllGlobals());

it('reports an upstream HTTP 503 without retrying or exposing its response body in single-attempt mode', async () => {
  const fetch = vi.fn(async () => new Response('private error page with URL and IP', { status: 503 }));
  vi.stubGlobal('fetch', fetch);
  await expect(verifyPublicHealth(origin, 'proof', signal(), true)).rejects.toThrow(/^HTTP 503$/);
  expect(fetch).toHaveBeenCalledOnce();
});

it('rejects a successful HTTP response from the wrong instance in single-attempt mode', async () => {
  const fetch = vi.fn(async () => new Response('{"ok":true}', { headers: { 'x-multilive-health': 'wrong' } }));
  vi.stubGlobal('fetch', fetch);
  await expect(verifyPublicHealth(origin, 'proof', signal(), true)).rejects.toThrow(/健康标记不匹配/);
  expect(fetch).toHaveBeenCalledOnce();
});

it('reports the WebSocket upgrade rejection status without exposing headers or body', async () => {
  const server = createServer((_request, response) => {
    response.writeHead(503, { 'x-private-detail': 'private token' }).end('private error page');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  try {
    if (!address || typeof address === 'string') throw new Error('missing test listener');
    await expect(verifySignalUpgrade(new URL(`ws://127.0.0.1:${address.port}/api/signal`), origin,
      AbortSignal.timeout(1_000))).rejects.toThrow(/^HTTP 503$/);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
