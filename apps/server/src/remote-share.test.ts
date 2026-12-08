import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { publicRemoteOrigin, readRemoteOptions, runManagedHost } from './remote-share.ts';
import { MissingLinkedTokenError } from './local-operator.ts';

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn }));

const room = '9d4fa718-2e57-4d63-9210-de93217117c6';
const inviteToken = 'a'.repeat(43);

function managedHost(allowAdminFallback?: true) {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), kill: vi.fn() });
  spawn.mockReset().mockReturnValue(child);
  const abort = new AbortController();
  const ready = vi.fn();
  const session = { roomId: room, memberId: 'host', sessionToken: 'private-host-token', inviteToken };
  const signalOrigin = 'http://127.0.0.1:3001';
  const publicOrigin = 'https://meet.example';
  const input = once(child.stdin, 'data').then(([data]) => JSON.parse(data.toString()));
  const done = runManagedHost('host.exe', { session, signalOrigin, publicOrigin, attached: true, allowAdminFallback, signal: abort.signal, ready });
  return { child, abort, ready, input, done, session, signalOrigin, publicOrigin };
}

it('sends only the local session and display origin to the Host, then publishes once after ready', async () => {
  const { child, ready, input, done, session, signalOrigin, publicOrigin } = managedHost();
  expect(spawn).toHaveBeenCalledWith('host.exe', ['--managed'], expect.objectContaining({ stdio: ['pipe', 'pipe', 'inherit'] }));
  expect(await input).toEqual({ origin: signalOrigin, publicOrigin, attached: true,
    roomId: session.roomId, memberId: session.memberId, sessionToken: session.sessionToken });
  expect(ready).not.toHaveBeenCalled();
  child.stdout.write('ready\nready\n');
  expect(ready).toHaveBeenCalledOnce();
  child.emit('close', 0);
  await done;
});

it('reports the precise early linked-token failure and ignores late readiness', async () => {
  const { child, ready, done } = managedHost();
  child.stdout.write('missing-linked-token\nready\n');
  expect(child.stdin.writableEnded).toBe(true);
  child.emit('close', 1);
  await expect(done).rejects.toBeInstanceOf(MissingLinkedTokenError);
  expect(ready).not.toHaveBeenCalled();
});

it.each([undefined, true] as const)('only accepts administrator readiness after confirmation (%s)', async (allowAdminFallback) => {
  const { child, ready, input, done } = managedHost(allowAdminFallback);
  expect((await input).allowAdminFallback).toBe(allowAdminFallback);
  child.stdout.write('ready-administrator\n');
  child.emit('close', 0);
  if (allowAdminFallback) {
    await done;
    expect(ready).toHaveBeenCalledExactlyOnceWith(true);
  } else {
    expect(child.stdin.writableEnded).toBe(true);
    await expect(done).rejects.toThrow('未经本机确认');
    expect(ready).not.toHaveBeenCalled();
  }
});

it('reports a clean early exit as not ready', async () => {
  const { child, ready, done } = managedHost();
  child.emit('close', 0);
  await expect(done).rejects.toThrow('在准备完成前退出');
  expect(ready).not.toHaveBeenCalled();
});

it('closes Host stdin on cancellation and ignores late readiness', async () => {
  const { child, abort, ready, done } = managedHost();
  abort.abort();
  expect(child.stdin.writableEnded).toBe(true);
  child.stdout.write('ready\n');
  child.emit('close', 1);
  await done;
  expect(child.kill).not.toHaveBeenCalled();
  expect(ready).not.toHaveBeenCalled();
});

describe('explicit remote host startup', () => {
  it('preserves explicit local and self-managed HTTPS modes', () => {
    expect(readRemoteOptions(['--remote-control'])).toEqual({ publicOrigin: undefined });
    expect(readRemoteOptions(['--remote-control', '--origin', 'https://meet.example'])).toEqual({ publicOrigin: 'https://meet.example' });
    expect(() => readRemoteOptions(['--remote-control', '--provider', 'pinggy'])).toThrow();
    expect(() => readRemoteOptions(['--remote-control', '--origin', 'https://first.example', '--origin', 'https://second.example'])).toThrow();
  });

  it('rejects custom HTTP origins and URLs with credentials, paths or fragments', () => {
    for (const url of ['http://meet.example', 'https://a:b@meet.example', 'https://meet.example/x', 'https://meet.example/#x']) {
      expect(() => publicRemoteOrigin(url)).toThrow();
    }
  });

});
