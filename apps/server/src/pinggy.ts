import { createPinggyIdentity } from './pinggy-identity.ts';
import { knownHostsOption, openSshTunnel, stripSshColors, validateLocalPort } from './ssh-tunnel.ts';

const freeTunnelDuration = 60 * 60_000;
const httpsOrigin = /^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.run\.pinggy-free\.link\/?$/;
const httpOrigin = /^http:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.run\.pinggy-free\.link\/?$/;

export function parsePinggyOrigin(line: string) {
  const text = stripSshColors(line);
  const tokens = text.replace(/^URL\(s\):\s*/, '').split(/\s+/);
  if (tokens.length === 2 && !text.startsWith('URL(s):')) return;
  if (tokens.length === 2 && !httpOrigin.test(tokens[0])) return;
  const url = tokens.length <= 2 ? tokens.at(-1) : undefined;
  if (url && httpsOrigin.test(url)) return url.replace(/\/$/, '');
}

function sshFailureHint(line: string) {
  if (/host key verification failed|remote host identification has changed|no .* host key is known/i.test(line)) {
    return 'Pinggy 主机密钥与项目固定的公钥不匹配。请先核实服务商的官方指纹，不要关闭 SSH 校验。';
  }
  if (/remote port forwarding failed|cannot listen to port/i.test(line)) return 'Pinggy 未能建立 SSH 反向转发。';
  if (/could not resolve hostname|name or service not known/i.test(line)) return 'DNS 无法解析 Pinggy。';
  if (/timed out during banner exchange/i.test(line)) return 'TCP 已连接，但 SSH 握手超时：未收到服务端的 SSH 版本标识。请用手机热点对比当前网络，或稍后重试。';
  if (/\bport 443:.*timed out/i.test(line)) return 'TCP 443 连接超时。请在报错设备上检查网络或用手机热点对比。';
  if (/\bport 443:.*connection refused/i.test(line)) return 'TCP 443 连接被拒绝。请检查当前网络和服务是否可用。';
  if (/\b(?:network is unreachable|no route to host)\b/i.test(line)) return '目标网络不可达，请检查当前网络路由。';
  if (/permission denied \(|no supported authentication methods available/i.test(line)) return 'SSH 认证被拒绝，Pinggy 未接受本次临时公钥。请按 README 运行无转发诊断。';
  if (/no matching (?:key exchange method|host key type|cipher|mac) found/i.test(line)) return 'SSH 算法不兼容，请更新 OpenSSH 客户端，不要为此开启旧算法。';
  if (/bad configuration option|unsupported option|unknown option/i.test(line)) return 'SSH 客户端不支持启动参数，请检查 PATH 中的 ssh 是否为 OpenSSH，必要时更新客户端。';
  if (/kex_exchange_identification:.*connection reset/i.test(line)) return 'SSH 握手期间连接被重置。可用手机热点对比，不能仅凭此判定端口被封。';
  if (/connection reset by peer|connection reset by .* port 443/i.test(line)) return 'SSH 连接被重置。可换网络对比。';
  if (/connection closed by|remote host closed the connection/i.test(line)) return 'SSH 连接被对端关闭。请检查网络或服务状态。';
}

export async function openPinggy(port: number, signal: AbortSignal) {
  signal.throwIfAborted();
  validateLocalPort(port);
  const pin = knownHostsOption(new URL('./pinggy.known_hosts', import.meta.url), 'Pinggy');
  const identity = await createPinggyIdentity(signal);
  // Estimate from when the SSH process starts, not when the probes finish.
  const expiresAt = Date.now() + freeTunnelDuration;
  const tunnel = await openSshTunnel({
    name: 'Pinggy', ssh: identity.ssh, signal, dispose: identity.dispose, parseOrigin: parsePinggyOrigin,
    failureHint: sshFailureHint, expiresAt,
    args: ['-F', 'none', '-T', '-p', '443', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
      '-o', pin, '-o', 'GlobalKnownHostsFile=none', '-o', 'VerifyHostKeyDNS=no',
      '-o', 'HostKeyAlgorithms=rsa-sha2-512,rsa-sha2-256', '-o', 'UpdateHostKeys=no', '-o', 'ForwardAgent=no',
      '-o', 'IdentityAgent=none', '-o', 'IdentitiesOnly=yes', '-o', 'PreferredAuthentications=publickey', '-i', identity.path,
      '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=2', '-R', `0:127.0.0.1:${port}`, 'http@free.pinggy.io'],
  });
  return { ...tunnel, expiresAt };
}
