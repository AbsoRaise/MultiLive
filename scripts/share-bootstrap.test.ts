import { afterEach, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { buildHost, prepareShare, hostSourceKey, npmDependenciesReady } from './share-bootstrap.ts';
import { installTool } from './share-tools.ts';
import { parseShareOptions } from '../apps/server/src/share-options.ts';

const dirs: string[] = [];
async function temp() {
  const path = await mkdtemp(join(tmpdir(), 'multilive-bootstrap-test-'));
  dirs.push(path);
  return path;
}
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
const signal = () => new AbortController().signal;

it.each([
  [[], true, true],
  [['--view-only', '--provider', 'pinggy'], false, true],
  [['--remote-control', '--origin', 'https://share.example'], true, false],
] as const)('prepares only the dependencies for %j', async (args, host, ssh) => {
  const tools = { npm: vi.fn(async () => {}), host: vi.fn(async () => ({ host: 'host.exe', ffmpeg: 'ffmpeg.exe' })),
    ssh: vi.fn(async () => 'ssh-dir'), build: vi.fn(async () => {}), start: vi.fn(async () => {}) };
  await prepareShare([...args], 'win32', 'x64', signal(), tools);
  expect(tools.npm).toHaveBeenCalledOnce();
  expect(tools.host).toHaveBeenCalledTimes(Number(host));
  expect(tools.ssh).toHaveBeenCalledTimes(Number(ssh));
  expect(tools.build).toHaveBeenCalledBefore(tools.start);
  expect(tools.start).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    ...(host && { MULTILIVE_HOST: 'host.exe', MULTILIVE_FFMPEG: 'ffmpeg.exe' }),
    ...(ssh && { MULTILIVE_OPENSSH_DIR: 'ssh-dir' }),
  }));
});

it('rejects unsupported arguments and platforms before preparing dependencies', async () => {
  const npm = vi.fn();
  const tools = { npm, host: vi.fn(), ssh: vi.fn(), build: vi.fn(), start: vi.fn() };
  expect(() => parseShareOptions(['--remote-control', '--view-only'])).toThrow('用法');
  await expect(prepareShare([], 'linux', 'x64', signal(), tools)).rejects.toThrow('Windows x64');
  expect(npm).not.toHaveBeenCalled();
});

it('does not build the web app or start a tunnel when dependency preparation fails', async () => {
  const tools = { npm: vi.fn(), host: vi.fn(async () => { throw new Error('dependency failed'); }),
    ssh: vi.fn(), build: vi.fn(), start: vi.fn() };
  await expect(prepareShare([], 'win32', 'x64', signal(), tools)).rejects.toThrow('dependency failed');
  expect(tools.build).not.toHaveBeenCalled();
  expect(tools.start).not.toHaveBeenCalled();
});

it('includes embedded assets and go.sum in the Host cache key, but not bin', async () => {
  const host = await temp();
  await mkdir(join(host, 'bin'));
  await writeFile(join(host, 'main.go'), 'main');
  await writeFile(join(host, 'go.mod'), 'go 1.24.0');
  await writeFile(join(host, 'go.sum'), 'sum');
  await mkdir(join(host, 'internal', 'assets'), { recursive: true });
  const asset = join(host, 'internal', 'assets', 'index.html');
  await writeFile(asset, 'original');
  const initial = await hostSourceKey(host);
  await writeFile(join(host, 'bin', 'host.exe'), 'exe');
  expect(await hostSourceKey(host)).toBe(initial);
  await writeFile(asset, 'new');
  const changed = await hostSourceKey(host);
  expect(changed).not.toBe(initial);
  await writeFile(join(host, 'go.sum'), 'new sum');
  expect(await hostSourceKey(host)).not.toBe(changed);
});

it('builds the Host once per source key and never publishes a failed build', async () => {
  const dir = await temp();
  const cache = join(dir, 'store');
  const source = join(dir, 'src');
  await mkdir(source);
  await writeFile(join(source, 'main.go'), 'initial');
  const build = vi.fn(async (output: string) => { await writeFile(output, 'native exe'); });
  const first = await buildHost(source, cache, signal(), build);
  expect(await buildHost(source, cache, signal(), build)).toBe(first);
  expect(build).toHaveBeenCalledOnce();
  await writeFile(join(source, 'main.go'), 'changed');
  await expect(buildHost(source, cache, signal(), async (output) => {
    await writeFile(output, 'partial');
    throw new Error('build failed');
  })).rejects.toThrow('build failed');
  expect(await readdir(cache)).toHaveLength(1);
  expect(await buildHost(source, cache, signal(), build)).not.toBe(first);
  expect(build).toHaveBeenCalledTimes(2);
});

it('rebuilds a damaged Host cache entry even if its directory is not empty', async () => {
  const source = await temp();
  const cache = await temp();
  const build = vi.fn(async (file: string) => { await writeFile(file, 'host'); });
  const initial = await buildHost(source, cache, signal(), build);
  await writeFile(join(dirname(initial), 'leftover'), 'keep');
  await rm(initial);
  const repaired = await buildHost(source, cache, signal(), build);
  expect(await readFile(repaired, 'utf8')).toBe('host');
  expect(await buildHost(source, cache, signal(), build)).toBe(repaired);
  expect(build).toHaveBeenCalledTimes(2);
});

it('recognizes a locked npm install and detects a missing or stale dependency', async () => {
  const dir = await temp();
  const pkg = { version: '1.0.0', integrity: 'sha512-test' };
  const locked = { packages: { '': {}, 'node_modules/example': pkg, 'node_modules/macos': { ...pkg, os: ['darwin'], optional: true } } };
  await writeFile(join(dir, 'package-lock.json'), JSON.stringify(locked));
  expect(await npmDependenciesReady(dir, 'win32', 'x64')).toBe(false);
  await mkdir(join(dir, 'node_modules', 'example'), { recursive: true });
  await writeFile(join(dir, 'node_modules', 'example', 'package.json'), JSON.stringify(pkg));
  const hidden = join(dir, 'node_modules', '.package-lock.json');
  await writeFile(hidden, JSON.stringify({ packages: { 'node_modules/example': pkg } }));
  expect(await npmDependenciesReady(dir, 'win32', 'x64')).toBe(false);
  await mkdir(join(dir, 'node_modules', '.bin'));
  await writeFile(join(dir, 'node_modules', '.bin', 'tsc.cmd'), 'tsc shim');
  await writeFile(join(dir, 'node_modules', '.bin', 'vite.cmd'), 'vite shim');
  expect(await npmDependenciesReady(dir, 'win32', 'x64')).toBe(true);
  await rm(join(dir, 'node_modules', '.bin', 'vite.cmd'));
  expect(await npmDependenciesReady(dir, 'win32', 'x64')).toBe(false);
  await writeFile(join(dir, 'node_modules', '.bin', 'vite.cmd'), 'vite shim');
  await writeFile(hidden, JSON.stringify({ packages: { 'node_modules/example': { ...pkg, version: '0.9.0' } } }));
  expect(await npmDependenciesReady(dir, 'win32', 'x64')).toBe(false);
});

const payload = Buffer.from('fake zip content');
const tool = { id: 'tool', version: '1', url: 'https://example.test/tool.zip', hosts: ['example.test'],
  sha256: createHash('sha256').update(payload).digest('hex'), maxBytes: 50, files: ['bin/tool.exe'] };
function installer() {
  return {
    fetch: vi.fn<typeof fetch>(async () => new Response(payload)),
    extract: vi.fn(async (_archive: string, dest: string) => {
      await mkdir(join(dest, 'bin'), { recursive: true });
      await writeFile(join(dest, 'bin', 'tool.exe'), 'verified');
    }),
    log: vi.fn(),
  };
}

it('verifies before extraction and reuses the published tool', async () => {
  const cache = await temp();
  const ops = installer();
  const install = await installTool(tool, cache, signal(), ops);
  expect(await readFile(join(install, 'bin', 'tool.exe'), 'utf8')).toBe('verified');
  expect(await installTool(tool, cache, signal(), ops)).toBe(install);
  expect(ops.fetch).toHaveBeenCalledOnce();
  expect(ops.extract).toHaveBeenCalledOnce();
});

it('reinstalls a tool if a required cached file was removed or the tool no longer runs', async () => {
  const cache = await temp();
  const ops = installer();
  const initial = await installTool(tool, cache, signal(), ops);
  await writeFile(join(initial, 'bin', 'tool.exe'), 'no longer runs');
  const verify = async (dir: string) => (await readFile(join(dir, 'bin', 'tool.exe'), 'utf8')) === 'verified';
  const repaired = await installTool(tool, cache, signal(), { ...ops, verify });
  expect(await verify(repaired)).toBe(true);
  await rm(join(repaired, 'bin', 'tool.exe'));
  const repairedAgain = await installTool(tool, cache, signal(), { ...ops, verify });
  expect(await verify(repairedAgain)).toBe(true);
  expect(await installTool(tool, cache, signal(), { ...ops, verify })).toBe(repairedAgain);
  expect(ops.fetch).toHaveBeenCalledTimes(3);
});

const alternate = { ...tool, fallback: { url: 'https://alternate.test/tool.zip', hosts: ['alternate.test'] } };

it('uses the verified fallback when the first download fails to connect', async () => {
  const cache = await temp();
  const ops = installer();
  ops.fetch.mockRejectedValueOnce(new TypeError('fetch failed', { cause: { code: 'ENOTFOUND', message: 'do not print proxy credentials' } }));
  await installTool(alternate, cache, signal(), ops);
  expect(ops.fetch.mock.calls.map(([url]) => String(url))).toEqual([tool.url, alternate.fallback.url]);
  expect(ops.log).toHaveBeenCalledWith(expect.stringContaining('ENOTFOUND'));
  expect(ops.log.mock.calls.flat().join(' ')).not.toContain('proxy credentials');
  expect(ops.extract).toHaveBeenCalledOnce();
});

it('uses the verified fallback after a mid-download network failure', async () => {
  const cache = await temp();
  const ops = installer();
  ops.fetch.mockResolvedValueOnce(new Response(new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from('partial')); },
    pull(controller) { controller.error(new TypeError('terminated', { cause: { code: 'UND_ERR_SOCKET' } })); },
  })));
  await installTool(alternate, cache, signal(), ops);
  expect(ops.fetch).toHaveBeenCalledTimes(2);
  expect(ops.extract).toHaveBeenCalledOnce();
});

it('reports useful network causes when both sources fail', async () => {
  const cache = await temp();
  const ops = installer();
  ops.fetch.mockRejectedValueOnce(new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }))
    .mockRejectedValueOnce(new TypeError('fetch failed', { cause: { errors: [{ code: 'ETIMEDOUT' }] } }));
  await expect(installTool(alternate, cache, signal(), ops)).rejects.toThrow(/example\.test.*ENOTFOUND.*alternate\.test.*ETIMEDOUT/);
  expect(ops.extract).not.toHaveBeenCalled();
  expect(await readdir(cache)).toEqual([]);
});

it('applies the original checksum to the fallback after a failed HTTP response', async () => {
  const cache = await temp();
  const ops = installer();
  ops.fetch.mockResolvedValueOnce(new Response(null, { status: 503 })).mockResolvedValueOnce(new Response('wrong content'));
  await expect(installTool(alternate, cache, signal(), ops)).rejects.toThrow('SHA-256');
  expect(ops.fetch).toHaveBeenCalledTimes(2);
  expect(ops.extract).not.toHaveBeenCalled();
});

it('does not fall back after a checksum mismatch, untrusted redirect, or cancellation', async () => {
  const cache = await temp();
  const ops = installer();
  ops.fetch.mockResolvedValueOnce(new Response('wrong content'));
  await expect(installTool(alternate, cache, signal(), ops)).rejects.toThrow('SHA-256');
  ops.fetch.mockResolvedValueOnce(Response.redirect(alternate.fallback.url, 302));
  await expect(installTool(alternate, cache, signal(), ops)).rejects.toThrow('白名单');
  const abort = new AbortController();
  ops.fetch.mockImplementationOnce(async () => { abort.abort(); throw new TypeError('fetch failed'); });
  await expect(installTool(alternate, cache, abort.signal, ops)).rejects.toMatchObject({ name: 'AbortError' });
  expect(ops.fetch).toHaveBeenCalledTimes(3);
  expect(ops.extract).not.toHaveBeenCalled();
});

it('does not publish a partial installation on checksum mismatch or cancellation', async () => {
  const cache = await temp();
  const ops = installer();
  await expect(installTool({ ...tool, sha256: '0'.repeat(64) }, cache, signal(), ops)).rejects.toThrow('SHA-256');
  expect(ops.extract).not.toHaveBeenCalled();
  const abort = new AbortController();
  ops.extract.mockImplementationOnce(async () => { abort.abort(); });
  await expect(installTool(tool, cache, abort.signal, ops)).rejects.toMatchObject({ name: 'AbortError' });
  expect(await readdir(cache)).toEqual([]);
});

it('publishes a complete installation even across concurrent starts', async () => {
  const cache = await temp();
  const ops = installer();
  const roots = await Promise.all([installTool(tool, cache, signal(), ops), installTool(tool, cache, signal(), ops)]);
  expect(roots[0]).toBe(roots[1]);
  expect(await readdir(cache)).toHaveLength(1);
  expect(await readFile(join(roots[0], 'bin', 'tool.exe'), 'utf8')).toBe('verified');
});
