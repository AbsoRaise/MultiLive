import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { Session } from '@multi-live/protocol';
import { readConfig } from './config.ts';
import { buildServer } from './server.ts';

export function publicRemoteOrigin(value: string) {
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('远控公网入口必须是自管的 HTTPS 站点源，不可包含账号、路径或查询参数。');
  }
  return url.origin;
}

export function readRemoteOptions(args: string[]) {
  if (args.length === 1 && args[0] === '--remote-control') return { publicOrigin: undefined };
  if (args.length === 3 && args[0] === '--remote-control' && args[1] === '--origin') {
    return { publicOrigin: publicRemoteOrigin(args[2]!) };
  }
  throw new Error('用法：npm run share -- --remote-control [--origin 自管HTTPS站点]。此显式模式不启动临时隧道。');
}

export function remoteInvite(origin: string, { roomId, inviteToken }: Pick<Session, 'roomId' | 'inviteToken'>) {
  if (!inviteToken) throw new Error('远控房间缺少邀请凭据。');
  const invite = new URL('/', origin);
  invite.hash = `invite=${roomId}.${inviteToken}`;
  return invite.href;
}

export function resolveHost() {
  if (process.platform !== 'win32' || process.arch !== 'x64') {
    throw new Error('原生远控仅支持 Windows x64。仅观看请用 npm run share -- --view-only。');
  }
  const executable = fileURLToPath(new URL('../../host/bin/multilive-host.exe', import.meta.url));
  if (!statSync(executable, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('未找到 Windows Host。请按 apps/host/README.md 构建，或用 npm run share -- --view-only 仅观看。');
  }
  return executable;
}

export type ManagedHostRoom = {
  signalOrigin: string;
  publicOrigin?: string;
  session: Session;
  signal: AbortSignal;
  ready: () => void;
};

export async function runManagedHost(executable: string, { signalOrigin, publicOrigin, session, signal, ready }: ManagedHostRoom) {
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
        if (line !== 'ready' || published || failure || signal.aborted) return;
        try {
          ready();
          published = true;
        } catch (error) {
          failure = new Error('无法发布远控房间邀请。', { cause: error });
          shutdown();
        }
      });
      if (signal.aborted) shutdown();
      else child.stdin.write(`${JSON.stringify({ origin: signalOrigin, publicOrigin, roomId: session.roomId,
        memberId: session.memberId, sessionToken: session.sessionToken })}\n`);
    });
  } finally {
    signal.removeEventListener('abort', shutdown);
    clearTimeout(stopTimer);
    lines.close();
  }
}

export async function runRemoteShare({ publicOrigin, staticRoot, signal }: {
  publicOrigin?: string;
  staticRoot: string;
  signal: AbortSignal;
}) {
  if (signal.aborted) return;
  const executable = resolveHost();
  const config = readConfig({ ...process.env, REMOTE_CONTROL: '1', PUBLIC_ORIGINS: publicOrigin }, false);
  let origin = publicOrigin;
  const { app, createNativeRoom } = await buildServer({ ...config, allowsOrigin: (value) => value === origin }, staticRoot);
  try {
    const address = await app.listen({ host: '127.0.0.1', port: config.port });
    if (signal.aborted) return;
    const inviteOrigin = origin ??= address;
    const session = createNativeRoom('本机 Windows');
    if (!session) throw new Error('无法预留远控房间。');
    await runManagedHost(executable, { signalOrigin: inviteOrigin, session, signal, ready() {
      console.log(`\n远控房间邀请：${remoteInvite(inviteOrigin, session)}`);
      console.log('控制需在本机批准；Ctrl+C 停止共享。');
    } });
  } finally {
    for (const socket of app.websocketServer.clients) socket.terminate();
    const closing = app.close();
    app.server.closeAllConnections();
    await closing;
  }
}
