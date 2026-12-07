import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveOpenSsh } from './pinggy-identity.ts';
import { knownHostsOption, openSshTunnel, stripSshColors, validateLocalPort } from './ssh-tunnel.ts';

const announcement = /^Public URL\s+(https:\/\/([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.tunl\.online)\/?$/;

export function parseTunlOrigin(line: string) {
  const match = announcement.exec(stripSshColors(line));
  if (match && match[2] !== 'www') return match[1];
}

function failureHint(line: string) {
  if (/host key verification failed|remote host identification has changed|no .* host key is known/i.test(line)) {
    return '主机密钥与项目记录不符；请先核实服务端公钥，不要关闭 SSH 校验。';
  }
  if (/permission denied|no supported authentication methods/i.test(line)) return '服务端未接受免账号 SSH 认证。';
  if (/remote port forwarding failed|cannot listen to port/i.test(line)) return '服务端拒绝建立 SSH 反向转发。';
  if (/could not resolve hostname|name or service not known/i.test(line)) return 'DNS 无法解析 tunl.online。';
  if (/port 2222:.*(?:timed out|refused)|timed out during banner exchange/i.test(line)) return '无法在 TCP 2222 上完成 SSH 连接，请检查当前网络。';
  if (/timeout, server .* not responding|server .* not responding/i.test(line)) return 'SSH 保活超时：未收到对端响应，无法仅凭此区分网络或服务故障。';
  if (/connection reset|forcibly closed/i.test(line)) return 'SSH 连接被重置。';
  if (/closed by remote host|connection closed by|received disconnect from|remote host closed the connection/i.test(line)) return 'SSH 连接被对端关闭。';
  if (/broken pipe|connection aborted|software caused connection abort/i.test(line)) return 'SSH 连接写入失败或被中止。';
  if (/connection timed out|operation timed out/i.test(line)) return 'SSH 连接超时。';
}

export async function openTunl(port: number, signal: AbortSignal) {
  signal.throwIfAborted();
  validateLocalPort(port);
  const pin = knownHostsOption(new URL('./tunl.known_hosts', import.meta.url), 'tunl.online');
  const { ssh } = await resolveOpenSsh();
  signal.throwIfAborted();
  const directory = await mkdtemp(join(tmpdir(), 'multi-live-tunl-'));
  // Anonymous auth is a zero-question keyboard-interactive challenge. OpenSSH
  // skips it in BatchMode, so force an unavailable askpass program instead of
  // allowing a real prompt or inheriting the user's configured askpass helper.
  const env = { ...process.env, SSH_ASKPASS_REQUIRE: 'force', SSH_ASKPASS: join(directory, 'askpass-disabled') };
  return openSshTunnel({
    name: 'tunl.online', ssh, signal, env, parseOrigin: parseTunlOrigin, failureHint,
    dispose: () => rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }),
    args: ['-F', 'none', '-T', '-p', '2222', '-o', 'BatchMode=no', '-o', 'StrictHostKeyChecking=yes',
      '-o', pin, '-o', 'GlobalKnownHostsFile=none', '-o', 'VerifyHostKeyDNS=no', '-o', 'UpdateHostKeys=no',
      '-o', 'HostKeyAlgorithms=ssh-ed25519', '-o', 'ForwardAgent=no', '-o', 'IdentityAgent=none',
      '-o', 'PubkeyAuthentication=no', '-o', 'PasswordAuthentication=no', '-o', 'PreferredAuthentications=keyboard-interactive',
      '-o', 'NumberOfPasswordPrompts=1', '-o', 'ExitOnForwardFailure=yes', '-o', 'ConnectTimeout=8',
      '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2', '-R', `80:127.0.0.1:${port}`, 'anonymous@tunl.online'],
  });
}
