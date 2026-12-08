import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { cp, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { artifacts, installTool, isFile } from './share-tools.ts';
import { validateToolZip } from './share-zip.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const cache = join(root, '.multilive-cache');
const outputRoot = join(root, 'dist', 'windows');
const node = {
  id: 'node', version: '24.23.0', url: 'https://nodejs.org/dist/v24.23.0/node-v24.23.0-win-x64.zip',
  hosts: ['nodejs.org'], sha256: '7f8cb5585b380e593928948c25f94dedea987f5f5a8d51fbbf3b2a1511cc8772',
  maxBytes: 80_000_000, files: ['node-v24.23.0-win-x64/node.exe', 'node-v24.23.0-win-x64/LICENSE'],
};
const ffmpeg = { ...artifacts.ffmpeg, files: [...artifacts.ffmpeg.files,
  'ffmpeg-9.1-essentials_build/LICENSE', 'ffmpeg-9.1-essentials_build/README.txt'] };
const env = { ...process.env, NODE_OPTIONS: undefined, NODE_PATH: undefined };
const goEnv = { ...env, GOOS: 'windows', GOARCH: 'amd64', CGO_ENABLED: '0', GOENV: 'off', GOWORK: 'off', GOFLAGS: '', GOTOOLCHAIN: 'local' };

function run(executable: string, args: string[], cwd = root, vars = env, signal?: AbortSignal) {
  return new Promise<void>((done, fail) => {
    const child = spawn(executable, args, { cwd, stdio: 'inherit', env: vars, signal, windowsHide: true });
    child.once('error', fail);
    child.once('close', (code) => code === 0 ? done() : fail(new Error(`${executable} 退出码：${code ?? '未知'}`)));
  });
}

async function stageJs(from: string, to: string) {
  await mkdir(to, { recursive: true });
  for (const filename of await readdir(from, { withFileTypes: true })) {
    if (!filename.isFile()) continue;
    if (filename.name.endsWith('.known_hosts')) {
      await copyFile(join(from, filename.name), join(to, filename.name));
    } else if (filename.name.endsWith('.ts') && !/\.(?:test|d)\.ts$/.test(filename.name)) {
      const source = await readFile(join(from, filename.name), 'utf8');
      const { outputText } = ts.transpileModule(source, {
        fileName: filename.name,
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, rewriteRelativeImportExtensions: true },
      });
      await writeFile(join(to, filename.name.replace(/\.ts$/, '.js')), outputText);
    }
  }
}

async function loadPackage(path: string) {
  return JSON.parse(await readFile(path, 'utf8'));
}

async function stageApplication(stage: string, npm: (args: string[], cwd?: string) => Promise<void>) {
  await npm(['run', 'build']);
  const app = join(stage, 'app');
  // Install against the original lockfile in staging, not against the developer's node_modules.
  for (const path of ['package.json', 'package-lock.json', 'apps/server/package.json', 'apps/web/package.json', 'packages/protocol/package.json']) {
    await mkdir(dirname(join(app, path)), { recursive: true });
    await copyFile(join(root, path), join(app, path));
  }
  await npm(['ci', '--workspace=@multi-live/server', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], app);
  const server = join(app, 'apps', 'server');
  const protocol = join(app, 'node_modules', '@multi-live', 'protocol');
  for (const name of ['server', 'protocol', 'web']) {
    const link = join(app, 'node_modules', '@multi-live', name);
    const entry = await lstat(link).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err;
    });
    if (entry && !entry.isSymbolicLink()) throw new Error('工作区依赖不是预期的链接，停止打包。');
    // Remove the link, not its target (Windows junctions are links too).
    if (entry) await rm(link);
  }
  await stageJs(join(root, 'apps', 'server', 'src'), join(server, 'src'));
  const serverJson = await loadPackage(join(server, 'package.json'));
  await writeFile(join(server, 'package.json'), JSON.stringify({ type: 'module', imports: Object.fromEntries(
    Object.entries(serverJson.imports as Record<string, string>).map(([key, value]) => [key, value.replace(/\.ts$/, '.js')]),
  ) }));
  await stageJs(join(root, 'packages', 'protocol', 'src'), join(protocol, 'src'));
  await writeFile(join(protocol, 'package.json'), JSON.stringify({ type: 'module', exports: './src/index.js' }));
  await cp(join(root, 'apps', 'web', 'dist'), join(app, 'apps', 'web', 'dist'), { recursive: true });
  // No runtime npm or workspace metadata is needed. Keep dependency license files as shipped by npm.
  for (const path of ['package-lock.json', 'node_modules/.package-lock.json', 'apps/web/package.json', 'packages/protocol/package.json']) {
    await rm(join(app, path), { force: true });
  }
  await writeFile(join(app, 'package.json'), '{"type":"module","private":true}\n');
  // Verify that module resolution does not fall through to this checkout's node_modules.
  await run(process.execPath, ['--input-type=module', '-e', `
    import {fileURLToPath} from 'node:url';
    import {isAbsolute,relative} from 'node:path';
    for(const name of ['fastify','ws','zod','@multi-live/protocol']) {
      const path=relative(process.cwd(),fileURLToPath(import.meta.resolve(name)));
      if(path.startsWith('..')||isAbsolute(path)) throw Error('Dependency not included: '+name);
    }
    await import('./apps/server/src/server.js');
  `], app);
}

async function digest(filename: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}

async function findCompiler() {
  const candidates = [process.env.INNO_SETUP_ISCC, join(cache, 'inno-7.1.1', 'ISCC.exe'),
    ...[process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs')]
      .filter((path): path is string => Boolean(path)).map((path) => join(path, 'Inno Setup 7', 'ISCC.exe'))];
  for (const candidate of candidates) {
    if (candidate && isAbsolute(candidate) && await isFile(candidate) &&
        await isFile(join(dirname(candidate), 'Languages', 'ChineseSimplified.isl'))) return candidate;
  }
  throw new Error('需要 Inno Setup 7.0.2 或更新版本（含简体中文翻译）。请安装，或用 INNO_SETUP_ISCC 指定 ISCC.exe 的绝对路径。');
}

async function main() {
  const [mode, ...extra] = process.argv.slice(2);
  if (extra.length || (mode !== undefined && mode !== '--stage-only' && mode !== '--test-package')) {
    throw new Error('用法：npm run build:installer -- [--stage-only | --test-package]');
  }
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('请在 Windows x64 上构建安装包。');
  const compiler = mode === '--stage-only' ? undefined : await findCompiler();
  const source = process.env.MULTILIVE_FFMPEG_SOURCE;
  if (compiler && mode !== '--test-package' && (!source || !isAbsolute(source) || !await isFile(source))) {
    throw new Error('公开发布前请核对并用 MULTILIVE_FFMPEG_SOURCE 指定本版 FFmpeg 完整对应源代码归档；仅内部验收可加 --test-package。');
  }
  const npmCli = process.env.npm_execpath;
  if (!npmCli || !isAbsolute(npmCli)) throw new Error('请用 npm run build:installer 启动。');
  const { version } = await loadPackage(join(root, 'package.json'));
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)) throw new Error('版本号无效。');
  const stop = new AbortController();
  const interrupt = () => stop.abort();
  process.on('SIGINT', interrupt);
  const { signal } = stop;
  const npm = (args: string[], cwd = root) => run(process.execPath, [npmCli, ...args], cwd, env, signal);
  const sys = process.env.SystemRoot;
  if (!sys || !isAbsolute(sys)) throw new Error('找不到 Windows 系统目录。');
  async function tool(artifact: typeof node | typeof ffmpeg | typeof artifacts.ssh) {
    return installTool(artifact, cache, signal, {
      fetch, log: console.log,
      async extract(archive, target, signal) {
        await validateToolZip(archive, signal);
        await mkdir(target);
        await run(join(sys!, 'System32', 'tar.exe'), ['-xf', archive, '-C', target, '--no-same-owner', '--no-same-permissions'], root, env, signal);
      },
    });
  }
  await mkdir(outputRoot, { recursive: true });
  const work = await mkdtemp(join(outputRoot, '.build-'));
  const payload = join(work, 'payload');
  try {
    // Observe every download even if another one fails before it completes.
    const builds = await Promise.allSettled([stageApplication(payload, npm), tool(node), tool(ffmpeg), tool(artifacts.ssh)]);
    for (const result of builds) if (result.status === 'rejected') throw result.reason;
    const [, nodeDir, ffmpegDir, sshDir] = builds.map((result) => result.status === 'fulfilled' ? result.value : undefined);
    const bin = join(payload, 'bin');
    const runtime = join(payload, 'runtime');
    const license = join(payload, 'licenses');
    for (const dir of [bin, runtime, license]) await mkdir(dir, { recursive: true });
    const go = process.env.MULTILIVE_BUILD_GO ?? 'go.exe';
    const host = join(bin, 'multilive-host.exe');
    const launcher = join(payload, 'MultiLive.exe');
    const icon = join(work, 'MultiLive.ico');
    const hostRoot = join(root, 'apps', 'host');
    await run(go, ['-C', hostRoot, 'build', '-mod=readonly', '-trimpath', '-o', host, '.'], root, goEnv, signal);
    await run(go, ['-C', hostRoot, 'build', '-mod=readonly', '-trimpath', '-o', launcher, './cmd/multilive'], root, goEnv, signal);
    await run(go, ['-C', hostRoot, 'run', '-mod=readonly', './cmd/windowsicon', join(root, 'multilive-icon.png'), icon, launcher, host], root, goEnv, signal);
    await copyFile(join(nodeDir!, node.files[0]), join(runtime, 'node.exe'));
    await copyFile(join(nodeDir!, node.files[1]), join(license, 'Node-LICENSE.txt'));
    await copyFile(join(ffmpegDir!, ffmpeg.files[0]), join(bin, 'ffmpeg.exe'));
    await copyFile(join(ffmpegDir!, ffmpeg.files[1]), join(license, 'FFmpeg-LICENSE.txt'));
    await copyFile(join(ffmpegDir!, ffmpeg.files[2]), join(license, 'FFmpeg-build.txt'));
    const ssh = dirname(join(sshDir!, artifacts.ssh.files[0]));
    const sshLicense = (await readdir(ssh)).filter((name) => /^(?:license|notice|third[ -]?party)/i.test(name));
    if (!sshLicense.length) throw new Error('OpenSSH 发行包缺少许可证或第三方声明。');
    await mkdir(join(bin, 'openssh'));
    for (const name of await readdir(ssh, { withFileTypes: true })) {
      if (name.isFile() && /^(?:ssh(?:-keygen)?\.exe|.+\.dll)$/i.test(name.name)) {
        await copyFile(join(ssh, name.name), join(bin, 'openssh', name.name));
      }
    }
    for (const file of sshLicense) await copyFile(join(ssh, file), join(license, `OpenSSH-${file}`));
    if (source && isAbsolute(source) && await isFile(source)) {
      // The release operator is responsible for matching complete corresponding source to this binary.
      const extension = /\.(?:tar\.(?:gz|xz|bz2|zst)|zip|7z)$/i.exec(source)?.[0];
      if (!extension) throw new Error('FFmpeg 对应源代码应为 ZIP、7z 或压缩 TAR 归档。');
      await copyFile(source, join(license, `FFmpeg-corresponding-source${extension}`));
    }
    await writeFile(join(license, 'Sources.txt'), [node.url, ffmpeg.url, artifacts.ssh.url,
      'https://github.com/FFmpeg/FFmpeg/commit/74e4393595',
      source ? '完整对应源代码由发布方提供，请与 FFmpeg 构建信息核对。' : '内部测试构建：未附完整对应源代码，请勿公开再分发。', ''].join('\n'));
    if (compiler) {
      await run(compiler, ['/Qp', `/DPayloadDir=${payload}`, `/DAppVersion=${version}`, `/DAppIcon=${icon}`, `/O${work}`, join(root, 'deploy', 'windows', 'MultiLive.iss')], root, env, signal);
      const setup = join(work, 'MultiLive-Setup.exe');
      await writeFile(`${setup}.sha256`, `${await digest(setup)}  MultiLive-Setup.exe\n`);
    }
    const destination = join(outputRoot, `MultiLive-${version}-${mode === '--test-package' ? 'test-' : ''}${new Date().toISOString().replace(/[:.]/g, '-')}`);
    await rename(work, destination);
    console.log(compiler ? `安装包：${join(destination, 'MultiLive-Setup.exe')}` : `独立运行目录：${join(destination, 'payload')}`);
  } finally {
    process.off('SIGINT', interrupt);
    await rm(work, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  }
}

try { await main(); }
catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
