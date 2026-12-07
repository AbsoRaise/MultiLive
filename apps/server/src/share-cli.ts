import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runPublicShare, type ShareProvider } from './public-share.ts';
import { readRemoteOptions, resolveHost, runManagedHost, runRemoteShare } from './remote-share.ts';

function openBrowser(origin: string) {
  const [command, args] = process.platform === 'win32' ? ['rundll32.exe', ['url.dll,FileProtocolHandler', origin]]
    : process.platform === 'darwin' ? ['open', [origin]] : ['xdg-open', [origin]];
  const browser = spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true });
  browser.on('error', () => console.log('未能打开浏览器，请手动访问上方地址。'));
  browser.unref();
}

async function main() {
  const args = process.argv.slice(2);
  const remote = args.includes('--remote-control') ? readRemoteOptions(args) : undefined;
  const viewOnly = args.includes('--view-only');
  let selectedProvider: ShareProvider | undefined;
  for (let i = 0; !remote && i < args.length; i++) {
    if (args[i] === '--no-open' || args[i] === '--view-only') continue;
    const value = args[i + 1];
    if (args[i] === '--provider' && !selectedProvider && (value === 'tunl' || value === 'pinggy')) {
      selectedProvider = value;
      i++;
      continue;
    }
    throw new Error('用法：npm run share [-- [--provider tunl|pinggy] [--view-only [--no-open]]]');
  }
  const provider = selectedProvider ?? 'tunl';
  const webDist = new URL('../../web/dist/', import.meta.url);
  if (!statSync(new URL('index.html', webDist), { throwIfNoEntry: false })?.isFile()) throw new Error('缺少前端构建，请运行 npm run share。');
  const stop = new AbortController();
  const onStop = () => stop.abort();
  process.on('SIGINT', onStop);
  process.on('SIGTERM', onStop);
  try {
    if (remote) {
      await runRemoteShare({ ...remote, staticRoot: fileURLToPath(webDist), signal: stop.signal });
      return;
    }
    const executable = viewOnly ? undefined : resolveHost();
    const providerName = provider === 'tunl' ? 'tunl.online' : 'Pinggy';
    console.log(`正在通过 ${providerName} 启动临时 HTTPS 隧道。${viewOnly
      ? '页面和信令将开放到公网，屏幕需在浏览器中授权分享。'
      : '公网检查通过后会启动 Windows Host，请在本机确认共享主屏。'}`);
    if (provider === 'tunl') console.warn('tunl.online 为试用入口，服务商可能记录 HTTP 请求和响应，请勿用于敏感房间。');
    if (executable) console.warn('临时隧道服务商可接触网页和信令；只用于非敏感远程协助，每次控制仍须在本机批准。');
    await runPublicShare({
      signal: stop.signal,
      provider,
      runHost: executable ? (room) => runManagedHost(executable, room) : undefined,
      diagnostic(message) { console.log(message); },
      fallback(_from, _to, error) {
        console.warn(`tunl.online 启动尝试均未通过：${error.message} 正在尝试 Pinggy 免费隧道。`);
      },
      staticRoot: fileURLToPath(webDist),
      stunUrls: process.env.STUN_URLS?.trim() || undefined,
      turnUrls: process.env.TURN_URLS,
      turnSecret: process.env.TURN_SECRET,
      warning(minutes) {
        console.warn(`Pinggy 临时公网入口约 ${minutes} 分钟后到期，届时本次房间会关闭。`);
      },
      ready(origin, active, invite) {
        console.log(invite ? `\n远控房间邀请：${invite}` : `\nMultiLive 临时公网入口：${origin}`);
        console.log(active === 'pinggy'
          ? '当前使用 Pinggy。免费隧道单次约 60 分钟，访客首次访问需确认提示页。'
          : '当前使用 tunl.online 临时隧道。断开或重启后，旧邀请不会迁移。');
        if (invite) {
          console.log('把完整邀请发给信任的观众。每次控制需在本机批准；保持管理页打开，Ctrl+C 停止共享。');
        } else {
          console.log('打开此地址创建房间，从「邀请成员」复制完整链接。保持此窗口运行，Ctrl+C 结束分享。');
          if (!args.includes('--no-open')) openBrowser(origin);
        }
      },
    });
  } catch (error) {
    if (!stop.signal.aborted) throw error;
  } finally {
    process.off('SIGINT', onStop);
    process.off('SIGTERM', onStop);
  }
}

try { await main(); }
catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
