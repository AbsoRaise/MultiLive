import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

export type PublicTunnel = { origin: string; signal: AbortSignal; stop: () => Promise<void> };
export type TunnelProvider = {
  open: (port: number, signal: AbortSignal) => Promise<PublicTunnel>;
  verify: (origin: string, signal: AbortSignal) => Promise<void>;
};

export class QuickTunnelProvisioningError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'QuickTunnelProvisioningError';
    this.status = status;
  }
}

const quickHost = /^(?!-)[a-z0-9-]{1,63}(?<!-)\.trycloudflare\.com$/;
const provisioningStatus = /\bquick tunnel provisioning failed with status (\d{3})\b/i;

export function parseQuickTunnelOrigin(line: string): string | undefined {
  for (const token of line.split(/\s+/)) {
    if (!token.startsWith('https://')) continue;
    const host = token.slice('https://'.length);
    if (quickHost.test(host)) return token;
  }
}

function safeDiagnostic(line: string) {
  const plain = line.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  if (!plain || /\b(?:INF|DBG|TRC)\b|\bSettings:\s*map\[|\bEnvironmental variables\b/i.test(plain)) return '';
  return plain.replace(/https?:\/\/[^\s"'<>]+/gi, (value) => {
    try { return new URL(value).origin; } catch { return '[地址已隐藏]'; }
  })
    .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [已隐藏]')
    .replace(/\b([\w-]*(?:token|secret|password|api[-_]?key|credentials[-_]?contents))\b["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;|}\]]+)/gi, '$1=[已隐藏]')
    .replace(/\b(?:eyJ|eyI)[A-Za-z0-9_=-]+(?:\.[A-Za-z0-9_=-]+)*/g, '[已隐藏]')
    .slice(0, 600);
}

function tunnelHint(details: string) {
  if (/\b429\b|too many requests|rate limit/i.test(details)) return 'Cloudflare 临时隧道接口可能正在限流，请稍后重试。';
  if (/no such host|could not resolve|dns lookup|\bENOTFOUND\b|\bEAI_AGAIN\b/i.test(details)) return 'DNS 解析失败，请检查当前网络是否能解析 api.trycloudflare.com。';
  if (/x509|tls handshake|certificate signed|certificate verify/i.test(details)) return '请检查系统时间、代理和证书配置，不要关闭 TLS 校验。';
  if (/quic|7844|i\/o timeout|connection refused|context deadline exceeded/i.test(details)) return '请检查代理或防火墙是否允许 cloudflared 出站连接，或换手机热点试一次。';
  if (/\b(?:config\.ya?ml|ingress|already configured)\b/i.test(details)) return '请检查是否已有 cloudflared 配置与 Quick Tunnel 冲突；MultiLive 不会改动这些文件。';
  return '请根据上面的 cloudflared 诊断检查网络和配置。';
}

export function openQuickTunnel(port: number, signal: AbortSignal, executable = 'cloudflared'): Promise<PublicTunnel> {
  signal.throwIfAborted();
  const failed = new AbortController();
  const child = spawn(executable, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${port}`], {
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const closed = new Promise<void>((resolve) => { child.once('close', () => resolve()); });
  let stopping = false;
  let announced = false;
  const diagnostics: string[] = [];
  let stopPromise: Promise<void> | undefined;
  function stop() {
    return stopPromise ??= (async () => {
      stopping = true;
      if (child.exitCode === null && child.signalCode === null) child.kill();
      const exited = await Promise.race([closed.then(() => true), delay(2_000, false, { ref: false })]);
      if (!exited) {
        child.kill('SIGKILL');
        await closed;
      }
    })();
  }

  return new Promise((resolve, reject) => {
    const rejectStartup = (error: unknown) => {
      signal.removeEventListener('abort', aborted);
      reject(error);
    };
    const aborted = () => { void stop().then(() => rejectStartup(signal.reason), rejectStartup); };
    signal.addEventListener('abort', aborted, { once: true });
    function fail(error: Error) {
      if (!stopping) failed.abort(error);
      rejectStartup(error);
    }
    child.once('error', (error: NodeJS.ErrnoException) => fail(error.code === 'ENOENT'
      ? new Error('找不到 cloudflared。请安装后重新打开终端，并确认 cloudflared 在 PATH 中。')
      : new Error(`无法启动 cloudflared：${error.message}`)));
    child.once('close', (code, signalCode) => {
      const details = diagnostics.join('\n');
      const summary = `cloudflared 已退出（${signalCode ? `信号 ${signalCode}` : `退出码 ${code ?? '未知'}`}）。`;
      const message = details ? `${summary}\n${details}\n${tunnelHint(details)}`
        : `${summary} 未收到具体诊断，请检查网络或 cloudflared 配置。`;
      const status = details.match(provisioningStatus)?.[1];
      fail(status && !announced ? new QuickTunnelProvisioningError(Number(status), message) : new Error(message));
    });
    for (const stream of [child.stdout, child.stderr]) {
      const lines = createInterface({ input: stream });
      lines.on('line', (line) => {
        if (stopping) return;
        const origin = parseQuickTunnelOrigin(line);
        if (origin && !announced && !signal.aborted) {
          announced = true;
          signal.removeEventListener('abort', aborted);
          resolve({ origin, signal: failed.signal, stop });
        } else if (!origin) {
          const detail = safeDiagnostic(line);
          if (!detail || detail === diagnostics.at(-1)) return;
          diagnostics.push(detail);
          if (diagnostics.length > 6) diagnostics.shift();
        }
      });
    }
  });
}

export async function verifyQuickTunnel(origin: string, signal: AbortSignal) {
  for (;;) {
    signal.throwIfAborted();
    try {
      const response = await fetch(new URL('/api/health', origin), {
        redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(4_000)]),
      });
      if (response.ok) {
        const data = await response.json();
        if (data?.ok === true) return;
      } else await response.body?.cancel();
    } catch { /* Quick Tunnel may publish the hostname before its route is ready. */ }
    await delay(1_000, undefined, { signal });
  }
}
