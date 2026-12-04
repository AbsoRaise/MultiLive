import { spawn } from 'node:child_process';
import { statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolveCloudflared } from './cloudflared.ts';
import { runPublicShare } from './public-share.ts';
import { openQuickTunnel, verifyQuickTunnel } from './quick-tunnel.ts';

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
    const executable = await resolveCloudflared({
      signal: stop.signal,
      onDownload: () => console.log('未找到 cloudflared，正在下载并校验 Cloudflare 官方版本（约 56 MB）…'),
    });
    if (stop.signal.aborted) return;
    console.log('正在启动临时 HTTPS 隧道。页面和信令将开放到公网，屏幕仍需你在浏览器中授权分享。');
    await runPublicShare({
      signal: stop.signal,
      proxy: { open: (port, signal) => openQuickTunnel(port, signal, executable), verify: verifyQuickTunnel },
      staticRoot: fileURLToPath(webDist),
      stunUrls: process.env.STUN_URLS?.trim() || undefined,
      onRetry(seconds) {
        console.log(`Cloudflare 拒绝分配临时地址（HTTP 429）。等待 ${seconds} 秒后自动重试一次，可按 Ctrl+C 取消。`);
      },
      ready(origin) {
        console.log(`\nMultiLive 临时公网入口：${origin}`);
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
