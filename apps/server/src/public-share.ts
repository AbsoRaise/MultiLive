import { addAbortListener } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { readConfig } from '#config';
import { buildServer } from '#server';
import { openQuickTunnel, QuickTunnelProvisioningError, verifyQuickTunnel } from './quick-tunnel.ts';
import type { PublicTunnel, TunnelProvider } from './quick-tunnel.ts';

const defaultProxy: TunnelProvider = { open: openQuickTunnel, verify: verifyQuickTunnel };
const defaultStun = 'stun:stun.cloudflare.com:3478,stun:stun.l.google.com:19302';
const startupLimitMs = 60_000;
const cooldownMs = 60_000;

async function prepareTunnel(proxy: TunnelProvider, port: number, signal: AbortSignal) {
  const timeout = AbortSignal.timeout(startupLimitMs);
  const startup = AbortSignal.any([signal, timeout]);
  let tunnel: PublicTunnel | undefined;
  try {
    startup.throwIfAborted();
    tunnel = await proxy.open(port, startup);
    await proxy.verify(tunnel.origin, AbortSignal.any([startup, tunnel.signal]));
    startup.throwIfAborted();
    tunnel.signal.throwIfAborted();
    return tunnel;
  } catch (error) {
    await tunnel?.stop();
    signal.throwIfAborted();
    if (tunnel?.signal.aborted) throw tunnel.signal.reason;
    if (timeout.aborted) throw new Error('临时公网地址未能在 60 秒内就绪，请检查网络后重试。', { cause: error });
    throw error;
  }
}

function waitForAbort(signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => { addAbortListener(signal, () => resolve()); });
}

export async function runPublicShare({
  signal, ready, staticRoot, proxy = defaultProxy, stunUrls = defaultStun, onRetry,
  waitBeforeRetry = (retrySignal) => delay(cooldownMs, undefined, { signal: retrySignal }),
}: {
  signal: AbortSignal;
  ready: (origin: string) => void;
  staticRoot?: string;
  proxy?: TunnelProvider;
  stunUrls?: string;
  onRetry?: (seconds: number) => void;
  waitBeforeRetry?: (signal: AbortSignal) => Promise<void>;
}) {
  if (signal.aborted) return;
  const config = readConfig({ STUN_URLS: stunUrls }, false);
  // Never trust forwarded headers as the browser origin, or expose a pre-existing local server.
  let publicOrigin: string | undefined;
  const { app } = await buildServer({ ...config, allowsOrigin: (origin) => origin === publicOrigin }, staticRoot);
  let tunnel: PublicTunnel | undefined;
  try {
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('没有取得本机房间服务端口。');
    try {
      tunnel = await prepareTunnel(proxy, address.port, signal);
    } catch (error) {
      if (!(error instanceof QuickTunnelProvisioningError) || error.status !== 429) throw error;
      signal.throwIfAborted();
      onRetry?.(cooldownMs / 1000);
      await waitBeforeRetry(signal);
      tunnel = await prepareTunnel(proxy, address.port, signal);
    }
    signal.throwIfAborted();
    tunnel.signal.throwIfAborted();
    publicOrigin = tunnel.origin;
    ready(tunnel.origin);
    await waitForAbort(AbortSignal.any([signal, tunnel.signal]));
    if (!signal.aborted) tunnel.signal.throwIfAborted();
  } catch (error) {
    if (signal.aborted) return;
    throw error;
  } finally {
    for (const socket of app.websocketServer.clients) socket.terminate();
    const closing = app.close();
    app.server.closeAllConnections();
    await Promise.all([closing, tunnel?.stop()]);
  }
}
