import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { beforeEach, expect, it, vi } from 'vitest';
import { openQuickTunnel, QuickTunnelProvisioningError } from './quick-tunnel.ts';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));

function processFixture() {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null, kill: vi.fn(),
  });
  vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
  return child;
}

beforeEach(() => vi.resetAllMocks());

it('explains a nonzero exit with the original error and a targeted hint', async () => {
  const child = processFixture();
  const opened = openQuickTunnel(44001, new AbortController().signal, 'cloudflared');
  child.stderr.write('2026-12-04T07:01:00Z INF Requesting new quick Tunnel\n');
  child.stderr.write('2026-12-04T07:01:01Z ERR failed to request quick Tunnel: could not resolve api.trycloudflare.com: no such host\n');
  child.emit('close', 1, null);
  const error = await opened.catch((failure: Error) => failure);
  expect(error).toBeInstanceOf(Error);
  expect(String(error)).toContain('退出码 1');
  expect(String(error)).toContain('no such host');
  expect(String(error)).toContain('DNS');
});

it('redacts secrets from the failure output and excludes raw startup settings', async () => {
  const child = processFixture();
  const opened = openQuickTunnel(44001, new AbortController().signal);
  child.stdout.write('INF Settings: map[token:private-setting]\n');
  child.stderr.write('ERR Get https://proxy-user:private-password@example.test/start?token=private-query: HTTP 429 token=private-token\n');
  child.emit('close', 1, null);
  const error = String(await opened.catch((failure: Error) => failure));
  expect(error).toContain('HTTP 429');
  expect(error).not.toMatch(/private-|proxy-user/);
  expect(error).toContain('限流');
});

it('classifies Cloudflare provisioning 429 specifically', async () => {
  const child = processFixture();
  const opened = openQuickTunnel(44001, new AbortController().signal);
  child.stderr.write('quick tunnel provisioning failed with status 429: [10000] Tunnelstore request failed\n');
  child.emit('close', 1, null);
  const error = await opened.catch((failure: Error) => failure);
  expect(error).toBeInstanceOf(QuickTunnelProvisioningError);
  expect(error).toMatchObject({ status: 429 });
  expect(String(error)).toContain('Tunnelstore request failed');
});

it('does not classify unrelated diagnostic numbers as provisioning errors', async () => {
  const child = processFixture();
  const opened = openQuickTunnel(44001, new AbortController().signal);
  child.stderr.write('ERR connection failed at PID 429\n');
  child.emit('close', 1, null);
  const error = await opened.catch((failure: Error) => failure);
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(QuickTunnelProvisioningError);
});

it('keeps optional startup warnings from preventing success', async () => {
  const child = processFixture();
  const opened = openQuickTunnel(44001, new AbortController().signal);
  child.stderr.write('ERR Cannot determine default origin certificate path. No file cert.pem\n');
  child.stdout.write('INF | https://test-room.trycloudflare.com |\n');
  const tunnel = await opened;
  expect(tunnel.origin).toBe('https://test-room.trycloudflare.com');
  child.emit('close', 1, null);
  expect(tunnel.signal.aborted).toBe(true);
});
