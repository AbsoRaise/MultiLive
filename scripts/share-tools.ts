import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import { pipeline } from 'node:stream/promises';

export const artifacts = {
  go: {
    id: 'go', version: '1.27.4', url: 'https://go.dev/dl/go1.27.4.windows-amd64.zip',
    hosts: ['go.dev', 'dl.google.com'], sha256: '178ab98950ac69ab25069307dc6ade79f3816e414cce95b4da166a115cde1e7e',
    maxBytes: 85_000_000, files: ['go/bin/go.exe', 'go/VERSION'],
  },
  ffmpeg: {
    id: 'ffmpeg', version: '9.1', url: 'https://www.gyan.dev/ffmpeg/builds/packages/ffmpeg-9.1-essentials_build.zip',
    hosts: ['www.gyan.dev'], sha256: 'b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd',
    maxBytes: 200_000_000, files: ['ffmpeg-9.1-essentials_build/bin/ffmpeg.exe'],
  },
  ssh: {
    id: 'openssh', version: '10.4.0.0p1-Preview',
    url: 'https://github.com/PowerShell/Win32-OpenSSH/releases/download/10.4.0.0p1-Preview/OpenSSH-Win64.zip',
    hosts: ['github.com', 'release-assets.githubusercontent.com'], sha256: 'b67ff8becd203502190ec42ac7787c24c2cd3325ed7700485fe7a1c83d2a7957',
    maxBytes: 10_000_000, files: ['OpenSSH-Win64/ssh.exe', 'OpenSSH-Win64/ssh-keygen.exe'],
  },
};

type Artifact = { id: string; version: string; url: string; hosts: string[]; sha256: string; maxBytes: number; files: string[] };
type Installer = {
  fetch: typeof fetch;
  extract: (archive: string, dir: string, signal: AbortSignal) => Promise<void>;
  log: (message: string) => void;
  verify?: (dir: string) => Promise<boolean>;
};

export async function isFile(path: string) {
  const stat = await lstat(path).catch(() => undefined);
  return stat?.isFile() === true && stat.size > 0;
}

type ValidateDir = (dir: string) => Promise<boolean>;

export async function findCachedDir(destination: string, valid: ValidateDir) {
  if (await valid(destination)) return destination;
  const parent = dirname(destination);
  const prefix = `${basename(destination)}.repair-`;
  const names = await readdir(parent).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const name of names) {
    if (name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length))) {
      const dir = join(parent, name);
      if (await valid(dir)) return dir;
    }
  }
}

export async function publishDir(staged: string, destination: string, valid: ValidateDir, signal: AbortSignal) {
  // Never move or replace a populated directory another session may be using.
  // Repairs are alternate generations of the same cache key.
  for (let i = 0; ; i++) {
    signal.throwIfAborted();
    const dir = i === 0 ? destination : `${destination}.repair-${i}`;
    try { await rename(staged, dir); return dir; }
    catch (error) {
      if (await valid(dir)) return dir;
      if (!await lstat(dir).catch(() => undefined)) throw error;
    }
  }
}

async function download(tool: Artifact, path: string, signal: AbortSignal, get: typeof fetch) {
  let url = new URL(tool.url);
  for (let redirects = 0; redirects <= 5; redirects++) {
    if (url.protocol !== 'https:' || url.port || url.username || url.password || !tool.hosts.includes(url.hostname)) {
      throw new Error('下载地址不在发行来源白名单内');
    }
    const response = await get(url, { signal, redirect: 'manual' });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get('location');
      if (!location) throw new Error('下载重定向缺少地址');
      url = new URL(location, url);
      continue;
    }
    if (response.status !== 200 || !response.body || Number(response.headers.get('content-length')) > tool.maxBytes) {
      await response.body?.cancel();
      throw new Error(`下载响应异常（HTTP ${response.status}）`);
    }
    const hash = createHash('sha256');
    let bytes = 0;
    const verify = new Transform({ transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      if (bytes > tool.maxBytes) { done(new Error('下载大小超出限制')); return; }
      hash.update(chunk);
      done(null, chunk);
    } });
    await pipeline(Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>), verify, createWriteStream(path, { flags: 'wx' }), { signal });
    if (hash.digest('hex') !== tool.sha256) throw new Error('SHA-256 校验失败');
    return;
  }
  throw new Error('下载重定向次数过多');
}

export async function installTool(tool: Artifact, cache: string, signal: AbortSignal, ops: Installer) {
  signal.throwIfAborted();
  const destination = join(cache, `${tool.id}-${tool.version}-${tool.sha256}`);
  const valid = async (dir: string) => (await Promise.all(tool.files.map((file) => isFile(join(dir, file))))).every(Boolean) &&
    (!ops.verify || await ops.verify(dir));
  const cached = await findCachedDir(destination, valid);
  if (cached) return cached;
  await mkdir(cache, { recursive: true });
  const staging = await mkdtemp(join(cache, '.tool-'));
  try {
    const archive = join(staging, 'tool.zip');
    const extracted = join(staging, 'extracted');
    ops.log(`正在下载并校验 ${tool.id} ${tool.version}…`);
    await download(tool, archive, AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)]), ops.fetch);
    signal.throwIfAborted();
    ops.log(`正在解压 ${tool.id} ${tool.version}…`);
    await ops.extract(archive, extracted, signal);
    signal.throwIfAborted();
    if (!await valid(extracted)) throw new Error('发行包缺少预期文件或工具无法运行');
    return await publishDir(extracted, destination, valid, signal);
  } catch (error) {
    signal.throwIfAborted();
    throw new Error(`${tool.id} ${tool.version} 准备失败：${error instanceof Error ? error.message : '未知错误'}`, { cause: error });
  } finally { await rm(staging, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
}
