import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { beforeEach, expect, it, vi } from 'vitest';
import { resolveOpenSsh } from './pinggy-identity.ts';
import { openTunl, parseTunlOrigin } from './tunl.ts';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
vi.mock('./pinggy-identity.ts', () => ({ resolveOpenSsh: vi.fn() }));

const ssh = '/example/openssh/ssh';
const origin = 'https://test-room.tunl.online';
const banner = `  \u001b[90mPublic URL \u001b[0m \u001b[4;34m${origin}\u001b[0m`;

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(resolveOpenSsh).mockResolvedValue({ ssh, keygen: '/example/openssh/ssh-keygen' });
});

it('accepts only the single-label HTTPS origin announced on a Public URL line', () => {
  expect(parseTunlOrigin(banner)).toBe(origin);
  expect(parseTunlOrigin(`Public URL ${origin}/`)).toBe(origin);
  for (const line of [origin, `Inspector ${origin}`, `Public URL ${origin}:443`, `Public URL ${origin}/path`,
    `Public URL ${origin}?x=1`, `Public URL ${origin}#x`, `Public URL ${origin}.evil.test`,
    'Public URL https://user@test-room.tunl.online', 'Public URL http://test-room.tunl.online',
    'Public URL https://www.tunl.online', 'Public URL https://tunl.online', 'Public URL https://a.b.tunl.online',
  ]) expect(parseTunlOrigin(line)).toBeUndefined();
});

it.each([
  ['Timeout, server 192.0.2.1 not responding.', 'SSH 保活超时'],
  ['Connection to 192.0.2.1 closed by remote host.', 'SSH 连接被对端关闭'],
  ['client_loop: send disconnect: Connection reset by peer: secret-token', 'SSH 连接被重置'],
  ['client_loop: send disconnect: Broken pipe', 'SSH 连接写入失败'],
  ['raw error secret-token 192.0.2.1', '未识别 SSH 的具体失败原因'],
])('classifies SSH exit without exposing raw stderr: %s', async (line, hint) => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, signalCode: null, kill: vi.fn(),
  });
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  const opened = openTunl(44001, new AbortController().signal);
  void opened.catch(() => undefined);
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
  child.stdout.write(`${banner}\n`);
  const tunnel = await opened;
  child.stderr.write(`${line}\n`);
  child.emit('close', 4294967295, null);
  const { message } = tunnel.signal.reason as Error;
  expect(message).toContain('退出码 -1');
  expect(message).toContain(hint);
  expect(message).not.toMatch(/secret-token|192\.0\.2\.1/);
  await tunnel.stop();
});

it('uses isolated anonymous authentication without offering system identities and stops when the address changes', async () => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, signalCode: null, kill: vi.fn(() => { child.emit('close', 0, null); return true; }),
  });
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  const opened = openTunl(44001, new AbortController().signal);
  void opened.catch(() => undefined);
  await vi.waitFor(() => expect(spawn).toHaveBeenCalledOnce());
  expect(spawn).toHaveBeenCalledWith(ssh, expect.arrayContaining(['-F', 'none', '-T', '-p', '2222',
    'StrictHostKeyChecking=yes', 'HostKeyAlgorithms=ssh-ed25519', 'GlobalKnownHostsFile=none', 'UpdateHostKeys=no',
    'IdentityAgent=none', 'PubkeyAuthentication=no', 'PasswordAuthentication=no', 'ForwardAgent=no',
    'PreferredAuthentications=keyboard-interactive', 'NumberOfPasswordPrompts=1', 'BatchMode=no',
    'ExitOnForwardFailure=yes', '80:127.0.0.1:44001', 'anonymous@tunl.online']), expect.objectContaining({
    windowsHide: true, env: expect.objectContaining({ SSH_ASKPASS_REQUIRE: 'force' }),
  }));
  expect(vi.mocked(spawn).mock.calls[0][1]).not.toContain('-i');
  child.stdout.write(`${banner}\n`);
  const tunnel = await opened;
  expect(tunnel.origin).toBe(origin);
  expect(tunnel.expiresAt).toBeUndefined();
  child.stdout.write(`${banner.replace('test-room', 'next-room')}\n`);
  expect(tunnel.signal.reason.message).toContain('已更换临时地址');
  await tunnel.stop();
  expect(child.kill).toHaveBeenCalledOnce();
});
