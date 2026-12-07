import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { parseShareOptions } from '../apps/server/src/share-options.ts';
import { resolveOpenSsh, type OpenSshTools } from '../apps/server/src/pinggy-identity.ts';
import { validateToolZip } from './share-zip.ts';
import { artifacts, findCachedDir, installTool, isFile, publishDir } from './share-tools.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const cache = join(root, '.multilive-cache');
const hostRoot = join(root, 'apps', 'host');
const hostName = 'multilive-host.exe';
const execute = promisify(execFile);

type Preparation = {
  npm: () => Promise<void>;
  host: () => Promise<{ host: string; ffmpeg: string }>;
  ssh: () => Promise<string>;
  build: () => Promise<void>;
  start: (env: NodeJS.ProcessEnv) => Promise<void>;
};

export async function prepareShare(args: string[], platform: string, arch: string, signal: AbortSignal, ops: Preparation) {
  const options = parseShareOptions(args);
  if (options.mode !== 'view' && (platform !== 'win32' || arch !== 'x64')) {
    throw new Error('原生远控仅支持 Windows x64。仅观看请用 npm run share -- --view-only。');
  }
  signal.throwIfAborted();
  await ops.npm();
  signal.throwIfAborted();
  const ssh = options.mode === 'local' ? undefined : await ops.ssh();
  signal.throwIfAborted();
  const native = options.mode === 'view' ? undefined : await ops.host();
  signal.throwIfAborted();
  await ops.build();
  signal.throwIfAborted();
  await ops.start({ ...(ssh && { MULTILIVE_OPENSSH_DIR: ssh }),
    ...(native && { MULTILIVE_HOST: native.host, MULTILIVE_FFMPEG: native.ffmpeg }) });
}

type Locked = { version?: string; integrity?: string; resolved?: string; link?: boolean; optional?: boolean; os?: string[]; cpu?: string[] };

export async function npmDependenciesReady(dir: string, platform: string, arch: string) {
  async function lock(at: string): Promise<Record<string, Locked>> {
    return JSON.parse(await readFile(join(dir, at), 'utf8')).packages;
  }
  const matches = (list: string[] | undefined, value: string) => !list || (!list.includes(`!${value}`) &&
    (list.includes(value) || list.every((item) => item.startsWith('!'))));
  try {
    const [expected, installed] = await Promise.all([lock('package-lock.json'), lock('node_modules/.package-lock.json')]);
    const entries = Object.entries(expected).filter(([path, info]) => path.startsWith('node_modules/') &&
      matches(info.os, platform) && matches(info.cpu, arch));
    if (!entries.length) return false;
    for (const bin of ['tsc', 'vite']) {
      const shim = join(dir, 'node_modules', '.bin', platform === 'win32' ? `${bin}.cmd` : bin);
      const file = await stat(shim);
      if (!file.isFile() || !file.size) return false;
      if (platform !== 'win32') await access(shim, constants.X_OK);
    }
    return (await Promise.all(entries.map(async ([path, info]) => {
      const actual = installed[path];
      if (!actual || actual.version !== info.version || actual.integrity !== info.integrity || actual.resolved !== info.resolved ||
          Boolean(actual.link) !== Boolean(info.link)) return false;
      return access(join(dir, path, 'package.json')).then(() => true, () => false);
    }))).every(Boolean);
  } catch { return false; }
}

export async function hostSourceKey(dir: string) {
  const hash = createHash('sha256').update('multilive-host-windows-amd64-v1\0');
  async function visit(path: string): Promise<void> {
    for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : Number(a.name > b.name))) {
      if (entry.name === 'bin' && path === dir || entry.name.startsWith('.')) continue;
      const file = join(path, entry.name);
      if (entry.isDirectory()) await visit(file);
      else if (entry.isFile()) {
        const content = await readFile(file);
        hash.update(`${relative(dir, file).split(sep).join('/')}\0${content.length}\0`).update(content);
      }
    }
  }
  await visit(dir);
  return hash.digest('hex');
}

async function command(exe: string, args: string[], label: string, signal: AbortSignal, env = process.env) {
  signal.throwIfAborted();
  await new Promise<void>((done, reject) => {
    const child = spawn(exe, args, { cwd: root, env, stdio: 'inherit', windowsHide: true, signal });
    let failure: Error | undefined;
    child.on('error', () => { failure = new Error(`${label} 无法执行或已取消。`); });
    child.once('close', (code) => {
      if (signal.aborted) reject(signal.reason);
      else if (failure) reject(failure);
      else if (code === 0) done();
      else reject(new Error(`${label}失败（退出码 ${code ?? '未知'}）。`));
    });
  });
}

function npm(args: string[], label: string, signal: AbortSignal) {
  const cli = process.env.npm_execpath;
  if (!cli || !isAbsolute(cli)) throw new Error('请用 npm run share 启动。');
  return command(process.execPath, [cli, ...args], label, signal);
}

async function prepareNpm(signal: AbortSignal) {
  const ready = () => npmDependenciesReady(root, process.platform, process.arch);
  await mkdir(cache, { recursive: true });
  const lock = join(cache, 'npm-install.lock');
  const waiting = AbortSignal.any([signal, AbortSignal.timeout(5 * 60_000)]);
  for (;;) {
    signal.throwIfAborted();
    try { await mkdir(lock); break; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    try { await delay(250, undefined, { signal: waiting }); }
    catch { signal.throwIfAborted(); throw new Error('等待 npm 安装超时。确认没有其他启动后，可删除 .multilive-cache/npm-install.lock 再重试。'); }
  }
  try {
    if (await ready()) return;
    console.log('正在按 package-lock.json 安装 npm 依赖…');
    await npm(['ci', '--include=dev', '--include=optional', '--ignore-scripts', '--no-audit', '--no-fund'], 'npm 依赖安装', signal);
    if (!await ready()) throw new Error('npm 安装后依赖仍不完整，请检查平台与 npm 配置。');
  } finally { await rm(lock, { recursive: true, force: true }); }
}

function toolPath(artifact: typeof artifacts[keyof typeof artifacts], signal: AbortSignal, verify?: (dir: string) => Promise<boolean>) {
  return installTool(artifact, cache, signal, {
    fetch, log: console.log, verify,
    async extract(archive, destination, signal) {
      const system = process.env.SystemRoot;
      if (!system || !isAbsolute(system)) throw new Error('找不到 Windows 系统工具目录');
      const tar = join(system, 'System32', 'tar.exe');
      if (!await isFile(tar)) throw new Error('缺少 Windows 自带的 tar.exe，请使用受支持的 Windows 版本。');
      await validateToolZip(archive, signal);
      await mkdir(destination);
      await command(tar, ['-xf', archive, '-C', destination, '--no-same-owner', '--no-same-permissions'],
        '工具解压', signal);
    },
  }).then((dir) => join(dir, artifact.files[0]));
}

function pathDirs() {
  return (process.env.PATH ?? '').split(delimiter).map((dir) => dir.replace(/^"(.*)"$/, '$1')).filter((dir) => isAbsolute(dir) && resolve(dir) !== root);
}

async function localVersions(tool: string) {
  const base = process.env.LOCALAPPDATA;
  if (!base || !isAbsolute(base)) return [];
  const dir = join(base, 'Programs', tool);
  const subdirs = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return subdirs.filter((entry) => entry.isDirectory()).map((entry) => join(dir, entry.name)).sort().reverse();
}

async function findFfmpeg(signal: AbortSignal) {
  const override = process.env.MULTILIVE_FFMPEG;
  if (override && (!isAbsolute(override) || !/\.exe$/i.test(override) || !await isFile(override))) {
    throw new Error('MULTILIVE_FFMPEG 必须是有效 ffmpeg.exe 的绝对路径；清除无效设置可自动准备。');
  }
  const installed = (await localVersions('FFmpeg')).flatMap((dir) => [join(dir, 'bin', 'ffmpeg.exe'),
    join(dir, `ffmpeg-${dir.split(sep).at(-1)}-essentials_build`, 'bin', 'ffmpeg.exe')]);
  const candidates = override ? [override] : [join(hostRoot, 'bin', 'ffmpeg.exe'), ...installed, ...pathDirs().map((dir) => join(dir, 'ffmpeg.exe'))];
  for (const candidate of new Set(candidates)) {
    signal.throwIfAborted();
    if (!await isFile(candidate)) continue;
    try {
      const opts = { signal, timeout: 8_000, windowsHide: true };
      const [capture, codecs] = await Promise.all([execute(candidate, ['-hide_banner', '-devices'], opts), execute(candidate, ['-hide_banner', '-encoders'], opts)]);
      if (/\bgdigrab\b/.test(capture.stdout) && /\blibvpx\b/.test(codecs.stdout)) return candidate;
    } catch { signal.throwIfAborted(); }
  }
  if (override) throw new Error('MULTILIVE_FFMPEG 指定的程序无法提供 gdigrab 和 libvpx。');
  return toolPath(artifacts.ffmpeg, signal);
}

const goEnvironment = () => ({ ...process.env, GOOS: 'windows', GOARCH: 'amd64', CGO_ENABLED: '0',
  GOENV: 'off', GOFLAGS: '', GOWORK: 'off', GOROOT: '', GOTOOLCHAIN: 'local', GOSUMDB: 'sum.golang.org', GONOSUMDB: '', GOPRIVATE: '' });

async function findGo(signal: AbortSignal) {
  const installed = (await localVersions('Go')).map((dir) => join(dir, 'go', 'bin', 'go.exe'));
  const candidates = [...pathDirs().map((dir) => join(dir, 'go.exe')), ...installed];
  for (const candidate of new Set(candidates)) {
    signal.throwIfAborted();
    if (!await isFile(candidate)) continue;
    try {
      const { stdout } = await execute(candidate, ['version'], { signal, timeout: 8_000, windowsHide: true, env: goEnvironment() });
      const version = /^go version go(\d+)\.(\d+)(?:\.\d+)? windows\/amd64\s*$/.exec(stdout);
      if (version && (Number(version[1]) > 1 || Number(version[1]) === 1 && Number(version[2]) >= 24)) return candidate;
    } catch { signal.throwIfAborted(); }
  }
  return toolPath(artifacts.go, signal);
}

export async function buildHost(source: string, store: string, signal: AbortSignal, build: (output: string) => Promise<void>) {
  signal.throwIfAborted();
  const key = await hostSourceKey(source);
  const destination = join(store, `host-${key}`);
  const valid = (dir: string) => isFile(join(dir, hostName));
  const cached = await findCachedDir(destination, valid);
  if (cached) return join(cached, hostName);
  await mkdir(store, { recursive: true });
  const staging = await mkdtemp(join(store, '.host-'));
  try {
    const output = join(staging, hostName);
    await build(output);
    signal.throwIfAborted();
    if (!await isFile(output) || await hostSourceKey(source) !== key) throw new Error('Host 构建产物无效或源码已变化，请重试。');
    const installed = await publishDir(staging, destination, valid, signal);
    return join(installed, hostName);
  } finally { await rm(staging, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
}

async function prepareHost(signal: AbortSignal) {
  const ffmpeg = await findFfmpeg(signal);
  const host = await buildHost(hostRoot, cache, signal, async (output) => {
    const go = await findGo(signal);
    console.log('正在构建 Windows Host…');
    await command(go, ['-C', hostRoot, 'build', '-mod=readonly', '-trimpath', '-o', output, '.'], 'Windows Host 构建', signal, goEnvironment());
  });
  return { host, ffmpeg };
}

async function prepareSsh(signal: AbortSignal) {
  const pin = join(root, 'apps', 'server', 'src', 'pinggy.known_hosts');
  const usable = async ({ ssh, keygen }: OpenSshTools) => {
    signal.throwIfAborted();
    const options = { signal, timeout: 5_000, windowsHide: true };
    const [version, fingerprint] = await Promise.allSettled([
      execute(ssh, ['-V'], options), execute(keygen, ['-l', '-f', pin], options),
    ]);
    signal.throwIfAborted();
    return version.status === 'fulfilled' && /\bOpenSSH(?:\b|_)/.test(version.value.stdout + version.value.stderr) &&
      fingerprint.status === 'fulfilled';
  };
  try { return dirname((await resolveOpenSsh(usable)).ssh); }
  catch (error) {
    signal.throwIfAborted();
    if (process.platform !== 'win32' || process.arch !== 'x64') throw error;
  }
  const [ssh, keygen] = artifacts.ssh.files;
  return dirname(await toolPath(artifacts.ssh, signal, (dir) => usable({ ssh: join(dir, ssh), keygen: join(dir, keygen) })));
}

export async function main() {
  const stop = new AbortController();
  const cancel = () => stop.abort();
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try {
    const signal = stop.signal;
    await prepareShare(process.argv.slice(2), process.platform, process.arch, signal, {
      npm: () => prepareNpm(signal), host: () => prepareHost(signal), ssh: () => prepareSsh(signal),
      build: () => npm(['run', 'build'], '前端构建', signal),
      start: async (env) => { Object.assign(process.env, env); await import('../apps/server/src/share-cli.ts'); },
    });
  } catch (error) {
    if (stop.signal.aborted) return;
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
}

const entry = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === entry) await main();

