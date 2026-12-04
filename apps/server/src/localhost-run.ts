import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

export type PublicTunnel = { origin: string; signal: AbortSignal; stop: () => Promise<void> };

const announcement = /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.lhr\.life) tunneled with tls termination, https:\/\/\1$/;

export function parseLocalhostRunOrigin(line: string) {
  const host = line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').trim().match(announcement)?.[1];
  return host ? `https://${host}` : undefined;
}

function sshFailureHint(line: string) {
  if (/host key verification failed|remote host identification has changed|no .* host key is known/i.test(line)) {
    return 'SSH 主机密钥未受信或已变更。请先核对 localhost.run 的指纹，再通过系统 SSH 信任该主机。';
  }
  if (/remote port forwarding failed|cannot listen to port/i.test(line)) return 'localhost.run 未能建立 SSH 反向转发。';
  if (/could not resolve hostname|name or service not known/i.test(line)) return 'DNS 无法解析 localhost.run。';
  if (/timed out during banner exchange/i.test(line)) return 'TCP 已连接，但 SSH 握手超时：未收到服务端的 SSH 版本标识。请用手机热点对比当前网络，或稍后重试。';
  if (/\bport 22:.*timed out/i.test(line)) return 'TCP 22 连接超时。请在报错设备上检查网络或用手机热点对比。';
  if (/\bport 22:.*connection refused/i.test(line)) return 'TCP 22 连接被拒绝。请检查当前网络和服务是否可用。';
  if (/\b(?:network is unreachable|no route to host)\b/i.test(line)) return '目标网络不可达，请检查当前网络路由。';
  if (/permission denied \(|no supported authentication methods available/i.test(line)) return 'SSH 认证被拒绝，localhost.run 未接受本次免账号连接。';
  if (/no matching (?:key exchange method|host key type|cipher|mac) found/i.test(line)) return 'SSH 算法不兼容，请更新 OpenSSH 客户端，不要为此开启旧算法。';
  if (/bad configuration option|unsupported option|unknown option/i.test(line)) return 'SSH 客户端不支持启动参数，请检查 PATH 中的 ssh 是否为 OpenSSH，必要时更新客户端。';
  if (/kex_exchange_identification:.*connection reset/i.test(line)) return 'SSH 握手期间连接被重置。可用手机热点对比，不能仅凭此判定端口被封。';
  if (/connection reset by peer|connection reset by .* port 22/i.test(line)) return 'SSH 连接被重置。可换网络对比。';
  if (/connection closed by|remote host closed the connection/i.test(line)) return 'SSH 连接被对端关闭。请检查网络或服务状态。';
}

export async function openLocalhostRun(port: number, signal: AbortSignal): Promise<PublicTunnel> {
  signal.throwIfAborted();
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error('无效的房间服务端口。');
  // Keep stdin open without forwarding user input; the service announces the URL in the SSH session.
  const child = spawn('ssh', ['-F', 'none', '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'UpdateHostKeys=no', '-o', 'ForwardAgent=no', '-o', 'PubkeyAuthentication=no',
    '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=2', '-R', `80:127.0.0.1:${port}`, 'nokey@localhost.run'],
  { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const failed = new AbortController();
  let exited = false;
  let stopping: Promise<void> | undefined;
  let origin: string | undefined;
  let hint: string | undefined;
  let spawnError: Error | undefined;
  child.stdin.on('error', () => { /* SSH can close its input while exiting. */ });
  const closed = new Promise<void>((resolve) => child.once('close', () => { exited = true; resolve(); }));
  function stop() {
    return stopping ??= (async () => {
      if (!exited && child.exitCode === null && child.signalCode === null) {
        child.kill();
        if (!await Promise.race([closed.then(() => true), delay(2_000, false, { ref: false })])) child.kill('SIGKILL');
      }
      await closed;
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
      const exit = signalCode ? `信号 ${signalCode}` : `退出码 ${code ?? '未知'}`;
      const state = origin ? 'localhost.run 隧道已断开' : '未获得临时地址';
      const error = spawnError ?? new Error(`${state}：SSH 已退出（${exit}）。${hint ?? '未识别 SSH 的具体失败原因。请按 README 运行无转发诊断。'}`);
      failed.abort(error);
      reject(error);
    });
    for (const stream of [child.stdout, child.stderr]) {
      createInterface({ input: stream }).on('line', (line) => {
        if (stopping) return;
        if (stream === child.stderr) hint ??= sshFailureHint(line);
        const candidate = parseLocalhostRunOrigin(line);
        if (!candidate || signal.aborted) return;
        if (origin) {
          if (origin !== candidate) failed.abort(new Error('localhost.run 已更换临时地址，旧邀请无法继续使用，请重新启动分享。'));
          return;
        }
        origin = candidate;
        signal.removeEventListener('abort', aborted);
        resolve({ origin, signal: failed.signal, stop });
      });
    }
    if (signal.aborted) aborted();
  });
}
