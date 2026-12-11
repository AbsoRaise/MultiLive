import { spawn } from 'node:child_process';
import { addAbortListener } from 'node:events';
import { statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { Session } from '@multi-live/protocol';
import { readConfig } from './config.ts';
import { buildServer } from './server.ts';
import { isAbsolute } from 'node:path';
import { localMediaSettings } from './local-media-settings.ts';
import { localOperator, MissingLinkedTokenError } from './local-operator.ts';
export { publicRemoteOrigin, readRemoteOptions } from './share-options.ts';

export function resolveHost() {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    throw new Error('原生远控仅支持 Windows x64。仅观看请用 npm run share -- --view-only。');
  }
  const executable = process.env.MULTILIVE_HOST || fileURLToPath(new URL('../../host/bin/multilive-host.exe', import.meta.url));
  if (!isAbsolute(executable) || !statSync(executable, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('未找到 Windows Host。请按 apps/host/README.md 构建，或用 npm run share -- --view-only 仅观看。');
  }
  return executable;
}

export type ManagedHostRoom = {
  signalOrigin: string;
  publicOrigin?: string;
  session: Session;
  attached?: true;
  allowAdminFallback?: true;
  signal: AbortSignal;
  ready: (administrator?: true) => void;
};

export async function runManagedHost(executable: string, { signalOrigin, publicOrigin, session, attached, allowAdminFallback, signal, ready }: ManagedHostRoom) {
  if (signal.aborted) return;
  const child = spawn(executable, ['--managed'], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  const lines = createInterface({ input: child.stdout });
  let published = false;
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  let failure: Error | undefined;
  const shutdown = () => {
    if (stopTimer !== undefined) return;
    stopTimer = setTimeout(() => child.kill(), 3_000);
    child.stdin.end();
  };
  signal.addEventListener('abort', shutdown, { once: true });
  try {
    await new Promise<void>((resolve, reject) => {
      child.on('error', () => { failure ??= new Error('无法启动或停止 Windows Host。'); });
      child.stdin.on('error', () => {
        failure ??= new Error('无法向 Windows Host 传递本机会话。');
        shutdown();
      });
      child.once('close', (code) => {
        if (signal.aborted) resolve();
        else if (failure) reject(failure);
        else if (code !== 0 || !published) reject(new Error(published ? 'Windows Host 异常退出。' : 'Windows Host 在准备完成前退出。'));
        else resolve();
      });
      lines.on('line', (line) => {
        if (published || failure || signal.aborted) return;
        if (line === 'missing-linked-token') {
          failure = new MissingLinkedTokenError('Windows 未提供普通权限关联令牌。');
          shutdown();
          return;
        }
        if (line === 'ready-administrator' && !(attached && allowAdminFallback)) {
          failure = new Error('未经本机确认，拒绝以管理员权限共享。');
          shutdown();
          return;
        }
        if (line !== 'ready' && line !== 'ready-administrator') return;
        try {
          ready(line === 'ready-administrator' ? true : undefined);
          published = true;
        } catch (error) {
          failure = new Error('无法完成 Windows Host 启动。', { cause: error });
          shutdown();
        }
      });
      if (signal.aborted) shutdown();
      else child.stdin.write(`${JSON.stringify({ origin: signalOrigin, publicOrigin, attached, allowAdminFallback, roomId: session.roomId,
        memberId: session.memberId, sessionToken: session.sessionToken })}\n`);
    });
  } finally {
    signal.removeEventListener('abort', shutdown);
    clearTimeout(stopTimer);
    lines.close();
  }
}

export async function runRemoteShare({ publicOrigin, staticRoot, signal, ready }: {
  publicOrigin?: string;
  staticRoot: string;
  signal: AbortSignal;
  ready: (origin: string, localEntry: string) => void;
}) {
  if (signal.aborted) return;
  const executable = resolveHost();
  const config = readConfig({ ...process.env, REMOTE_CONTROL: '1', PUBLIC_ORIGINS: publicOrigin }, false);
  let origin = publicOrigin;
  const operator = localOperator((room) => runManagedHost(executable, room), () => origin, true);
  const { app } = await buildServer({ ...config, allowsOrigin: (value) => value === origin }, staticRoot, undefined, operator.config, localMediaSettings());
  try {
    const address = await app.listen({ host: '127.0.0.1', port: config.port });
    await operator.listen(app.server);
    if (signal.aborted) return;
    ready(origin ??= address, operator.entryURL());
    if (!signal.aborted) await new Promise<void>((resolve) => { addAbortListener(signal, () => resolve()); });
  } finally {
    for (const socket of app.websocketServer.clients) socket.terminate();
    const closing = app.close();
    app.server.closeAllConnections();
    await Promise.all([closing, operator.close()]);
  }
}
