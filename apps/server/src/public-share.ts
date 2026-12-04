import { randomBytes } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { readConfig } from '#config';
import { buildServer } from '#server';
import { openPinggy } from './pinggy.ts';
import type { PublicTunnel } from './pinggy.ts';
import { scheduleTunnelReminders } from './tunnel-reminders.ts';
import { verifyPublicHealth, verifyPublicSignal } from './public-probe.ts';

type TunnelProvider = {
  open: (port: number, signal: AbortSignal) => Promise<PublicTunnel>;
  verifyHealth: (origin: string, proof: string, signal: AbortSignal) => Promise<void>;
  verifySignal: (origin: string, signal: AbortSignal) => Promise<void>;
};

const defaultProxy: TunnelProvider = { open: openPinggy, verifyHealth: verifyPublicHealth, verifySignal: verifyPublicSignal };
const defaultStun = 'stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302';

function waitForAbort(signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => { addAbortListener(signal, () => resolve()); });
}

export async function runPublicShare({ signal, ready, staticRoot, proxy = defaultProxy, stunUrls = defaultStun, turnUrls, turnSecret, warning }: {
  signal: AbortSignal;
  ready: (origin: string) => void;
  staticRoot?: string;
  proxy?: TunnelProvider;
  stunUrls?: string;
  turnUrls?: string;
  turnSecret?: string;
  warning?: (minutes: number) => void;
}) {
  if (signal.aborted) return;
  const config = readConfig({ STUN_URLS: stunUrls, TURN_URLS: turnUrls, TURN_SECRET: turnSecret }, false);
  const healthProof = randomBytes(16).toString('hex');
  // Never trust forwarded headers as the browser origin, or expose a pre-existing local server.
  let publicOrigin: string | undefined;
  const { app, warnTunnelExpiration } = await buildServer({ ...config, allowsOrigin: (origin) => origin === publicOrigin }, staticRoot, healthProof);
  let tunnel: PublicTunnel | undefined;
  let stopReminders: (() => void) | undefined;
  const deadline = AbortSignal.timeout(60_000);
  const startup = AbortSignal.any([signal, deadline]);
  let phase: 'address' | 'health' | 'signal' | 'running' = 'address';
  try {
    startup.throwIfAborted();
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('没有取得本机房间服务端口。');
    tunnel = await proxy.open(address.port, startup);
    const checking = AbortSignal.any([startup, tunnel.signal]);
    checking.throwIfAborted();
    phase = 'health';
    await proxy.verifyHealth(tunnel.origin, healthProof, checking);
    checking.throwIfAborted();
    publicOrigin = tunnel.origin;
    phase = 'signal';
    await proxy.verifySignal(tunnel.origin, checking);
    checking.throwIfAborted();
    phase = 'running';
    ready(tunnel.origin);
    stopReminders = scheduleTunnelReminders(tunnel.expiresAt, (minutes) => {
      warnTunnelExpiration(minutes);
      warning?.(minutes);
    });
    await waitForAbort(AbortSignal.any([signal, tunnel.signal]));
    if (!signal.aborted) tunnel.signal.throwIfAborted();
  } catch (error) {
    if (signal.aborted) return;
    tunnel?.signal.throwIfAborted();
    if (phase === 'health') throw new Error('未通过公网 HTTPS 健康检查，请检查隧道和网络。', { cause: error });
    if (phase === 'signal') throw new Error('HTTPS 已验证，但公网 WSS 信令未通过，请检查 WebSocket 转发。', { cause: error });
    if (phase === 'address' && deadline.aborted && error === startup.reason) {
      throw new Error('启动超时（60 秒）：未获得 Pinggy 临时地址。', { cause: error });
    }
    throw error;
  } finally {
    stopReminders?.();
    for (const socket of app.websocketServer.clients) socket.terminate();
    const closing = app.close();
    app.server.closeAllConnections();
    await Promise.all([closing, tunnel?.stop()]);
  }
}
