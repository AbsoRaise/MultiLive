import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';

export async function verifyPublicHealth(origin: string, proof: string, signal: AbortSignal) {
  for (;;) {
    signal.throwIfAborted();
    try {
      const response = await fetch(new URL('/api/health', origin), {
        redirect: 'error', cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(4_000)]),
      });
      if (response.ok && response.headers.get('x-multilive-health') === proof) {
        if ((await response.json())?.ok === true) return;
      } else {
        await response.body?.cancel();
      }
    } catch { /* The HTTPS route may not be ready immediately after the SSH announcement. */ }
    await delay(1_000, undefined, { signal });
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
    ws.on('error', reject);
    ws.once('close', () => {
      signal.removeEventListener('abort', abort);
      reject(new Error('信令连接在升级前关闭。'));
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
