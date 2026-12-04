import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { beforeEach, expect, it, vi } from 'vitest';
import { createPinggyIdentity } from './pinggy-identity.ts';
import { openPinggy, parsePinggyOrigin } from './pinggy.ts';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
vi.mock('./pinggy-identity.ts', () => ({ createPinggyIdentity: vi.fn() }));
const dispose = vi.fn<() => Promise<void>>();
const identityPath = '/example/isolated directory/identity';
const ssh = '/example/openssh/ssh';
const origin = 'https://room123.run.pinggy-free.link';
const announcement = `URL(s): http://room123.run.pinggy-free.link ${origin}`;

function childProcess() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(),
    exitCode: null, signalCode: null, kill: vi.fn(),
  });
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  return child;
}

beforeEach(() => {
  vi.resetAllMocks();
  dispose.mockResolvedValue(undefined);
  vi.mocked(createPinggyIdentity).mockResolvedValue({ ssh, path: identityPath, dispose });
});

async function launched(signal = new AbortController().signal) {
  const child = childProcess();
  const opened = openPinggy(44001, signal);
  void opened.catch(() => undefined);
  await vi.waitFor(() => expect(spawn).toHaveBeenCalled());
  return { child, opened };
}

it('accepts only a provider announcement for exactly the matching public HTTPS origin', () => {
  expect(parsePinggyOrigin(announcement)).toBe(origin);
  expect(parsePinggyOrigin(`  \u001b[32m${announcement}\u001b[0m  `)).toBe(origin);
  expect(parsePinggyOrigin(`  ${origin}/`)).toBe(origin);
  for (const invalid of [`Help: ${announcement}`, `${announcement}:443`, `${announcement}/path`,
    `${announcement}?a=b`, `${announcement}#room`, `${announcement}.example.test`, `${announcement}@example.test`,
    announcement.replaceAll('.run.pinggy-free.link', '.example.test'), `http://room123.run.pinggy-free.link`,
    announcement.replaceAll('room123', '-invalid'), announcement.replaceAll('room123', 'a.b'),
  ]) expect(parsePinggyOrigin(invalid)).toBeUndefined();
});

it('bundles only the host key matching the official fingerprint for the exact Pinggy endpoint', () => {
  const line = readFileSync(new URL('./pinggy.known_hosts', import.meta.url), 'utf8').trim();
  expect(line).toMatch(/^\[free\.pinggy\.io\]:443 ssh-rsa [A-Za-z0-9+/]+={0,2}$/);
  const blob = Buffer.from(line.split(' ')[2], 'base64');
  expect(createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')).toBe('nFd5rfJMGuZXvfeRzJ/BtT3TfksAxTWMajcrHRcI7AM');
});

it('opens only a verified-host OpenSSH reverse tunnel to the private room port and waits for close on stop', async () => {
  const startedAt = Date.now();
  const { child, opened } = await launched();
  expect(spawn).toHaveBeenCalledWith(ssh, expect.arrayContaining(['-F', 'none', '-T', '-p', '443', 'BatchMode=yes',
    'StrictHostKeyChecking=yes', 'GlobalKnownHostsFile=none', 'VerifyHostKeyDNS=no', 'UpdateHostKeys=no',
    'HostKeyAlgorithms=rsa-sha2-512,rsa-sha2-256', 'ForwardAgent=no', 'IdentityAgent=none', 'IdentitiesOnly=yes',
    'PreferredAuthentications=publickey', '-i', identityPath, 'ExitOnForwardFailure=yes',
    '0:127.0.0.1:44001', 'http@free.pinggy.io']), expect.objectContaining({ windowsHide: true }));
  const pinPath = fileURLToPath(new URL('./pinggy.known_hosts', import.meta.url)).replaceAll('\\', '/');
  const args = vi.mocked(spawn).mock.calls[0][1] as string[];
  expect(args.filter((arg) => arg.startsWith('UserKnownHostsFile='))).toEqual([`UserKnownHostsFile="${pinPath}"`]);
  child.stdout.write(`${announcement}\n`);
  const tunnel = await opened;
  expect(tunnel.origin).toBe(origin);
  expect(tunnel.expiresAt - startedAt).toBeGreaterThanOrEqual(60 * 60_000);
  expect(tunnel.expiresAt - Date.now()).toBeLessThanOrEqual(60 * 60_000);
  const stopped = tunnel.stop();
  expect(tunnel.stop()).toBe(stopped);
  expect(child.kill).toHaveBeenCalledTimes(1);
  child.emit('close', 0, null);
  await stopped;
  expect(dispose).toHaveBeenCalledTimes(1);
});

it('does not start SSH when preparing the temporary identity fails', async () => {
  vi.mocked(createPinggyIdentity).mockRejectedValueOnce(new Error('无法创建 Pinggy 临时密钥'));
  await expect(openPinggy(44001, new AbortController().signal)).rejects.toThrow('无法创建 Pinggy 临时密钥');
  expect(spawn).not.toHaveBeenCalled();
});

it('discards the prepared identity on cancel before SSH launches', async () => {
  const control = new AbortController();
  vi.mocked(createPinggyIdentity).mockImplementationOnce(async () => {
    control.abort();
    return { ssh, path: identityPath, dispose };
  });
  await expect(openPinggy(44001, control.signal)).rejects.toBe(control.signal.reason);
  expect(spawn).not.toHaveBeenCalled();
  expect(dispose).toHaveBeenCalledTimes(1);
});

it.each([['Host key verification failed.', '主机密钥'], ['Error: remote port forwarding failed for listen port 80', '反向转发'],
  ['untrusted output https://example.test', '未获得临时地址']])('reports an early exit safely: %s', async (message, expected) => {
  const { child, opened } = await launched();
  child.stderr.write(`${message}\n`);
  child.emit('close', 255, null);
  await expect(opened).rejects.toThrow(expected);
});

it.each([
  ['ssh: Could not resolve hostname free.pinggy.io: No such host is known.', 'DNS'],
  ['ssh: connect to host free.pinggy.io port 443: Connection timed out', 'TCP 443 连接超时'],
  ['Connection timed out during banner exchange\nConnection to 192.0.2.1 port 443 timed out', 'TCP 已连接，但 SSH 握手超时'],
  ['ssh: connect to host free.pinggy.io port 443: Connection refused', 'TCP 443 连接被拒绝'],
  ['ssh: connect to host free.pinggy.io port 443: Network is unreachable', '目标网络不可达'],
  ['kex_exchange_identification: read: Connection reset by peer', 'SSH 握手期间连接被重置'],
  ['Connection closed by 192.0.2.1 port 443', 'SSH 连接被对端关闭'],
  ['nokey@free.pinggy.io: Permission denied (publickey).', 'SSH 认证被拒绝'],
  ['ssh: no matching host key type found. Their offer: legacy-algorithm', 'SSH 算法不兼容'],
  ['command-line: line 0: Bad configuration option: unexpected', 'SSH 客户端不支持'],
])('distinguishes status 255 causes without exposing raw SSH output: %s', async (message, expected) => {
  const { child, opened } = await launched();
  child.stdout.write('Diagnostic: do not show https://example.test/?token=private-invite\n');
  child.stderr.write(`${message}\n`);
  child.emit('close', 255, null);
  const error = String(await opened.catch((reason: Error) => reason));
  expect(error).toContain(expected);
  expect(error).not.toMatch(/private-invite|192\.0\.2\.1|legacy-algorithm/);
});

it('does not override a specific SSH error with a following generic disconnect', async () => {
  const { child, opened } = await launched();
  child.stderr.write('no matching host key type found. Their offer: legacy-algorithm\nConnection closed by 192.0.2.1 port 443\n');
  child.emit('close', 255, null);
  await expect(opened).rejects.toThrow('SSH 算法不兼容');
});

it('reports missing OpenSSH', async () => {
  const { child, opened } = await launched();
  child.emit('error', Object.assign(new Error('missing'), { code: 'ENOENT' }));
  child.emit('close', -1, null);
  await expect(opened).rejects.toThrow('找不到 OpenSSH');
});

it('terminates SSH before rejecting a cancelled startup', async () => {
  const control = new AbortController();
  const { child, opened } = await launched(control.signal);
  control.abort();
  expect(child.kill).toHaveBeenCalledTimes(1);
  child.emit('close', 1, null);
  await expect(opened).rejects.toBe(control.signal.reason);
  expect(dispose).toHaveBeenCalledTimes(1);
});

it('signals unexpected SSH exit or address rotation instead of advertising a stale origin', async () => {
  for (const rotate of [false, true]) {
    const { child, opened } = await launched();
    child.stderr.write(`${announcement}\n`);
    const tunnel = await opened;
    if (rotate) child.stderr.write(`${announcement.replaceAll('room123', 'next-room')}\n`);
    else child.emit('close', 1, null);
    expect(tunnel.signal.aborted).toBe(true);
    if (rotate) child.emit('close', 0, null);
    await tunnel.stop();
  }
});
