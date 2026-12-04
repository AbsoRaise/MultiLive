import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resolveCloudflared } from './cloudflared.ts';

const binary = Buffer.from('cloudflared test fixture; never executed');
const release = {
  url: 'https://example.test/cloudflared.exe',
  file: 'cloudflared-test.exe',
  size: binary.length,
  sha256: createHash('sha256').update(binary).digest('hex'),
};
let cache: string;
const fetchBinary = vi.fn<typeof fetch>();
const availableOnPath = vi.fn<() => Promise<string | undefined>>();
const run = (signal = new AbortController().signal) => resolveCloudflared({
  signal, cache, release, fetchBinary, availableOnPath,
});

beforeEach(async () => {
  cache = await mkdtemp(join(tmpdir(), 'multi-live-cloudflared-'));
  availableOnPath.mockReset().mockResolvedValue(undefined);
  fetchBinary.mockReset().mockImplementation(async () => new Response(binary));
});
afterEach(() => rm(cache, { recursive: true, force: true }));

it('prefers an existing executable and never downloads', async () => {
  const installed = join(cache, 'installed', 'cloudflared.exe');
  availableOnPath.mockResolvedValue(installed);
  expect(await run()).toBe(installed);
  expect(fetchBinary).not.toHaveBeenCalled();
});

it('downloads a pinned release once and reuses the verified local copy', async () => {
  const target = join(cache, release.file);
  expect(await run()).toBe(target);
  expect(await readFile(target)).toEqual(binary);
  expect(await run()).toBe(target);
  expect(fetchBinary).toHaveBeenCalledTimes(1);
  expect(fetchBinary).toHaveBeenCalledWith(release.url, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(await readdir(cache)).toEqual([release.file]);
});

it('replaces a corrupted cached copy after checking SHA-256', async () => {
  const target = join(cache, release.file);
  await writeFile(target, Buffer.alloc(binary.length));
  expect(await run()).toBe(target);
  expect(await readFile(target)).toEqual(binary);
});

it('rejects same-sized but unverified bytes and removes the temporary file', async () => {
  fetchBinary.mockResolvedValue(new Response(Buffer.alloc(binary.length)));
  await expect(run()).rejects.toThrow('SHA-256');
  expect(await readdir(cache)).toEqual([]);
});

it('rejects oversized downloads and removes the temporary file', async () => {
  fetchBinary.mockResolvedValue(new Response(Buffer.alloc(binary.length + 1)));
  await expect(run()).rejects.toThrow('大小');
  expect(await readdir(cache)).toEqual([]);
});

it('cancels an in-progress download without leaving a partial executable', async () => {
  const controller = new AbortController();
  fetchBinary.mockImplementation(async () => {
    controller.abort();
    return new Response(binary);
  });
  await expect(run(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  expect(await readdir(cache)).toEqual([]);
});
