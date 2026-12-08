import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runPublicShare } from './public-share.ts';
import { resolveHost, runManagedHost, runRemoteShare } from './remote-share.ts';
import { parseShareOptions } from './share-options.ts';

function openBrowser(origin: string) {
  const [command, args] = process.platform === 'win32' ? ['rundll32.exe', ['url.dll,FileProtocolHandler', origin]]
    : process.platform === 'darwin' ? ['open', [origin]] : ['xdg-open', [origin]];
  const browser = spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true });
  browser.on('error', () => console.log('未能打开浏览器，请手动访问上方地址。'));
  browser.unref();
}

const startupBanner = `        +----------+
        |   LIVE   |
   +----+          |
   |    +----------+
   |         |
   +---------+

   MultiLive | 多人共享台`;

async function main() {
  const options = parseShareOptions(process.argv.slice(2));
  const webDist = new URL('../../web/dist/', import.meta.url);
  if (!statSync(new URL('index.html', webDist), { throwIfNoEntry: false })?.isFile()) throw new Error('缺少前端构建，请运行 npm run share。');
  console.log(`${startupBanner}\n`);
  const stop = new AbortController();
  const onStop = () => stop.abort();
  process.on('SIGINT', onStop);
  process.on('SIGTERM', onStop);
  try {
    if (options.mode === 'local') {
      await runRemoteShare({ publicOrigin: options.publicOrigin, staticRoot: fileURLToPath(webDist), signal: stop.signal, ready(origin, localEntry) {
        console.log(`\nMultiLive 房间入口：${origin}`);
        console.log('在自动打开的房间页面创建或加入房间，选择本机主屏后访客即可申请控制。');
        openBrowser(localEntry);
      } });
      return;
    }
    const { provider, noOpen } = options;
    const viewOnly = options.mode === 'view';
    const executable = viewOnly ? undefined : resolveHost();
    const providerName = provider === 'tunl' ? 'tunl.online' : 'Pinggy';
    console.log(`正在通过 ${providerName} 启动临时 HTTPS 隧道。${viewOnly
      ? '页面和信令将开放到公网，屏幕需在浏览器中授权分享。'
      : '公网检查通过后会打开 MultiLive，选择本机主屏时才开始共享。'}`);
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
      ready(origin, active, localEntry) {
        console.log(`\nMultiLive 临时公网入口：${origin}`);
        console.log(active === 'pinggy'
          ? '当前使用 Pinggy。免费隧道单次约 60 分钟，访客首次访问需确认提示页。'
          : '当前使用 tunl.online 临时隧道。断开或重启后，旧邀请不会迁移。');
        console.log(localEntry
          ? '在本机页面创建或加入房间，选择共享本机主屏。请从房间复制访客邀请，每次控制申请在房间中批准。'
          : '打开此地址创建房间，从「邀请成员」复制完整链接。保持此窗口运行，Ctrl+C 结束分享。');
        if (!noOpen) openBrowser(localEntry ?? origin);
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
