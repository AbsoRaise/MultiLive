import { createHash } from 'node:crypto';
import { constants, createReadStream, createWriteStream } from 'node:fs';
import { access, lstat, mkdir, mkdtemp, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream } from 'node:stream/web';

const version = '2026.12.0';
type Release = { file: string; url: string; size: number; sha256: string };
// Pinned to the checksum on Cloudflare's official GitHub release page (tag 2026.12.0).
const windowsX64: Release = {
  file: `cloudflared-${version}-windows-amd64.exe`,
  url: `https://github.com/cloudflare/cloudflared/releases/download/${version}/cloudflared-windows-amd64.exe`,
  size: 55_584_112,
  sha256: 'd0e5ea55d46d0d28e5b55029f5a960b08751594634eb75e43652aeeb0082bcba',
};

async function findOnPath() {
  const windows = process.platform === 'win32';
  for (const entry of (process.env.PATH ?? '').split(delimiter)) {
    const folder = entry.replace(/^"(.*)"$/, '$1');
    if (!isAbsolute(folder)) continue;
    const candidate = join(folder, windows ? 'cloudflared.exe' : 'cloudflared');
    try {
      if (!(await stat(candidate)).isFile()) continue;
      await access(candidate, windows ? constants.F_OK : constants.X_OK);
      return candidate;
    } catch { /* This PATH entry has no usable executable. */ }
  }
}

function defaultCache() {
  const local = process.env.LOCALAPPDATA;
  return join(local && isAbsolute(local) ? local : join(homedir(), 'AppData', 'Local'), 'MultiLive', 'tools');
}

async function isVerified(path: string, release: Release, signal: AbortSignal) {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size !== release.size) return false;
    const digest = createHash('sha256');
    for await (const chunk of createReadStream(path, { signal })) digest.update(chunk);
    return digest.digest('hex') === release.sha256;
  } catch {
    signal.throwIfAborted();
    return false;
  }
}

export async function resolveCloudflared({
  signal, cache = defaultCache(),
  release = process.platform === 'win32' && process.arch === 'x64' ? windowsX64 : undefined,
  fetchBinary = fetch, availableOnPath = findOnPath, onDownload,
}: {
  signal: AbortSignal;
  cache?: string;
  release?: Release;
  fetchBinary?: typeof fetch;
  availableOnPath?: () => Promise<string | undefined>;
  onDownload?: () => void;
}) {
  signal.throwIfAborted();
  const installed = await availableOnPath();
  signal.throwIfAborted();
  if (installed) return installed;
  if (!release) throw new Error('找不到 cloudflared。自动配置目前仅支持 Windows x64；请安装适合当前系统的官方版本并加入 PATH。');
  const target = join(cache, release.file);
  if (await isVerified(target, release, signal)) return target;

  await mkdir(cache, { recursive: true });
  const scratch = await mkdtemp(join(cache, '.download-'));
  const partial = join(scratch, 'cloudflared.tmp');
  const downloadSignal = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
  try {
    downloadSignal.throwIfAborted();
    onDownload?.();
    const response = await fetchBinary(release.url, { signal: downloadSignal });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      throw new Error(`下载失败（HTTP ${response.status}）。`);
    }
    let size = 0;
    const digest = createHash('sha256');
    const stream = Readable.fromWeb(response.body as ReadableStream<Uint8Array>, { signal: downloadSignal });
    await pipeline(stream, async function* (chunks) {
      for await (const chunk of chunks as AsyncIterable<Uint8Array>) {
        size += chunk.byteLength;
        if (size > release.size) throw new Error('下载文件大小与官方发布不符。');
        digest.update(chunk);
        yield chunk;
      }
    }, createWriteStream(partial, { flags: 'wx' }), { signal: downloadSignal });
    if (size !== release.size) throw new Error('下载文件大小与官方发布不符。');
    if (digest.digest('hex') !== release.sha256) throw new Error('SHA-256 校验失败，未使用该文件。');
    downloadSignal.throwIfAborted();
    try { await rename(partial, target); }
    catch (error) {
      // A parallel startup may already have installed and started the same verified binary.
      if (!(await isVerified(target, release, downloadSignal))) throw error;
    }
    return target;
  } catch (error) {
    signal.throwIfAborted();
    const detail = downloadSignal.aborted ? '下载超时。' : error instanceof Error ? error.message : String(error);
    throw new Error(`无法自动配置 cloudflared：${detail} 请检查 GitHub 下载是否可用，或手动安装官方版本。`, { cause: error });
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
