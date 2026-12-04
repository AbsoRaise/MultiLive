import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runPublicShare } from './public-share.ts';

function openBrowser(origin: string) {
  const [command, args] = process.platform === 'win32' ? ['rundll32.exe', ['url.dll,FileProtocolHandler', origin]]
    : process.platform === 'darwin' ? ['open', [origin]] : ['xdg-open', [origin]];
  const browser = spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true });
  browser.on('error', () => console.log('未能打开浏览器，请手动访问上方地址。'));
  browser.unref();
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some((argument) => argument !== '--no-open')) throw new Error('用法：npm run share [-- --no-open]');
  const webDist = new URL('../../web/dist/', import.meta.url);
  if (!statSync(new URL('index.html', webDist), { throwIfNoEntry: false })?.isFile()) throw new Error('缺少前端构建，请运行 npm run share。');
  const stop = new AbortController();
  const onStop = () => stop.abort();
  process.on('SIGINT', onStop);
  process.on('SIGTERM', onStop);
  try {
    console.log('正在通过 Pinggy 启动临时 HTTPS 隧道。页面和信令将开放到公网，屏幕仍需你在浏览器中授权分享。');
    await runPublicShare({
      signal: stop.signal,
      staticRoot: fileURLToPath(webDist),
      stunUrls: process.env.STUN_URLS?.trim() || undefined,
      turnUrls: process.env.TURN_URLS,
      turnSecret: process.env.TURN_SECRET,
      warning(minutes) {
        console.warn(`Pinggy 临时公网入口约 ${minutes} 分钟后到期，届时本次房间会关闭。`);
      },
      ready(origin) {
        console.log(`\nMultiLive 临时公网入口：${origin}`);
        console.log('免费隧道单次约 60 分钟，访客首次访问需确认 Pinggy 提示页。');
        console.log('打开此地址创建房间，从「邀请成员」复制完整链接。保持此窗口运行，Ctrl+C 结束分享。');
        if (!args.includes('--no-open')) openBrowser(origin);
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
