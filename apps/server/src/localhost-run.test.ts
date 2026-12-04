import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { beforeEach, expect, it, vi } from 'vitest';
import { openLocalhostRun, parseLocalhostRunOrigin } from './localhost-run.ts';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
const origin = 'https://room123.lhr.life';
const announcement = `room123.lhr.life tunneled with tls termination, ${origin}`;

function childProcess() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(),
    exitCode: null, signalCode: null, kill: vi.fn(),
  });
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  return child;
}

beforeEach(() => vi.resetAllMocks());

it('accepts only a provider announcement for exactly the matching public HTTPS origin', () => {
  expect(parseLocalhostRunOrigin(announcement)).toBe(origin);
  expect(parseLocalhostRunOrigin(`  \u001b[32m${announcement}\u001b[0m  `)).toBe(origin);
  for (const invalid of [origin, `Help: ${announcement}`, `${announcement}:443`, `${announcement}/`,
    `${announcement}?a=b`, `${announcement}#room`, `${announcement}.example.test`, `${announcement}@example.test`,
    announcement.replace(origin, 'https://another.lhr.life'), announcement.replaceAll('.lhr.life', '.example.test'),
    announcement.replaceAll('room123', '-invalid'), announcement.replaceAll('room123', 'a.b'),
  ]) expect(parseLocalhostRunOrigin(invalid)).toBeUndefined();
});

it('opens only a verified-host OpenSSH reverse tunnel to the private room port and waits for close on stop', async () => {
  const child = childProcess();
  const opened = openLocalhostRun(44001, new AbortController().signal);
  expect(spawn).toHaveBeenCalledWith('ssh', expect.arrayContaining(['-F', 'none', '-T', 'BatchMode=yes',
    'StrictHostKeyChecking=yes', 'ForwardAgent=no', 'ExitOnForwardFailure=yes',
    '80:127.0.0.1:44001', 'nokey@localhost.run']), expect.objectContaining({ windowsHide: true }));
  child.stdout.write(`${announcement}\n`);
  const tunnel = await opened;
  expect(tunnel.origin).toBe(origin);
  const stopped = tunnel.stop();
  expect(tunnel.stop()).toBe(stopped);
  expect(child.kill).toHaveBeenCalledTimes(1);
  child.emit('close', 0, null);
  await stopped;
});

it.each([['Host key verification failed.', '主机密钥'], ['Error: remote port forwarding failed for listen port 80', '反向转发'],
  ['untrusted output https://example.test', '未获得临时地址']])('reports an early exit safely: %s', async (message, expected) => {
  const child = childProcess();
  const opened = openLocalhostRun(44001, new AbortController().signal);
  child.stderr.write(`${message}\n`);
  child.emit('close', 255, null);
  await expect(opened).rejects.toThrow(expected);
});

it.each([
  ['ssh: Could not resolve hostname localhost.run: No such host is known.', 'DNS'],
  ['ssh: connect to host localhost.run port 22: Connection timed out', 'TCP 22 连接超时'],
  ['Connection timed out during banner exchange\nConnection to 192.0.2.1 port 22 timed out', 'TCP 已连接，但 SSH 握手超时'],
  ['ssh: connect to host localhost.run port 22: Connection refused', 'TCP 22 连接被拒绝'],
  ['ssh: connect to host localhost.run port 22: Network is unreachable', '目标网络不可达'],
  ['kex_exchange_identification: read: Connection reset by peer', 'SSH 握手期间连接被重置'],
  ['Connection closed by 192.0.2.1 port 22', 'SSH 连接被对端关闭'],
  ['nokey@localhost.run: Permission denied (publickey).', 'SSH 认证被拒绝'],
  ['ssh: no matching host key type found. Their offer: legacy-algorithm', 'SSH 算法不兼容'],
  ['command-line: line 0: Bad configuration option: unexpected', 'SSH 客户端不支持'],
])('distinguishes status 255 causes without exposing raw SSH output: %s', async (message, expected) => {
  const child = childProcess();
  const opened = openLocalhostRun(44001, new AbortController().signal);
  child.stdout.write('Diagnostic: do not show https://example.test/?token=private-invite\n');
  child.stderr.write(`${message}\n`);
  child.emit('close', 255, null);
  const error = String(await opened.catch((reason: Error) => reason));
  expect(error).toContain(expected);
  expect(error).not.toMatch(/private-invite|192\.0\.2\.1|legacy-algorithm/);
});

it('does not override a specific SSH error with a following generic disconnect', async () => {
  const child = childProcess();
  const opened = openLocalhostRun(44001, new AbortController().signal);
  child.stderr.write('no matching host key type found. Their offer: legacy-algorithm\nConnection closed by 192.0.2.1 port 22\n');
  child.emit('close', 255, null);
  await expect(opened).rejects.toThrow('SSH 算法不兼容');
});

it('reports missing OpenSSH', async () => {
  const child = childProcess();
  const opened = openLocalhostRun(44001, new AbortController().signal);
  child.emit('error', Object.assign(new Error('missing'), { code: 'ENOENT' }));
  child.emit('close', -1, null);
  await expect(opened).rejects.toThrow('找不到 OpenSSH');
});

it('terminates SSH before rejecting a cancelled startup', async () => {
  const child = childProcess();
  const control = new AbortController();
  const opened = openLocalhostRun(44001, control.signal);
  control.abort();
  expect(child.kill).toHaveBeenCalledTimes(1);
  child.emit('close', 1, null);
  await expect(opened).rejects.toBe(control.signal.reason);
});

it('signals unexpected SSH exit or address rotation instead of advertising a stale origin', async () => {
  for (const rotate of [false, true]) {
    const child = childProcess();
    const opened = openLocalhostRun(44001, new AbortController().signal);
    child.stderr.write(`${announcement}\n`);
    const tunnel = await opened;
    if (rotate) child.stderr.write(`${announcement.replaceAll('room123', 'next-room')}\n`);
    else child.emit('close', 1, null);
    expect(tunnel.signal.aborted).toBe(true);
    if (rotate) child.emit('close', 0, null);
    await tunnel.stop();
  }
});
