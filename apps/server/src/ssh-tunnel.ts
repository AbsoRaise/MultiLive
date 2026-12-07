import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export type PublicTunnel = { origin: string; expiresAt?: number; signal: AbortSignal; stop: () => Promise<void> };

export function knownHostsOption(pin: URL, provider: string) {
  if (!statSync(pin, { throwIfNoEntry: false })?.isFile()) throw new Error(`找不到 ${provider} 主机公钥文件，请重新获取完整项目。`);
  const nativePath = fileURLToPath(pin);
  const path = process.platform === 'win32' ? nativePath.replaceAll('\\', '/') : nativePath;
  // OpenSSH expands % tokens and ${...} in known_hosts paths, even when quoted.
  if (/["\\\r\n]|\$\{/.test(path)) throw new Error('项目路径包含 SSH 无法安全解析的字符，请移到常规目录后重试。');
  return `UserKnownHostsFile="${path.replaceAll('%', '%%')}"`;
}

export function validateLocalPort(port: number) {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('无效的房间服务端口。');
}

export function stripSshColors(line: string) {
  return line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').trim();
}

export async function openSshTunnel({ name, ssh, args, signal, dispose, parseOrigin, failureHint, expiresAt, env }: {
  name: string;
  ssh: string;
  args: string[];
  signal: AbortSignal;
  dispose: () => Promise<void>;
  parseOrigin: (line: string) => string | undefined;
  failureHint: (line: string) => string | undefined;
  expiresAt?: number;
  env?: NodeJS.ProcessEnv;
}): Promise<PublicTunnel> {
  let child: ChildProcessWithoutNullStreams;
  try {
    signal.throwIfAborted();
    child = spawn(ssh, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, ...(env ? { env } : {}) });
  } catch (error) {
    await dispose().catch(() => undefined);
    throw error;
  }
  const failed = new AbortController();
  let exited = false;
  let stopping: Promise<void> | undefined;
  let origin: string | undefined;
  let connectedAt: number | undefined;
  let hint: string | undefined;
  let spawnError: Error | undefined;
  child.stdin.on('error', () => { /* SSH can close its input while exiting. */ });
  const closed = new Promise<void>((resolve) => child.once('close', () => { exited = true; resolve(); }));
  const cleaned = closed.then(dispose);
  void cleaned.catch(() => undefined);
  function stop() {
    return stopping ??= (async () => {
      if (!exited && child.exitCode === null && child.signalCode === null) {
        child.kill();
        if (!await Promise.race([closed.then(() => true), delay(2_000, false, { ref: false })])) child.kill('SIGKILL');
      }
      await cleaned;
    })();
  }

  return new Promise((resolve, reject) => {
    const aborted = () => { void stop().then(() => reject(signal.reason), reject); };
    signal.addEventListener('abort', aborted, { once: true });
    child.once('error', (error: NodeJS.ErrnoException) => {
      spawnError = error.code === 'ENOENT'
        ? new Error('找不到 OpenSSH 客户端。请安装 OpenSSH Client，并确认 ssh 在 PATH 中。')
        : new Error('无法启动 OpenSSH 客户端，请检查安装和执行权限。');
    });
    child.once('close', (code, signalCode) => {
      signal.removeEventListener('abort', aborted);
      if (stopping) return;
      const exitCode = code === 0xffff_ffff ? '-1，原始值 4294967295' : code ?? '未知';
      const exit = signalCode ? `信号 ${signalCode}` : `退出码 ${exitCode}`;
      const state = origin ? `${name} 隧道已断开` : `${name} 未获得临时地址`;
      const elapsed = connectedAt === undefined ? '' : `，取得地址后 ${Math.round((performance.now() - connectedAt) / 1_000)} 秒`;
      const error = spawnError ?? new Error(`${state}：SSH 已退出（${exit}${elapsed}）。${hint ?? '未识别 SSH 的具体失败原因。请按 README 排查。'}`);
      failed.abort(error);
      void cleaned.then(() => reject(error), () => {
        reject(new Error(`${error.message} 临时 SSH 文件未能清理，请检查系统临时目录权限。`, { cause: error }));
      });
    });
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream }).on('line', (line) => {
        if (stopping) return;
        if (stream === child.stderr) hint ??= failureHint(line);
        const candidate = parseOrigin(line);
        if (!candidate || signal.aborted) return;
        if (origin) {
          if (origin !== candidate) failed.abort(new Error(`${name} 已更换临时地址，旧邀请无法继续使用，请重新启动分享。`));
          return;
        }
        origin = candidate;
        connectedAt = performance.now();
        hint = undefined;
        signal.removeEventListener('abort', aborted);
        resolve({ origin, expiresAt, signal: failed.signal, stop });
      });
    }
    if (signal.aborted) aborted();
  });
}
