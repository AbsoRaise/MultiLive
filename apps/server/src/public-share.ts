import { randomBytes } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { readConfig } from '#config';
import { buildServer } from '#server';
import { openPinggy } from './pinggy.ts';
import { openTunl } from './tunl.ts';
import type { PublicTunnel } from './ssh-tunnel.ts';
import { scheduleTunnelReminders } from './tunnel-reminders.ts';
import { remoteInvite, type ManagedHostRoom } from './remote-share.ts';
import { probeFailureDetail, verifyPublicHealth, verifyPublicSignal } from './public-probe.ts';

export type ShareProvider = 'pinggy' | 'tunl';

type TunnelProvider = {
  name: ShareProvider;
  open: (port: number, signal: AbortSignal) => Promise<PublicTunnel>;
  verifyHealth: (origin: string, proof: string, signal: AbortSignal, singleAttempt?: boolean) => Promise<void>;
  verifySignal: (origin: string, signal: AbortSignal) => Promise<void>;
};

const pinggy: TunnelProvider = { name: 'pinggy', open: openPinggy, verifyHealth: verifyPublicHealth, verifySignal: verifyPublicSignal };
const tunl: TunnelProvider = { name: 'tunl', open: openTunl, verifyHealth: verifyPublicHealth, verifySignal: verifyPublicSignal };
const defaultStun = 'stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302';
const tunlMonitorIntervalMs = 30_000;
const tunlRetries = 3;
const tunlRetryDelayMs = 1_000;

class ShareProbeFailure extends Error {
  readonly phase: 'HTTPS' | 'WSS';
  constructor(phase: 'HTTPS' | 'WSS', cause: unknown) {
    super(`公网 ${phase} 探针失败${probeFailureDetail(cause)}`, { cause });
    this.phase = phase;
  }
}

async function probeTunnelOnce(proxy: TunnelProvider, origin: string, proof: string, signal: AbortSignal) {
  signal.throwIfAborted();
  try { await proxy.verifyHealth(origin, proof, signal, true); }
  catch (error) { throw new ShareProbeFailure('HTTPS', error); }
  signal.throwIfAborted();
  try { await proxy.verifySignal(origin, signal); }
  catch (error) { throw new ShareProbeFailure('WSS', error); }
  signal.throwIfAborted();
}

async function monitorTunl(proxy: TunnelProvider, origin: string, proof: string, signal: AbortSignal,
  interval: number, diagnostic?: (message: string) => void) {
  let failedPhase: ShareProbeFailure['phase'] | undefined;
  while (!signal.aborted) {
    await delay(interval, undefined, { signal }).catch((error: unknown) => { if (!signal.aborted) throw error; });
    if (signal.aborted) return;
    try {
      await probeTunnelOnce(proxy, origin, proof, signal);
    } catch (error) {
      if (signal.aborted) return;
      if (!(error instanceof ShareProbeFailure)) throw error;
      if (error.phase !== failedPhase) {
        failedPhase = error.phase;
        diagnostic?.(`tunl.online：${error.message}。SSH 尚未报告退出，暂不关闭房间或更换链接。`);
      }
      continue;
    }
    if (failedPhase) {
      failedPhase = undefined;
      diagnostic?.('tunl.online：公网 HTTPS 和 WSS 探针已恢复，邀请地址未变。');
    }
  }
}

function waitForAbort(signal: AbortSignal) {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => { addAbortListener(signal, () => resolve()); });
}

export async function runPublicShare({ signal, ready, staticRoot, provider = 'tunl',
  providers = provider === 'tunl' ? [tunl, pinggy] : [pinggy],
  stunUrls = defaultStun, turnUrls, turnSecret, warning, fallback, diagnostic, runHost,
  monitorMs = tunlMonitorIntervalMs, retryDelayMs = tunlRetryDelayMs }: {
  signal: AbortSignal;
  ready: (origin: string, provider: ShareProvider, invite?: string) => void;
  runHost?: (room: ManagedHostRoom) => Promise<void>;
  staticRoot?: string;
  provider?: ShareProvider;
  providers?: readonly TunnelProvider[];
  stunUrls?: string;
  turnUrls?: string;
  turnSecret?: string;
  warning?: (minutes: number) => void;
  fallback?: (from: ShareProvider, to: ShareProvider, reason: Error) => void;
  diagnostic?: (message: string) => void;
  monitorMs?: number;
  retryDelayMs?: number;
}) {
  if (signal.aborted) return;
  const config = readConfig({ STUN_URLS: stunUrls, TURN_URLS: turnUrls, TURN_SECRET: turnSecret,
    REMOTE_CONTROL: runHost ? '1' : undefined }, false);
  const healthProof = randomBytes(16).toString('hex');
  // Never trust forwarded headers as the browser origin, or expose a pre-existing local server.
  let publicOrigin: string | undefined;
  let localOrigin: string | undefined;
  const { app, warnTunnelExpiration, createNativeRoom } = await buildServer({
    ...config, allowsOrigin: (origin) => origin === publicOrigin,
    isManagedHostOrigin: runHost ? (origin) => origin === localOrigin : undefined,
  }, staticRoot, healthProof);
  let tunnel: PublicTunnel | undefined;
  let stopReminders: (() => void) | undefined;
  try {
    if (signal.aborted) return;
    const listenOrigin = await app.listen({ host: '127.0.0.1', port: 0 });
    localOrigin = listenOrigin;
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('没有取得本机房间服务端口。');
    const attempts = providers.flatMap((proxy) => Array.from(
      { length: proxy.name === 'tunl' ? tunlRetries + 1 : 1 }, (_, retry) => ({ proxy, retry }),
    ));
    for (const [index, { proxy }] of attempts.entries()) {
      if (signal.aborted) return;
      const seconds = proxy.name === 'tunl' ? 25 : 60;
      const deadline = AbortSignal.timeout(seconds * 1_000);
      const startup = AbortSignal.any([signal, deadline]);
      let phase: 'address' | 'health' | 'signal' = 'address';
      try {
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
      } catch (error) {
        if (signal.aborted) return;
        publicOrigin = undefined;
        const label = proxy.name === 'tunl' ? 'tunl.online' : 'Pinggy';
        const reason = tunnel?.signal.aborted ? tunnel.signal.reason : error;
        const reported = tunnel?.signal.aborted && reason instanceof Error ? reason
          : phase === 'health' ? new Error('未通过公网 HTTPS 健康检查，请检查隧道和网络。', { cause: reason })
          : phase === 'signal' ? new Error(`HTTPS 已验证，但公网 WSS 信令未通过${probeFailureDetail(reason)}。`, { cause: reason })
          : deadline.aborted ? new Error(`启动超时（${seconds} 秒）：未获得 ${label} 临时地址。`, { cause: reason })
          : reason instanceof Error ? reason : new Error(`${label} 启动失败。`, { cause: reason });
        const next = attempts[index + 1];
        if (!next) throw reported;
        await tunnel?.stop();
        tunnel = undefined;
        if (signal.aborted) return;
        if (next.retry > 0) {
          diagnostic?.(`${label} 启动未通过：${reported.message} 将进行第 ${next.retry}/${tunlRetries} 次重试。`);
          await delay(retryDelayMs, undefined, { signal }).catch((error: unknown) => { if (!signal.aborted) throw error; });
        } else {
          fallback?.(proxy.name, next.proxy.name, reported);
        }
        continue;
      }
      const endRun = new AbortController();
      const running = AbortSignal.any([signal, tunnel.signal, endRun.signal]);
      running.throwIfAborted();
      if (tunnel.expiresAt !== undefined) {
        stopReminders = scheduleTunnelReminders(tunnel.expiresAt, (minutes) => {
          warnTunnelExpiration(minutes);
          warning?.(minutes);
        });
      }
      if (runHost) {
        const session = createNativeRoom('本机 Windows');
        if (!session) throw new Error('无法预留远控房间。');
        const origin = tunnel.origin;
        const invite = remoteInvite(origin, session);
        const [hostResult, monitorResult] = await Promise.allSettled([
          Promise.resolve().then(() => runHost({ signalOrigin: listenOrigin, publicOrigin: origin, session, signal: running, ready() {
            if (!running.aborted) ready(origin, proxy.name, invite);
          } })).finally(() => endRun.abort()),
          (proxy.name === 'tunl' ? monitorTunl(proxy, origin, healthProof, running, monitorMs, diagnostic)
            : waitForAbort(running)).catch((error: unknown) => { endRun.abort(); throw error; }),
        ]);
        if (signal.aborted) return;
        tunnel.signal.throwIfAborted();
        if (monitorResult.status === 'rejected') throw monitorResult.reason;
        if (hostResult.status === 'rejected') throw hostResult.reason;
      } else {
        ready(tunnel.origin, proxy.name);
        if (proxy.name === 'tunl') {
          await monitorTunl(proxy, tunnel.origin, healthProof, running, monitorMs, diagnostic);
        } else {
          await waitForAbort(running);
        }
        if (!signal.aborted) tunnel.signal.throwIfAborted();
      }
      return;
    }
  } finally {
    stopReminders?.();
    for (const socket of app.websocketServer.clients) socket.terminate();
    const closing = app.close();
    app.server.closeAllConnections();
    await Promise.all([closing, tunnel?.stop()]);
  }
}
