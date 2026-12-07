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
    // The publisher's GitHub release lists the same SHA-256 as gyan.dev.
    fallback: {
      url: 'https://github.com/GyanD/codexffmpeg/releases/download/9.1/ffmpeg-9.1-essentials_build.zip',
      hosts: ['github.com', 'release-assets.githubusercontent.com'],
    },
    maxBytes: 200_000_000, files: ['ffmpeg-9.1-essentials_build/bin/ffmpeg.exe'],
  },
  ssh: {
    id: 'openssh', version: '10.4.0.0p1-Preview',
    url: 'https://github.com/PowerShell/Win32-OpenSSH/releases/download/10.4.0.0p1-Preview/OpenSSH-Win64.zip',
    hosts: ['github.com', 'release-assets.githubusercontent.com'], sha256: 'b67ff8becd203502190ec42ac7787c24c2cd3325ed7700485fe7a1c83d2a7957',
    maxBytes: 10_000_000, files: ['OpenSSH-Win64/ssh.exe', 'OpenSSH-Win64/ssh-keygen.exe'],
  },
};

type DownloadSource = { url: string; hosts: string[] };
type Artifact = DownloadSource & { id: string; version: string; sha256: string; maxBytes: number; files: string[]; fallback?: DownloadSource };

class DownloadUnavailable extends Error {}

const networkProblems = new Map(Object.entries({
  ENOTFOUND: 'DNS 解析失败', EAI_AGAIN: 'DNS 暂时不可用',
  ETIMEDOUT: '连接超时', UND_ERR_CONNECT_TIMEOUT: '连接超时',
  UND_ERR_HEADERS_TIMEOUT: '等待响应超时', UND_ERR_BODY_TIMEOUT: '接收数据超时',
  ECONNRESET: '连接被重置', UND_ERR_SOCKET: '连接意外中断',
  ECONNREFUSED: '连接被拒绝', ENETUNREACH: '无法访问网络', EHOSTUNREACH: '无法访问服务器',
  CERT_HAS_EXPIRED: 'HTTPS 证书已过期', ERR_TLS_CERT_ALTNAME_INVALID: 'HTTPS 证书域名不匹配',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'HTTPS 证书链无法验证', UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'HTTPS 证书链无法验证',
  SELF_SIGNED_CERT_IN_CHAIN: 'HTTPS 证书链不受信任', DEPTH_ZERO_SELF_SIGNED_CERT: 'HTTPS 证书不受信任',
}));

function networkProblem(error: unknown, depth = 0): string | undefined {
  if (!error || typeof error !== 'object' || depth > 4) return;
  const { code, cause, errors } = error as { code?: string; cause?: unknown; errors?: unknown[] };
  if (typeof code === 'string' && networkProblems.has(code)) return `${networkProblems.get(code)}（${code}）`;
  return networkProblem(cause, depth + 1) ?? (Array.isArray(errors) ? errors.slice(0, 8)
    .map((entry) => networkProblem(entry, depth + 1)).find(Boolean) : undefined);
}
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

async function downloadFromSource(tool: Artifact, source: DownloadSource, path: string, signal: AbortSignal, get: typeof fetch) {
  let url = new URL(source.url);
  for (let redirects = 0; redirects <= 5; redirects++) {
    if (url.protocol !== 'https:' || url.port || url.username || url.password || !source.hosts.includes(url.hostname)) {
      throw new Error('下载地址不在发行来源白名单内');
    }
    const response = await get(url, { signal, redirect: 'manual' }).catch((error: unknown) => {
      throw new DownloadUnavailable(networkProblem(error) ?? '无法连接或完成 HTTPS 请求');
    });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get('location');
      if (!location) throw new Error('下载重定向缺少地址');
      url = new URL(location, url);
      continue;
    }
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      throw new DownloadUnavailable(`未能取得文件（HTTP ${response.status}）`);
    }
    if (Number(response.headers.get('content-length')) > tool.maxBytes) {
      await response.body.cancel();
      throw new Error('下载大小超出限制');
    }
    const hash = createHash('sha256');
    let bytes = 0;
    const verify = new Transform({ transform(chunk: Buffer, _encoding, done) {
      bytes += chunk.length;
      if (bytes > tool.maxBytes) { done(new Error('下载大小超出限制')); return; }
      hash.update(chunk);
      done(null, chunk);
    } });
    try {
      await pipeline(Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>), verify, createWriteStream(path, { flags: 'wx' }), { signal });
    } catch (error) {
      const problem = networkProblem(error);
      if (problem || error instanceof TypeError) throw new DownloadUnavailable(problem ?? '传输中断');
      throw error;
    }
    if (hash.digest('hex') !== tool.sha256) throw new Error('SHA-256 校验失败');
    return;
  }
  throw new Error('下载重定向次数过多');
}

async function download(tool: Artifact, archive: string, signal: AbortSignal, { fetch: get, log }: Installer) {
  const sources = tool.fallback ? [tool, tool.fallback] : [tool];
  const failures: string[] = [];
  for (const [i, source] of sources.entries()) {
    signal.throwIfAborted();
    const deadline = AbortSignal.timeout(10 * 60_000);
    const host = new URL(source.url).hostname;
    try {
      await downloadFromSource(tool, source, archive, AbortSignal.any([signal, deadline]), get);
      return;
    } catch (error) {
      signal.throwIfAborted();
      const timedOut = deadline.aborted && (error instanceof DownloadUnavailable || (error instanceof Error && error.name === 'AbortError'));
      if (!(error instanceof DownloadUnavailable) && !timedOut) throw error;
      failures.push(`${host}：${timedOut ? '下载超时' : (error as DownloadUnavailable).message}`);
      if (i + 1 < sources.length) {
        await rm(archive, { force: true });
        log(`${failures.at(-1)}，正在尝试发布者的备用下载地址。`);
      }
    }
  }
  throw new Error(`${failures.join('；')}。请检查网络、代理或换一个网络后重试。`);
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
    await download(tool, archive, signal, ops);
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
