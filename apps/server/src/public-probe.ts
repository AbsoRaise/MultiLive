import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';

class ProbeError extends Error {}

export function probeFailureDetail(error: unknown) {
  return error instanceof ProbeError ? `：${error.message}` : '';
}

export async function verifyPublicHealth(origin: string, proof: string, signal: AbortSignal, singleAttempt = false) {
  for (;;) {
    signal.throwIfAborted();
    const timeout = AbortSignal.timeout(4_000);
    try {
      const response = await fetch(new URL('/api/health', origin), {
        redirect: 'manual', cache: 'no-store', signal: AbortSignal.any([signal, timeout]),
      });
      if (!response.ok || response.headers.get('x-multilive-health') !== proof) {
        void response.body?.cancel().catch(() => undefined);
        throw new ProbeError(response.ok ? '健康标记不匹配' : `HTTP ${response.status}`);
      }
      if ((await response.json())?.ok === true) return;
      throw new ProbeError('健康响应内容不匹配');
    } catch (error) {
      signal.throwIfAborted();
      const reason = error instanceof ProbeError ? error
        : new ProbeError(timeout.aborted ? '请求超时' : '请求或响应读取失败');
      if (singleAttempt) throw reason;
      // The HTTPS route may not be ready immediately after the SSH announcement.
      await delay(1_000, undefined, { signal });
    }
  }
}

export function verifySignalUpgrade(url: URL, origin: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { origin, followRedirects: false, handshakeTimeout: 5_000, perMessageDeflate: false });
    const abort = () => {
      reject(signal.reason);
      ws.terminate();
    };
    signal.addEventListener('abort', abort, { once: true });
    ws.on('error', (error) => reject(new ProbeError(error.message === 'Opening handshake has timed out'
      ? '握手超时' : '握手连接失败')));
    ws.once('unexpected-response', (_request, response) => {
      reject(new ProbeError(response.statusCode === undefined ? '未收到升级响应' : `HTTP ${response.statusCode}`));
      response.destroy();
      ws.terminate();
    });
    ws.once('close', () => {
      signal.removeEventListener('abort', abort);
      reject(new ProbeError('信令连接在升级前关闭'));
    });
    ws.once('open', () => {
      signal.removeEventListener('abort', abort);
      resolve();
      ws.close();
    });
  });
}

export function verifyPublicSignal(origin: string, signal: AbortSignal) {
  const url = new URL('/api/signal', origin);
  url.protocol = 'wss:';
  return verifySignalUpgrade(url, origin, signal);
}
