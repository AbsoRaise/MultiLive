import { expect, test } from '@playwright/test';
import { fileURLToPath } from 'node:url';

test.skip(process.env.PLAYWRIGHT_RELAY === '1', 'The prototype uses the Vite HTML entry.');

test('pins two independent views and protects them when an upgrade is deferred', async ({ page }) => {
  await page.goto('/prototype.html');
  const stage = page.getByRole('region', { name: '观看区' });
  await expect(stage.getByRole('button', { name: '高清观看 山间日落' })).toBeVisible();
  await stage.getByRole('button', { name: '高清观看 山间日落' }).click();
  await page.getByRole('button', { name: '查看 analysis.ts — Visual Studio Code' }).click();
  await stage.getByRole('button', { name: '高清观看 analysis.ts — Visual Studio Code' }).click();
  await expect(stage.getByRole('button', { name: '取消高清 山间日落', exact: true })).toBeVisible();
  await expect(stage.getByRole('button', { name: '取消高清 analysis.ts — Visual Studio Code', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '连接状态' }).click();
  await page.getByRole('button', { name: '模拟网络受限' }).click();
  await page.getByRole('button', { name: '查看 Design Board' }).click();
  await stage.getByRole('button', { name: '高清观看 Design Board' }).click();
  await expect(stage.getByRole('button', { name: '取消高清申请 Design Board' })).toBeVisible();
  await expect(page.getByText('当前带宽或设备负载不足，暂无法切换高清。')).toBeVisible();
  await expect(stage.getByRole('button', { name: '取消高清', exact: false })).toHaveCount(2);
});

test('accepts a fifth share after confirmation and promotes it when a standard slot opens', async ({ page }) => {
  await page.goto('/prototype.html');
  await page.getByRole('button', { name: '共享屏幕' }).click();
  await expect(page.getByRole('dialog', { name: '当前已有 4 人共享' })).toBeVisible();
  await page.getByRole('button', { name: '继续共享' }).click();
  await page.getByRole('button', { name: '开始演示共享' }).click();
  await expect(page.getByText('1 路超额')).toBeVisible();
  await page.getByRole('tab', { name: '成员' }).click();
  await page.getByRole('button', { name: '成员操作 林屿' }).click();
  await page.getByRole('button', { name: '移除成员', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: '确认移除' }).click();
  await expect(page.getByText('1 路超额')).toHaveCount(0);
  await expect(page.getByText('4/4 路标准共享')).toBeVisible();
});

test('an invited guest can join and chat in a second tab until the host closes the room', async ({ page, context }) => {
  await page.goto('/prototype.html');
  await page.getByRole('button', { name: '邀请成员' }).click();
  const link = await page.getByLabel('邀请链接').inputValue();
  await page.getByRole('button', { name: '关闭弹窗' }).click();
  const guest = await context.newPage();
  await guest.goto(link);
  await guest.getByLabel('昵称').fill('受邀访客');
  await guest.getByRole('button', { name: '加入房间' }).click();
  await guest.getByRole('textbox', { name: '聊天消息' }).fill('我进来啦');
  await guest.getByRole('button', { name: '发送消息' }).click();
  await expect(page.getByText('我进来啦')).toBeVisible();
  await page.getByRole('button', { name: '房间设置' }).click();
  await page.getByRole('button', { name: '编辑房间名称' }).click();
  await page.getByRole('textbox', { name: '房间名称', exact: true }).fill('晚间联调');
  await page.getByRole('button', { name: '保存名称' }).click();
  await expect(guest.getByRole('heading', { name: '晚间联调' })).toBeVisible();
  await page.getByRole('button', { name: '房间设置' }).click();
  await page.getByRole('button', { name: '关闭房间' }).click();
  await page.getByRole('dialog').getByRole('button', { name: '确认关闭' }).click();
  await expect(guest.getByRole('heading', { name: '房间已关闭' })).toBeVisible();
});

test('the invitation respects both the room lock and the eight-member capacity', async ({ page, context }) => {
  await page.goto('/prototype.html');
  await page.getByRole('button', { name: '邀请成员' }).click();
  const link = await page.getByLabel('邀请链接').inputValue();
  await page.getByRole('button', { name: '关闭弹窗' }).click();
  await page.getByRole('button', { name: '房间设置' }).click();
  await page.getByRole('button', { name: '锁定房间', exact: true }).click();

  async function guest(name: string) {
    const tab = await context.newPage();
    await tab.goto(link);
    await tab.getByLabel('昵称').fill(name);
    await tab.getByRole('button', { name: '加入房间' }).click();
    return tab;
  }

  const seventh = await guest('第七位成员');
  await expect(seventh.getByText('房间已锁定，请联系房主。')).toBeVisible();
  await page.getByRole('button', { name: '房间设置' }).click();
  await page.getByRole('button', { name: '解锁房间' }).click();
  await seventh.getByRole('button', { name: '加入房间' }).click();
  await expect(seventh.getByRole('heading', { name: '周末共享间' })).toBeVisible();
  await expect(seventh.getByRole('button', { name: '房间设置' })).toHaveCount(0);
  await guest('第八位成员');
  await expect(page.getByRole('button', { name: '查看在线成员 8/8' })).toBeVisible();
  const ninth = await guest('第九位访客');
  await expect(ninth.getByText('房间已满（最多 8 人）。')).toBeVisible();
});

test('opens the light MultiLive room and accepts an invitation by room number', async ({ page, context }) => {
  await page.goto('/prototype.html');
  await expect(page).toHaveTitle(/MultiLive/);
  await expect(page.getByText('MultiLive', { exact: true })).toBeVisible();
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'light');
  const dock = page.getByRole('contentinfo');
  await expect(page.getByRole('banner').getByRole('button', { name: '邀请成员' })).toHaveCount(0);
  await expect(dock.getByRole('button', { name: /快捷表情/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: '快捷表情', exact: true })).toBeVisible();
  await dock.getByRole('button', { name: '邀请成员' }).click();
  await page.getByRole('button', { name: '二维码' }).click();
  await expect(page.getByRole('img', { name: '房间邀请二维码' })).toBeVisible();
  await page.getByRole('button', { name: '房间号', exact: true }).click();
  const code = await page.getByLabel('房间号', { exact: true }).inputValue();
  const guest = await context.newPage();
  await guest.goto('/prototype.html?lobby');
  await guest.getByRole('button', { name: '连接房间' }).click();
  await guest.getByLabel('昵称').fill('房间号访客');
  await guest.getByLabel('房间号或邀请链接').fill(code.toLowerCase());
  await guest.getByRole('button', { name: '加入房间' }).click();
  await expect(guest.getByRole('heading', { name: '周末共享间' })).toBeVisible();
});

test('shows the captured window name locally and only shares an explicitly entered name', async ({ page, context }) => {
  await page.addInitScript(() => {
    let selections = 0;
    Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', { value: async () => {
      const canvas = document.createElement('canvas');
      const stream = canvas.captureStream();
      const [track] = stream.getVideoTracks();
      track.getSettings = () => ({ displaySurface: 'window' });
      Object.defineProperty(track, 'label', { value: ++selections === 1 ? '数据库迁移.sql — 编辑器' : 'window:42:0' });
      return stream;
    } });
  });
  await page.goto('/prototype.html?lobby');
  await page.getByLabel('昵称').fill('共享者');
  await page.getByRole('button', { name: '创建房间' }).click();
  await page.getByRole('button', { name: '邀请成员' }).click();
  const link = await page.getByLabel('邀请链接').inputValue();
  await page.getByRole('button', { name: '关闭弹窗' }).click();
  const guest = await context.newPage();
  await guest.goto(link);
  await guest.getByLabel('昵称').fill('观看者');
  await guest.getByRole('button', { name: '加入房间' }).click();

  await page.getByRole('button', { name: '共享屏幕' }).click();
  await page.getByRole('button', { name: '浏览器选屏' }).click();
  await expect(page.getByRole('button', { name: '查看 数据库迁移.sql — 编辑器' })).toBeVisible();
  await expect(guest.getByRole('button', { name: '查看 应用窗口' })).toBeVisible();
  await expect(guest.getByText('数据库迁移.sql — 编辑器')).toHaveCount(0);
  await page.getByRole('button', { name: '切换来源' }).click();
  await page.getByLabel('共享名称（可选）').fill('联调窗口');
  await page.getByRole('button', { name: '浏览器选屏' }).click();
  await expect(page.getByRole('button', { name: '查看 联调窗口' })).toBeVisible();
  await expect(guest.getByRole('button', { name: '查看 联调窗口' })).toBeVisible();
});

test('shows the simulated route and persists playback preferences across refresh', async ({ page }) => {
  await page.goto('/prototype.html');
  await page.getByRole('button', { name: '连接状态' }).click();
  await page.getByRole('button', { name: '模拟 TURN 中继' }).click();
  await expect(page.getByText('中继服务', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '关闭弹窗' }).click();
  await page.getByRole('button', { name: '房间设置' }).click();
  await page.getByRole('button', { name: '播放设置' }).click();
  await page.getByLabel('默认画面布局').selectOption('grid');
  await page.getByLabel('界面动效').uncheck();
  await page.getByRole('button', { name: '关闭弹窗' }).click();
  await page.reload();
  await expect(page.getByRole('button', { name: '网格布局' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.prototype-page')).toHaveAttribute('data-motion', 'off');
});

test('switches from a camera preview to a local video and releases the camera', async ({ page }) => {
  type CaptureWindow = Window & { previewTrack: MediaStreamTrack };
  await page.addInitScript(() => {
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { value: async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 96;
      canvas.height = 64;
      const stream = canvas.captureStream(20);
      const track = stream.getVideoTracks()[0];
      const context = canvas.getContext('2d');
      let x = 0;
      const timer = window.setInterval(() => {
        if (track.readyState === 'ended') window.clearInterval(timer);
        else context?.fillRect(x++ % 96, 0, 2, 64);
      }, 40);
      (window as unknown as CaptureWindow).previewTrack = track;
      return stream;
    } });
  });
  await page.goto('/prototype.html?lobby');
  await page.getByLabel('昵称').fill('测试访客');
  await page.getByRole('button', { name: '创建房间' }).click();
  await page.getByRole('button', { name: '共享屏幕' }).click();
  await page.getByRole('radio', { name: /摄像头/ }).check();
  await page.getByRole('button', { name: '开启摄像头' }).click();
  const preview = page.getByRole('region', { name: '观看区' }).locator('.player video');
  await expect.poll(() => preview.evaluate((video: HTMLVideoElement) => video.videoWidth)).toBe(96);

  await page.getByRole('button', { name: '切换来源' }).click();
  await page.getByRole('radio', { name: /本地视频/ }).check();
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: '选择视频文件' }).click();
  await (await chooser).setFiles(fileURLToPath(new URL('./fixtures/preview.webm', import.meta.url)));
  await expect.poll(() => preview.evaluate((video: HTMLVideoElement) => video.videoWidth)).toBe(120);
  expect(await page.evaluate(() => (window as unknown as CaptureWindow).previewTrack.readyState)).toBe('ended');
  await page.getByRole('button', { name: '停止共享' }).click();
  await expect(page.getByText('还没有人在共享')).toBeVisible();
});
