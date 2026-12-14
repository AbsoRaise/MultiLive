import { test, expect } from '@playwright/test';
import { rm, writeFile } from 'node:fs/promises';
import type { BrowserContext, Locator, Page, WebSocketRoute } from '@playwright/test';

const relay = process.env.PLAYWRIGHT_RELAY === '1';
type TestWindow = Window & {
  testPeerConnections: RTCPeerConnection[];
  testMicrophone?: MediaStreamTrack;
  testCopiedSummary?: string;
};

async function installTestCapture(context: BrowserContext, color: string, fullHd = false, audio?: { screen: boolean; portrait?: boolean }) {
  await context.addInitScript(({ fill, fullHd, audio }) => {
    const peers: RTCPeerConnection[] = [];
    (window as unknown as TestWindow).testPeerConnections = peers;
    window.RTCPeerConnection = new Proxy(window.RTCPeerConnection, {
      construct(target, args: [RTCConfiguration?]) {
        const peer = new target(...args);
        peers.push(peer);
        return peer;
      },
    });
    function tone() {
      const context = new AudioContext();
      const oscillator = context.createOscillator();
      const destination = context.createMediaStreamDestination();
      oscillator.connect(destination);
      oscillator.start();
      void context.resume();
      return destination.stream.getAudioTracks()[0];
    }
    if (audio) {
      Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { value: async () => {
        const track = tone();
        (window as unknown as TestWindow).testMicrophone = track;
        return new MediaStream([track]);
      } });
    }
    let selections = 0;
    Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', { value: async (options: DisplayMediaStreamOptions) => {
      if (audio && options.audio !== true) throw new Error('Expected a native audio request');
      selections++;
      if (selections === 2) throw new DOMException('Cancelled', 'NotAllowedError');
      const canvas = document.createElement('canvas');
      canvas.width = fullHd ? 1920 : audio?.portrait ? 360 : selections === 1 ? 640 : 480;
      canvas.height = fullHd ? 1080 : audio?.portrait ? 640 : 360;
      const ctx = canvas.getContext('2d')!;
      let frame = 0;
      const draw = () => {
        ctx.fillStyle = fill;
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = '#ffffff';
        ctx.fillRect((frame++ * 8) % canvas.width, 30, 32, 32);
      };
      draw();
      const stream = canvas.captureStream(24);
      if (audio?.screen) stream.addTrack(tone());
      const track = stream.getVideoTracks()[0];
      const timer = window.setInterval(() => {
        if (track.readyState === 'ended') window.clearInterval(timer);
        else draw();
      }, 42);
      return stream;
    } });
  }, { fill: color, fullHd, audio });
}

async function playing(locator: Locator, width: number) {
  await expect(locator).toBeVisible({ timeout: 20_000 });
  await expect.poll(() => locator.evaluate((video: HTMLVideoElement) => ({
    width: video.videoWidth, playing: video.currentTime > 0 && !video.paused,
  })), { timeout: 15_000 }).toEqual({ width, playing: true });
}

async function trackId(locator: Locator) {
  return locator.evaluate((video: HTMLVideoElement) => (video.srcObject as MediaStream).getVideoTracks()[0].id);
}

async function expectRelayPair(page: Page) {
  await expect.poll(() => page.evaluate(async () => {
    const pc = (window as unknown as TestWindow).testPeerConnections.find((entry) => entry.connectionState === 'connected');
    if (!pc) return null;
    const stats = await pc.getStats();
    const transport = Array.from(stats.values()).find((entry) => entry.type === 'transport' && entry.selectedCandidatePairId);
    const pair = transport && stats.get(transport.selectedCandidatePairId);
    return pair ? {
      local: stats.get(pair.localCandidateId)?.candidateType,
      remote: stats.get(pair.remoteCandidateId)?.candidateType,
      carriesTraffic: pair.bytesSent > 0 && pair.bytesReceived > 0,
    } : null;
  }), { timeout: 15_000 }).toEqual({ local: 'relay', remote: 'relay', carriesTraffic: true });
}

test('switches an active direct connection to TURN and back', async ({ browser, baseURL }) => {
  test.skip(!relay, 'The switch requires the loopback TURN server.');
  const hostContext = await browser.newContext();
  const guestContext = await browser.newContext();
  try {
    await installTestCapture(hostContext, '#285b91');
    await installTestCapture(guestContext, '#0b7564');
    const host = await hostContext.newPage();
    const guest = await guestContext.newPage();
    await host.goto(baseURL!);
    await host.getByLabel('昵称').fill('路径测试房主');
    await host.getByRole('button', { name: '创建房间' }).click();
    await host.getByRole('button', { name: '邀请好友' }).click();
    const invite = await host.getByRole('textbox', { name: '邀请链接' }).inputValue();
    await host.keyboard.press('Escape');
    await guest.goto(invite);
    await guest.getByLabel('昵称').fill('路径测试访客');
    await guest.getByRole('button', { name: '加入房间' }).click();
    await guest.getByText('房间已连接').waitFor();
    await host.getByRole('button', { name: '共享屏幕' }).click();
    const video = guest.getByTestId('remote-video');
    await playing(video, 640);

    await host.getByRole('button', { name: '连接诊断', exact: true }).click();
    const row = host.getByRole('region', { name: '路径测试访客 的媒体连接' });
    const mediaPath = row.locator('div').filter({ has: host.getByText('媒体路径', { exact: true }) }).locator('dd').first();
    await expect(mediaPath).toHaveText('P2P 直连');
    await row.getByRole('button', { name: '测试 TURN 中继' }).click();
    await expect(mediaPath).toHaveText('TURN 中继');
    await Promise.all([host, guest].map(expectRelayPair));
    await playing(video, 640);
    await row.getByRole('button', { name: '恢复直连优先' }).click();
    await expect(mediaPath).toHaveText('P2P 直连');
    await playing(video, 640);
  } finally {
    await Promise.all([hostContext.close(), guestContext.close()]);
  }
});

test('keeps audio and chat overlays on the focused share and releases the microphone on stop', async ({ browser, baseURL }) => {
  test.skip(relay, 'The audio focus behaviour is independent of the ICE path.');
  const contexts = await Promise.all([browser.newContext(), browser.newContext(), browser.newContext()]);
  const [host, guest, watcher] = await Promise.all(contexts.map((context) => context.newPage()));
  try {
    await installTestCapture(contexts[0], '#10696b', false, { screen: true });
    await installTestCapture(contexts[1], '#274675', false, { screen: false, portrait: true });
    await host.goto(baseURL!);
    await host.getByLabel('昵称').fill('共享甲');
    await host.getByRole('button', { name: '创建房间' }).click();
    await host.getByRole('button', { name: '邀请好友' }).click();
    const invite = await host.getByRole('textbox', { name: '邀请链接' }).inputValue();
    await host.keyboard.press('Escape');
    for (const [index, page] of [guest, watcher].entries()) {
      await page.goto(invite);
      await page.getByLabel('昵称').fill(index === 0 ? '共享乙' : '观众');
      await page.getByRole('button', { name: '加入房间' }).click();
    }
    const watcherChat = watcher.getByRole('list', { name: '聊天记录' });
    const overlay = watcher.locator('.danmaku-layer');
    let nextChatAt = 0;
    async function sendMessage(text: string) {
      await host.getByRole('textbox', { name: '聊天消息' }).fill(text);
      // The server accepts one message per member every 750 ms.
      const remaining = nextChatAt - performance.now();
      if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, Math.ceil(remaining)));
      await host.getByRole('button', { name: '发送消息' }).click();
      await expect(watcherChat.getByText(text, { exact: true })).toBeAttached();
      nextChatAt = performance.now() + 750;
    }
    await sendMessage('历史消息只留在聊天');
    await expect(overlay).toHaveCount(0);
    await Promise.all([host, guest].map((page) => page.getByRole('button', { name: '共享屏幕' }).click()));
    await expect(guest.getByRole('button', { name: '麦克风', exact: true })).toHaveAttribute('aria-pressed', 'false');
    await guest.getByRole('button', { name: '麦克风', exact: true }).click();
    await expect(guest.getByRole('button', { name: '麦克风', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await guest.getByRole('slider', { name: '麦克风音量' }).fill('35');

    const audio = watcher.getByTestId('focused-audio');
    async function playsSelected(name: string) {
      const video = watcher.getByRole('region', { name, exact: true }).getByTestId('remote-video');
      await expect(video).toBeVisible();
      await expect.poll(() => video.evaluate((element: HTMLVideoElement) => {
        const output = document.querySelector<HTMLAudioElement>('[data-testid="focused-audio"]');
        const actual = (output?.srcObject as MediaStream | null)?.getAudioTracks()[0];
        const expected = (element.srcObject as MediaStream | null)?.getAudioTracks()[0];
        return Boolean(actual && actual === expected && element.muted);
      })).toBe(true);
    }
    const hostPlayer = watcher.getByRole('region', { name: '共享甲', exact: true });
    const guestPlayer = watcher.getByRole('region', { name: '共享乙', exact: true });
    await watcher.getByRole('button', { name: '查看 共享甲' }).click();
    await playsSelected('共享甲');
    await expect(overlay).toHaveCount(1);
    await expect(overlay).toBeEmpty();
    await sendMessage('<b>甲的主画面弹幕</b>');
    await expect(hostPlayer.locator('.danmaku-layer')).toContainText('<b>甲的主画面弹幕</b>');
    await expect(overlay.locator('b')).toHaveCount(0);
    await expect(overlay).toHaveCSS('pointer-events', 'none');
    const firstFlight = overlay.locator('.danmaku-flight');
    await expect(firstFlight).toHaveCSS('animation-duration', '12s');

    const settingsButton = watcher.getByRole('button', { name: '弹幕设置' });
    const settings = watcher.getByRole('dialog', { name: '弹幕设置' });
    await settingsButton.click();
    await settings.getByRole('slider', { name: '弹幕字号' }).fill('24');
    await settings.getByRole('slider', { name: '弹幕速度' }).fill('150');
    await settings.getByRole('slider', { name: '弹幕不透明度' }).fill('55');
    await expect(firstFlight).toHaveCSS('animation-duration', '12s');
    await expect(overlay).toHaveCSS('font-size', '24px');
    await expect(overlay).toHaveCSS('opacity', '0.55');
    await settings.getByRole('button', { name: '完成' }).click();

    await watcher.getByRole('button', { name: '查看 共享乙' }).click();
    await playsSelected('共享乙');
    await expect(overlay).toBeEmpty();
    await sendMessage('乙的主画面弹幕');
    await expect(guestPlayer.locator('.danmaku-layer')).toContainText('乙的主画面弹幕');
    await expect(overlay).toHaveCount(1);
    await expect(overlay.locator('.danmaku-flight')).toHaveCSS('animation-duration', '8s');
    await settingsButton.click();
    await settings.getByRole('checkbox', { name: '显示弹幕' }).uncheck();
    await expect(overlay).toHaveCount(0);
    await settings.getByRole('button', { name: '恢复默认' }).click();
    await expect(settings.getByRole('checkbox', { name: '显示弹幕' })).toBeChecked();
    await expect(settings.getByRole('slider', { name: '弹幕字号' })).toHaveValue('16');
    await expect(settings.getByRole('slider', { name: '弹幕速度' })).toHaveValue('100');
    await expect(settings.getByRole('slider', { name: '弹幕不透明度' })).toHaveValue('90');
    await settings.getByRole('button', { name: '完成' }).click();
    await expect(overlay).toBeEmpty();
    const portrait = watcher.getByRole('region', { name: '共享乙', exact: true }).getByTestId('remote-video');
    await expect.poll(() => portrait.evaluate((video: HTMLVideoElement) => {
      if (!video.videoHeight || video.videoWidth >= video.videoHeight) return Infinity;
      return Math.abs(video.clientWidth / video.clientHeight - video.videoWidth / video.videoHeight);
    })).toBeLessThan(0.01);
    await watcher.getByRole('slider', { name: '播放音量' }).fill('40');
    await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.volume)).toBe(0.4);
    await watcher.getByRole('button', { name: '网格布局' }).click();
    await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.srcObject)).toBeNull();
    await expect(overlay).toHaveCount(0);
    await sendMessage('网格消息只留在聊天');
    await expect(overlay).toHaveCount(0);
    await hostPlayer.getByRole('button', { name: '全屏', exact: true }).click();
    await playsSelected('共享甲');
    await expect(overlay).toHaveCount(1);
    await expect(overlay).toBeEmpty();
    await sendMessage('全屏弹幕');
    await expect(hostPlayer.locator('.danmaku-layer')).toContainText('全屏弹幕');
    const flight = overlay.locator('.danmaku-flight');
    await expect(flight).toHaveCSS('animation-name', 'danmaku-scroll');
    await flight.evaluate(async (element) => {
      const [animation] = element.getAnimations();
      animation.finish();
      await animation.finished;
    });
    await expect(overlay).toBeEmpty();
    await watcher.emulateMedia({ reducedMotion: 'reduce' });
    await sendMessage('减少动态效果时保留聊天');
    await expect(overlay).toBeHidden();
    await hostPlayer.getByRole('button', { name: '退出全屏', exact: true }).click();
    await expect(overlay).toHaveCount(0);
    await expect.poll(() => audio.evaluate((element: HTMLAudioElement) => element.srcObject)).toBeNull();
    await guest.getByRole('button', { name: '停止共享' }).click();
    await expect.poll(() => guest.evaluate(() => (window as unknown as TestWindow).testMicrophone?.readyState)).toBe('ended');
  } finally { await Promise.all(contexts.map((ctx) => ctx.close())); }
});

test.describe('mobile fullscreen orientation', () => {
  test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } });

  for (const scenario of ['landscape', 'portrait', 'denied', 'unsupported'] as const) {
    test(`handles ${scenario} video orientation in fullscreen`, async ({ page, context }) => {
      test.skip(relay, 'Orientation is independent of the ICE path.');
      await installTestCapture(context, '#186e69', false, scenario === 'portrait' ? { screen: false, portrait: true } : undefined);
      await context.addInitScript((scenario) => {
        const orientation = screen.orientation;
        Object.defineProperties(orientation, {
          lock: { value: scenario === 'unsupported' ? undefined : async (type: string) => {
            document.documentElement.dataset.orientationLock = document.fullscreenElement?.classList.contains('player') ? type : 'before-fullscreen';
            if (scenario === 'denied') throw new DOMException('Denied', 'NotSupportedError');
          } },
          unlock: { value: () => { document.documentElement.dataset.orientationUnlocked = 'true'; } },
        });
      }, scenario);
      await page.goto('/');
      await page.getByLabel('昵称').fill('旋转测试');
      await page.getByRole('button', { name: '创建房间' }).click();
      await page.getByRole('button', { name: '共享屏幕' }).click();
      const player = page.getByRole('region', { name: '我的预览' });
      const root = page.locator('html');
      const hint = player.getByText('如需横屏，请关闭系统方向锁定后转动设备。');
      await playing(player.getByTestId('local-video'), scenario === 'portrait' ? 360 : 640);
      await player.getByRole('button', { name: '全屏', exact: true }).click();
      await expect(player.getByRole('button', { name: '退出全屏', exact: true })).toBeVisible();
      if (scenario === 'landscape' || scenario === 'denied') {
        await expect(root).toHaveAttribute('data-orientation-lock', 'landscape');
      } else {
        await expect(root).not.toHaveAttribute('data-orientation-lock', /.+/);
      }
      if (scenario === 'denied' || scenario === 'unsupported') {
        await expect(hint).toBeVisible();
        await page.setViewportSize({ width: 844, height: 390 });
        await expect(hint).toBeHidden();
      } else {
        await expect(hint).toBeHidden();
      }
      // Simulate exiting fullscreen from the browser instead of the player button.
      await page.evaluate(() => document.exitFullscreen());
      await expect(player.getByRole('button', { name: '全屏', exact: true })).toBeVisible();
      if (scenario === 'landscape') await expect(root).toHaveAttribute('data-orientation-unlocked', 'true');
      await expect(hint).toBeHidden();
    });
  }
});

test('shows Pinggy expiry without interrupting playback or controls', async ({ page, context, browser }) => {
  test.skip(relay, 'The expiry notice does not depend on the ICE path.');
  await installTestCapture(context, '#206a65');
  let guestSignal!: WebSocketRoute;
  const guestContext = await browser.newContext({ viewport: { width: 375, height: 812 } });
  try {
    await guestContext.routeWebSocket('**/api/signal', (socket) => {
      guestSignal = socket;
      socket.connectToServer();
    });
    const guest = await guestContext.newPage();
    await page.goto('/');
    await page.getByLabel('昵称').fill('到期测试房主');
    await page.getByRole('button', { name: '创建房间' }).click();
    await page.getByRole('button', { name: '邀请好友' }).click();
    const invite = await page.getByRole('textbox', { name: '邀请链接' }).inputValue();
    await page.keyboard.press('Escape');
    await guest.goto(invite);
    await guest.getByLabel('昵称').fill('到期测试观众');
    await guest.getByRole('button', { name: '加入房间' }).click();
    await page.getByRole('button', { name: '共享屏幕' }).click();
    const player = guest.getByRole('region', { name: '到期测试房主' });
    const video = player.getByTestId('remote-video');
    await playing(video, 640);

    const roomNotice = guest.locator('main > .tunnel-expiry-status > .tunnel-expiry-notice');
    await expect(roomNotice).toHaveCount(0);
    const chat = guest.getByRole('textbox', { name: '聊天消息' });
    await chat.focus();
    guestSignal.send(JSON.stringify({ type: 'tunnel_expiring', minutes: 10 }));
    await expect(roomNotice).toContainText('10 分钟');
    await expect(roomNotice).not.toHaveClass(/urgent/);
    await expect(chat).toBeFocused();
    expect(await guest.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
    expect((await roomNotice.boundingBox())!.y + (await roomNotice.boundingBox())!.height)
      .toBeLessThanOrEqual((await video.boundingBox())!.y);
    await expect(guest.getByRole('dialog')).toHaveCount(0);

    await player.getByRole('button', { name: '全屏', exact: true }).click();
    const fullscreenNotice = player.locator('.tunnel-expiry-notice');
    for (const minutes of [5, 4, 3, 2, 1]) {
      guestSignal.send(JSON.stringify({ type: 'tunnel_expiring', minutes }));
      await expect(fullscreenNotice).toContainText(`${minutes} 分钟`);
      await expect(fullscreenNotice).toHaveClass(/urgent/);
    }
    expect((await fullscreenNotice.boundingBox())!.y)
      .toBeGreaterThanOrEqual((await video.boundingBox())!.y + (await video.boundingBox())!.height - 1);
    await playing(video, 640);
    await player.getByRole('button', { name: '退出全屏', exact: true }).click();
    await expect(roomNotice).toContainText('1 分钟');
    await expect(fullscreenNotice).toHaveCount(0);
    await expect(guest.getByRole('button', { name: '离开房间' })).toBeEnabled();
  } finally { await guestContext.close(); }
});

test('shows the original lobby loading GIF and a still frame for reduced motion', async ({ page }) => {
  test.skip(relay, 'The lobby UI does not depend on the ICE path.');
  let unblock!: () => void;
  const pending = new Promise<void>((resolve) => { unblock = resolve; });
  await page.route('**/api/rooms', async (route) => {
    await pending;
    await route.fulfill({ status: 503, json: {} });
  });
  try {
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.goto('/');
    await page.getByLabel('昵称').fill('加载预览');
    await page.getByRole('button', { name: '创建房间' }).click();
    await expect(page.getByRole('button', { name: '正在连接…' })).toBeDisabled();
    const mascot = page.locator('.entry-card .loading-mascot img');
    const loadedSource = () => mascot.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth === 170 ? img.currentSrc : '');
    await expect.poll(loadedSource).toMatch(/\.gif$/);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect.poll(loadedSource).toMatch(/\.png$/);
    unblock();
    await expect(page.getByRole('alert')).toHaveText('房间服务暂不可用，请稍后重试。');
    await expect(mascot).toHaveCount(0);
  } finally { unblock(); }
});

test(`invite, simultaneous bidirectional media, replace, stop, and leave (${relay ? 'forced TURN' : 'standard ICE'})`, async ({ browser, baseURL }) => {
  const left = await browser.newContext();
  const right = await browser.newContext();
  await installTestCapture(left, '#0b7564');
  await installTestCapture(right, '#415eb1');
  await left.addInitScript(() => {
    Object.defineProperty(navigator.clipboard, 'writeText', {
      value: async (text: string) => { (window as unknown as TestWindow).testCopiedSummary = text; },
    });
  });
  await right.addInitScript(() => {
    Object.defineProperty(navigator.clipboard, 'writeText', {
      value: () => Promise.reject(new DOMException('Clipboard blocked for this test', 'NotAllowedError')),
    });
  });
  const a = await left.newPage();
  const b = await right.newPage();
  try {
    const roomUrl = new URL('/', baseURL);
    if (relay) roomUrl.searchParams.set('ice', 'relay');
    await a.goto(roomUrl.toString());
    await a.getByLabel('昵称').fill('测试甲');
    await a.getByRole('button', { name: '创建房间' }).click();
    await expect(a.getByText('房间已连接')).toBeVisible();
    await a.getByRole('button', { name: '邀请好友' }).click();
    const invitation = a.getByRole('dialog', { name: '邀请成员' });
    const invite = await invitation.getByRole('textbox', { name: '邀请链接' }).inputValue();
    expect(new URL(invite).hash).toMatch(/^#invite=[\w-]+\.[\w-]+$/);
    await expect(invitation.getByRole('img', { name: '房间邀请二维码' })).toBeVisible();
    const roomCode = await invitation.getByRole('textbox', { name: '房间号' }).inputValue();
    expect(roomCode).toMatch(/^[A-F0-9]{8}$/);
    await invitation.getByRole('button', { name: '复制房间号' }).click();
    await expect(invitation.getByRole('status')).toHaveText('房间号已复制。');
    expect(await a.evaluate(() => (window as unknown as TestWindow).testCopiedSummary)).toBe(roomCode);
    await invitation.getByRole('button', { name: '复制链接' }).click();
    await expect(invitation.getByRole('status')).toHaveText('邀请链接已复制。');
    await invitation.getByRole('button', { name: '完成' }).click();
    await expect(invitation).toHaveCount(0);
    await a.getByRole('button', { name: '复制邀请链接' }).click();
    await expect(a.getByText('链接已复制')).toBeVisible();
    expect(await a.evaluate(() => (window as unknown as TestWindow).testCopiedSummary)).toBe(invite);
    if (relay) await b.goto(invite);
    else {
      await b.goto(baseURL!);
      await b.getByRole('button', { name: '连接房间' }).click();
      await b.getByRole('textbox', { name: '邀请链接' }).fill(invite);
    }
    await b.getByLabel('昵称').fill('测试乙');
    await b.getByRole('button', { name: '加入房间' }).click();
    await expect(a.getByText('在线 2/8')).toBeVisible();
    await expect(b.getByText('在线 2/8')).toBeVisible();
    await Promise.all([a, b].map((page) => page.getByRole('button', { name: '共享屏幕' }).click()));
    await Promise.all([a, b].map((page) => playing(page.getByTestId('remote-video'), 640)));
    if (relay) await Promise.all([a, b].map(expectRelayPair));

    await b.getByRole('button', { name: '连接诊断', exact: true }).click();
    const diagnostics = b.getByRole('dialog', { name: '连接诊断' });
    const connection = diagnostics.getByRole('region', { name: '测试甲 的媒体连接' });
    await expect(diagnostics.getByText(/房间信令已连接/)).toBeVisible();
    await expect(connection.getByText(relay ? 'TURN 中继' : 'P2P 直连', { exact: true })).toBeVisible();
    for (const label of ['上行速率', '下行速率']) {
      const value = connection.locator('.diagnostic-metrics div').filter({ has: b.getByText(label, { exact: true }) }).locator('dd');
      await expect(value).toHaveText(/[1-9][0-9.]* (?:[kM]bps|bps)/);
    }
    await expect(connection.getByText(/^\d+ ms$/)).toBeVisible();
    await diagnostics.getByRole('button', { name: '复制诊断摘要' }).click();
    const summary = await diagnostics.getByRole('textbox', { name: '诊断摘要' }).inputValue();
    expect(summary).toContain('收帧 / 解码帧');
    expect(summary).toMatch(/接收视频包 \/ 解码帧（累计） [1-9]\d* \/ [1-9]\d*/);
    expect(summary).toMatch(/发送视频包 \/ 编码帧（累计） [1-9]\d* \/ [1-9]\d*/);
    expect(summary).toContain('已收到共享端回复');
    expect(summary).toContain('播放器 · 正在播放');
    expect(summary).not.toMatch(/测试甲|#invite=|127\.0\.0\.1|v=0/);
    await b.keyboard.press('Escape');
    await expect(diagnostics).toHaveCount(0);

    const stage = b.getByRole('region', { name: '观看区' });
    const sidebar = b.getByRole('complementary', { name: '房间互动' });
    const chat = sidebar.getByRole('tab', { name: '聊天室' });
    await expect(chat).toHaveAttribute('aria-selected', 'true');
    await a.getByRole('textbox', { name: '聊天消息' }).fill('<b>测试跨会话聊天</b>');
    await a.getByRole('button', { name: '发送消息' }).click();
    await expect(sidebar.getByText('<b>测试跨会话聊天</b>', { exact: true })).toBeVisible();
    await sidebar.getByRole('tab', { name: '成员' }).click();
    await expect(sidebar.getByRole('tabpanel', { name: '成员' }).getByText('测试甲', { exact: true })).toBeVisible();
    await expect(stage.getByRole('button', { name: '主画面布局' })).toHaveAttribute('aria-pressed', 'true');
    await expect(stage.getByTestId('local-video')).toHaveCount(0);
    await playing(stage.getByTestId('remote-thumbnail'), 640);
    await stage.getByRole('button', { name: '查看 我的预览' }).click();
    await expect(stage.getByTestId('remote-thumbnail')).toBeVisible({ timeout: 15_000 });
    await expect(stage.getByTestId('local-video')).toBeVisible();
    const mainBox = (await stage.getByTestId('local-video').boundingBox())!;
    const rail = stage.getByRole('region', { name: '缩略画面' });
    await expect(rail.getByRole('button', { name: '收起全部画面' })).toHaveAttribute('aria-expanded', 'true');
    const [remoteThumbnail, localThumbnail] = await rail.getByRole('button', { name: /^查看 / }).all();
    const [remoteBox, localBox] = await Promise.all([remoteThumbnail.boundingBox(), localThumbnail.boundingBox()]);
    expect(remoteBox!.x).toBeGreaterThanOrEqual(mainBox.x + mainBox.width);
    expect(localBox!.x).toBe(remoteBox!.x);
    expect(localBox!.y).toBeGreaterThanOrEqual(remoteBox!.y + remoteBox!.height);
    const localPlayer = stage.getByRole('region', { name: '我的预览' });
    const wideMain = (await localPlayer.boundingBox())!;
    await rail.getByRole('button', { name: '收起全部画面' }).click();
    await expect(stage.getByRole('region', { name: '缩略画面' })).toHaveCount(0);
    const collapsedHandle = stage.getByRole('button', { name: '展开全部画面' });
    await expect(collapsedHandle).toHaveAttribute('aria-expanded', 'false');
    await expect(stage.getByRole('button', { name: '网格布局' })).toBeDisabled();
    await expect(collapsedHandle).toBeFocused();
    const collapsedMain = (await localPlayer.boundingBox())!;
    expect(collapsedMain.width).toBeGreaterThan(wideMain.width);
    await collapsedHandle.click();
    await expect(stage.getByRole('region', { name: '缩略画面' })).toBeVisible();
    await expect(stage.getByRole('button', { name: '收起全部画面' })).toHaveAttribute('aria-expanded', 'true');
    const toolbar = b.getByRole('contentinfo', { name: '房间工具栏' });
    expect(await toolbar.getByRole('button').evaluateAll((buttons) =>
      new Set(buttons.map((button) => Math.round(button.getBoundingClientRect().top))).size)).toBe(1);
    await expect(toolbar.getByRole('button', { name: '连接详情' })).toHaveCount(0);
    await stage.getByRole('button', { name: '网格布局' }).click();
    await expect(stage.getByTestId('local-video')).toBeVisible();
    await expect(stage.getByTestId('remote-video')).toBeVisible();
    if (!relay) {
      await b.setViewportSize({ width: 390, height: 844 });
      const chatBox = (await sidebar.boundingBox())!;
      expect(chatBox.y).toBeGreaterThan((await stage.boundingBox())!.y);
      expect(chatBox.height).toBeGreaterThanOrEqual(340);
      expect(await b.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
      expect(await b.evaluate(() => document.documentElement.scrollHeight)).toBeGreaterThan(844);
      await expect(b.getByRole('button', { name: '离开房间' })).toBeInViewport();
      await stage.getByRole('button', { name: '主画面布局' }).click();
      const narrowMain = (await stage.getByTestId('local-video').boundingBox())!;
      const narrowRail = (await rail.boundingBox())!;
      expect(narrowRail.y).toBeGreaterThanOrEqual(narrowMain.y + narrowMain.height);
      expect(narrowRail.width).toBeGreaterThanOrEqual(narrowMain.width);
      await stage.getByRole('button', { name: '收起全部画面' }).click();
      const narrowHandle = (await collapsedHandle.boundingBox())!;
      const narrowCollapsedMedia = (await stage.getByTestId('local-video').boundingBox())!;
      expect(narrowCollapsedMedia.width).toBe(narrowMain.width);
      expect(narrowHandle.y).toBeGreaterThanOrEqual(narrowCollapsedMedia.y + narrowCollapsedMedia.height);
      await collapsedHandle.click();
      await stage.getByRole('button', { name: '网格布局' }).click();
      await b.setViewportSize({ width: 1280, height: 720 });
      expect((await sidebar.boundingBox())!.x).toBeGreaterThan((await stage.boundingBox())!.x);
    }

    const panel = b.getByRole('region', { name: '测试甲' });
    const key = await panel.getAttribute('data-share-id');
    const video = b.getByTestId('remote-video');
    const quality = panel.getByRole('combobox', { name: /^画质 / });
    const track = await trackId(video);
    await expect(quality).toHaveValue('preview');
    await panel.getByRole('button', { name: '全屏', exact: true }).click();
    await expect.poll(() => b.evaluate(() => document.fullscreenElement?.getAttribute('aria-label'))).toBe('测试甲');
    await expect(quality).toHaveValue('ultra');
    await playing(video, 640);
    await panel.getByRole('button', { name: '退出全屏' }).click();
    await expect(quality).toHaveValue('preview');
    await playing(video, 320);
    await quality.selectOption('hd');
    await expect(quality).toHaveValue('hd');
    await playing(video, 640);
    await a.getByRole('button', { name: '切换来源' }).click();
    await expect(a.getByText('未切换来源，原画面继续共享。')).toBeVisible();
    await playing(b.getByTestId('remote-video'), 640);
    await a.getByRole('button', { name: '切换来源' }).click();
    await playing(b.getByTestId('remote-video'), 480);
    expect(await panel.getAttribute('data-share-id')).toBe(key);
    expect(await trackId(b.getByTestId('remote-video'))).toBe(track);

    await a.reload();
    await expect(a.getByText('房间已连接')).toBeVisible();
    await expect(a.getByText('<b>测试跨会话聊天</b>', { exact: true })).toBeVisible();
    await playing(a.getByTestId('remote-video'), 640);
    await a.getByRole('button', { name: '共享屏幕' }).click();
    await expect(b.getByRole('region', { name: '测试甲' }).getByRole('combobox', { name: '画质 测试甲' })).toBeEnabled();
    await playing(b.getByTestId('remote-video'), 320);
    await a.getByRole('button', { name: '停止共享' }).click();
    await expect(b.getByTestId('remote-video')).toHaveCount(0);
    await expect(a.getByRole('combobox', { name: '画质 测试乙' })).toBeEnabled();
    const remaining = a.getByTestId('remote-video');
    await expect(remaining).toBeVisible();
    const before = await remaining.evaluate((video: HTMLVideoElement) => video.getVideoPlaybackQuality().totalVideoFrames);
    await expect.poll(() => remaining.evaluate((video: HTMLVideoElement) => video.getVideoPlaybackQuality().totalVideoFrames)).toBeGreaterThan(before);
    await a.evaluate(() => {
      const peer = (window as unknown as TestWindow).testPeerConnections.find((pc) => pc.connectionState === 'connected')!;
      Object.defineProperties(peer, {
        connectionState: { value: 'failed' }, iceConnectionState: { value: 'failed' },
        getStats: { value: async () => new Map([
          ['private-pair', { id: 'private-pair', type: 'candidate-pair', state: 'failed',
            requestsSent: 9, responsesReceived: 0, requestsReceived: 4, responsesSent: 4,
            localCandidateId: '192.0.2.50', remoteCandidateId: '203.0.113.50' }],
          ['192.0.2.50', { id: '192.0.2.50', type: 'local-candidate', candidateType: 'srflx', protocol: 'udp', address: '192.0.2.50' }],
          ['203.0.113.50', { id: '203.0.113.50', type: 'remote-candidate', candidateType: 'host', protocol: 'udp', address: '203.0.113.50' }],
        ]) },
        restartIce: { value() {} },
      });
      peer.dispatchEvent(Object.assign(new Event('icecandidateerror'), { errorCode: 701, url: 'turn:private.example' }));
      peer.dispatchEvent(new Event('iceconnectionstatechange'));
      peer.dispatchEvent(new Event('connectionstatechange'));
    });
    await expect(a.getByText('房间已连接')).toBeVisible();
    await a.getByRole('button', { name: '诊断 测试乙 的画面' }).click();
    const failedConnection = a.getByRole('dialog', { name: '连接诊断' }).getByRole('region', { name: '测试乙 的媒体连接' });
    await expect(failedConnection.getByText('ICE 连接失败', { exact: true })).toBeVisible();
    await expect(failedConnection.getByText(/^\d+ ms$/)).toHaveCount(0);
    await expect(failedConnection.getByText('9 / 0', { exact: true })).toBeVisible();
    await expect(failedConnection.getByText('4 / 4', { exact: true })).toBeVisible();
    await expect(failedConnection.getByText(/本端发出的检查未观测到响应/)).toBeVisible();
    await failedConnection.getByText('逐候选对 ICE 检查', { exact: true }).click();
    await expect(failedConnection.getByText(/srflx → host · udp · failed/)).toBeVisible();
    await expect(failedConnection.getByText('701', { exact: true })).toBeVisible();
    await expect(failedConnection.getByText(/ICE · failed/)).toBeVisible();
    await a.keyboard.press('Escape');
    await a.getByRole('button', { name: '重连画面' }).click();
    await a.getByRole('button', { name: '诊断 测试乙 的画面' }).click();
    await expect(failedConnection.getByText('上一次重连前的媒体诊断')).toBeVisible();
    await a.getByRole('button', { name: '复制诊断摘要' }).click();
    await expect(a.getByText('已复制诊断摘要。')).toBeVisible();
    const failedSummary = await a.evaluate(() => (window as unknown as TestWindow).testCopiedSummary);
    expect(failedSummary).toMatch(/上一次重连前的媒体诊断[\s\S]*ICE 发出请求 \/ 收到响应 9 \/ 0/);
    expect(failedSummary).toContain('ICE 收到请求 / 发出响应 4 / 4');
    expect(failedSummary).toContain('srflx → host · udp · failed');
    expect(failedSummary).toContain('优先排查回程');
    expect(failedSummary).not.toMatch(/private-pair|private\.example|192\.0\.2\.50|203\.0\.113\.50|#invite=|测试乙/);
    await a.keyboard.press('Escape');
    await b.getByRole('button', { name: '离开房间' }).click();
    await expect(a.getByText('等待对方加入').first()).toBeVisible();
  } finally {
    await Promise.all([left.close(), right.close()]);
  }
});

test('folding stops background RTP only for the current viewer', async ({ browser, baseURL }) => {
  test.skip(relay, 'Per-viewer subscriptions are exercised over direct ICE.');
  const contexts: BrowserContext[] = [];
  async function enter(url: string, name: string, create = false) {
    const context = await browser.newContext();
    contexts.push(context);
    await installTestCapture(context, '#226681');
    const page = await context.newPage();
    await page.goto(url);
    await page.getByLabel('昵称').fill(name);
    await page.getByRole('button', { name: create ? '创建房间' : '加入房间' }).click();
    await expect(page.getByText('房间已连接')).toBeVisible();
    return page;
  }
  const stats = (page: Page, track: string) => page.evaluate(async (id) => {
    const receiver = (window as unknown as TestWindow).testPeerConnections.flatMap((pc) => pc.getReceivers())
      .find((entry) => entry.track.id === id)!;
    const video = Array.from((await receiver.getStats()).values()).filter((row) => row.type === 'inbound-rtp' && row.kind === 'video');
    return { bytes: video.reduce((sum, row) => sum + Number(row.bytesReceived ?? 0), 0),
      frames: video.reduce((sum, row) => sum + Number(row.framesDecoded ?? 0), 0) };
  }, track);
  try {
    const host = await enter(baseURL!, '折叠房主', true);
    await host.getByRole('button', { name: '邀请好友' }).click();
    const invite = await host.getByRole('textbox', { name: '邀请链接' }).inputValue();
    await host.keyboard.press('Escape');
    const second = await enter(invite, '后台共享');
    const viewer = await enter(invite, '折叠观看者');
    const observer = await enter(invite, '其他观看者');
    await second.getByRole('button', { name: '共享屏幕' }).click();
    await host.getByRole('button', { name: '共享屏幕' }).click();
    const main = viewer.getByRole('region', { name: '折叠房主', exact: true }).getByTestId('remote-video');
    const thumb = viewer.getByRole('button', { name: '查看 后台共享' }).getByTestId('remote-thumbnail');
    await expect(viewer.getByRole('combobox', { name: '画质 折叠房主' })).toHaveValue('hd');
    await expect(main).toBeVisible({ timeout: 15_000 });
    await expect(thumb).toBeVisible({ timeout: 15_000 });
    await observer.getByRole('button', { name: '查看 后台共享' }).click();
    const observed = observer.getByRole('region', { name: '后台共享', exact: true }).getByTestId('remote-video');
    await expect(observed).toBeVisible();
    const [mainId, pausedId, observerId] = await Promise.all([trackId(main), trackId(thumb), trackId(observed)]);
    await viewer.getByRole('button', { name: '收起全部画面' }).click();
    await expect(viewer.getByRole('region', { name: '缩略画面' })).toHaveCount(0);
    const handle = viewer.getByRole('button', { name: '展开全部画面' });
    await expect(handle).toBeFocused();
    // Compare the receiver's actual RTP counters after queued packets have drained.
    await expect.poll(async () => {
      const before = await stats(viewer, pausedId);
      await new Promise((resolve) => setTimeout(resolve, 600));
      return (await stats(viewer, pausedId)).bytes - before.bytes;
    }).toBe(0);
    const [paused, focused, unaffected] = await Promise.all([stats(viewer, pausedId), stats(viewer, mainId), stats(observer, observerId)]);
    expect(paused.bytes).toBeGreaterThan(0);
    await expect.poll(async () => (await stats(viewer, mainId)).frames - focused.frames).toBeGreaterThan(8);
    await expect.poll(async () => (await stats(observer, observerId)).frames - unaffected.frames).toBeGreaterThan(8);
    expect(await stats(viewer, pausedId)).toEqual(paused);
    await handle.press('Enter');
    await expect(viewer.getByRole('button', { name: '收起全部画面' })).toBeFocused();
    await expect(thumb).toBeVisible({ timeout: 15_000 });
    expect(await trackId(thumb)).toBe(pausedId);
    await expect.poll(async () => (await stats(viewer, pausedId)).bytes).toBeGreaterThan(paused.bytes);
  } finally { await Promise.all(contexts.map((context) => context.close())); }
});

test('four dynamic previews and two independently pinned HD streams in an eight-member room', async ({ browser, baseURL }) => {
  test.skip(relay, 'Capacity coverage is exercised over direct ICE.');
  test.setTimeout(100_000);
  const contexts: BrowserContext[] = [];
  async function page() {
    const context = await browser.newContext();
    contexts.push(context);
    await installTestCapture(context, '#14556b', true);
    return context.newPage();
  }
  async function enter(roomPage: Page, url: string, name: string, create = false) {
    await roomPage.goto(url);
    await roomPage.getByLabel('昵称').fill(name);
    await roomPage.getByRole('button', { name: create ? '创建房间' : '加入房间' }).click();
  }
  try {
    const host = await page();
    await enter(host, baseURL!, '成员1', true);
    await expect(host.getByText('房间已连接')).toBeVisible();
    const invite = await host.evaluate(() => {
      const saved = JSON.parse(sessionStorage.getItem('multi-live/session')!);
      return `${location.origin}/#invite=${saved.roomId}.${saved.inviteToken}`;
    });
    const members = [host];
    for (let index = 2; index <= 7; index++) {
      const member = await page();
      members.push(member);
      await enter(member, invite, `成员${index}`);
      await expect(member.getByText('房间已连接')).toBeVisible();
    }
    await Promise.all(members.slice(0, 4).map((member) => member.getByRole('button', { name: '共享屏幕' }).click()));
    // A pure viewer joins after all four shares already exist.
    await expect(host.getByText('共享画面 4/4')).toBeVisible();
    const viewer = await page();
    await enter(viewer, invite, '成员8');
    await expect(viewer.getByText('在线 8/8')).toBeVisible();
    await viewer.getByRole('button', { name: '共享屏幕' }).click();
    await expect(viewer.getByText('当前已有 4 路标准共享')).toBeVisible();
    await viewer.getByRole('button', { name: '取消超额共享' }).click();
    await expect(viewer.getByTestId('local-video')).toHaveCount(0);
    const otherViewer = members[5];
    await viewer.getByRole('button', { name: '网格布局' }).click();
    await otherViewer.getByRole('button', { name: '网格布局' }).click();
    const videoFor = (on: Page, n: number) => on.getByRole('region', { name: `成员${n}` }).getByTestId('remote-video');
    const main = [1, 2, 3, 4].map((n) => videoFor(viewer, n));
    await Promise.all(main.map((video) => expect(video).toBeVisible({ timeout: 20_000 })));
    const frames = await viewer.getByTestId('remote-video').evaluateAll((videos: HTMLVideoElement[]) => videos.map((video) => video.getVideoPlaybackQuality().totalVideoFrames));
    await expect.poll(() => viewer.getByTestId('remote-video').evaluateAll((videos: HTMLVideoElement[], before) =>
      videos.length === before.length && videos.every((video, index) => video.getVideoPlaybackQuality().totalVideoFrames >= before[index] + 6), frames)).toBe(true);
    const track = await trackId(main[0]);
    await viewer.getByRole('combobox', { name: '画质 成员1' }).selectOption('hd');
    await viewer.getByRole('combobox', { name: '画质 成员2' }).selectOption('hd');
    await expect(viewer.getByRole('combobox', { name: '画质 成员1' })).toHaveValue('hd');
    await expect(viewer.getByRole('combobox', { name: '画质 成员2' })).toHaveValue('hd');
    await expect(otherViewer.getByRole('combobox', { name: '画质 成员1' })).toHaveValue('preview');
    await Promise.all([...main, videoFor(otherViewer, 1)].map((video) => expect(video).toBeVisible()));
    await expect(viewer.getByText('已为我选择 2 路高清')).toBeVisible();
    await viewer.getByRole('button', { name: '主画面布局' }).click();
    const previews = viewer.getByRole('region', { name: '缩略画面' });
    await expect(viewer.getByTestId('remote-video')).toHaveCount(1);
    await expect(previews.getByTestId('remote-thumbnail')).toHaveCount(4);
    await previews.getByRole('button', { name: '查看 成员1' }).click();
    await expect(main[0]).toBeVisible();
    await previews.getByRole('button', { name: '查看 成员2' }).click();
    await expect(viewer.getByTestId('remote-video')).toHaveCount(1);
    await expect(previews.getByRole('button', { name: '查看 成员2' })).toHaveAttribute('aria-pressed', 'true');
    await expect(main[1]).toBeVisible();
    await previews.getByRole('button', { name: '查看 成员3' }).click();
    await expect(viewer.getByTestId('remote-video')).toHaveCount(1);
    await expect(viewer.getByRole('combobox', { name: '画质 成员3' })).toHaveValue('hd');
    await expect(main[2]).toBeVisible();
    await viewer.getByRole('button', { name: '网格布局' }).click();
    await expect(viewer.getByTestId('remote-video')).toHaveCount(4);
    expect(await trackId(main[0])).toBe(track);
    await viewer.getByRole('combobox', { name: '画质 成员1' }).selectOption('preview');
    await expect(viewer.getByRole('combobox', { name: '画质 成员1' })).toHaveValue('preview');
    await expect(viewer.getByRole('combobox', { name: '画质 成员2' })).toHaveValue('hd');
    await expect(main[1]).toBeVisible();
    expect(await trackId(main[0])).toBe(track);
    const excess = await page();
    await enter(excess, invite, '第九位');
    await expect(excess.getByText('房间已满（最多 8 人）。')).toBeVisible();
    await viewer.reload();
    await expect(viewer.getByText('在线 8/8')).toBeVisible();
    await viewer.getByRole('button', { name: '网格布局' }).click();
    await Promise.all(main.map((video) => expect(video).toBeVisible({ timeout: 20_000 })));

    const extraPublisher = members[6];
    await extraPublisher.getByRole('button', { name: '共享屏幕' }).click();
    await expect(extraPublisher.getByText('当前已有 4 路标准共享')).toBeVisible();
    await extraPublisher.getByRole('button', { name: '继续并选择来源' }).click();
    await expect(viewer.getByText('共享画面 4/4 + 1 路超额')).toBeVisible();
    await viewer.getByRole('button', { name: '主画面布局' }).click();
    await expect(videoFor(viewer, 7)).toHaveCount(0);
    const extraPreview = previews.getByRole('button', { name: '观看 成员7', exact: true });
    await expect(extraPreview.getByText('点击观看')).toBeVisible();
    await expect(extraPreview.getByTestId('remote-thumbnail')).toHaveCount(0);
    await extraPreview.click();
    await expect(viewer.getByTestId('remote-video')).toHaveCount(1);
    await expect(previews.getByRole('button', { name: /^(查看|观看) 成员/ })).toHaveCount(5);
    await expect(videoFor(viewer, 7)).toBeVisible({ timeout: 20_000 });
    await expect(videoFor(otherViewer, 7)).toHaveCount(0);
    const extraPanel = viewer.getByRole('region', { name: '成员7' });
    const overflowId = await extraPanel.getAttribute('data-share-id');
    await host.getByRole('button', { name: '停止共享' }).click();
    await expect(viewer.getByText('共享画面 4/4', { exact: true })).toBeVisible();
    await expect(videoFor(otherViewer, 7)).toBeVisible({ timeout: 20_000 });
    expect(await extraPanel.getAttribute('data-share-id')).toBe(overflowId);
  } finally { await Promise.all(contexts.map((context) => context.close())); }
});

test('pauses the fifth sender under real relay loss and resumes the same subscription', async ({ browser, baseURL }) => {
  test.skip(!relay, 'Requires the loopback UDP impairment fixture.');
  test.setTimeout(100_000);
  const flag = new URL('../turn/.loss-active', import.meta.url);
  const contexts: BrowserContext[] = [];
  async function join(index: number, url: string) {
    const context = await browser.newContext();
    contexts.push(context);
    await installTestCapture(context, '#176b59');
    const tab = await context.newPage();
    await tab.goto(url);
    await tab.getByLabel('昵称').fill(`发布者${index}`);
    await tab.getByRole('button', { name: index === 1 ? '创建房间' : '加入房间' }).click();
    await expect(tab.getByText('房间已连接')).toBeVisible();
    return tab;
  }
  const attachedVideos = (tab: Page) => tab.evaluate(() => (window as unknown as TestWindow).testPeerConnections
    .flatMap((pc) => pc.getSenders()).filter(({ track }) => track?.kind === 'video' && track.readyState === 'live').length);
  try {
    const host = await join(1, new URL('/?ice=relay', baseURL).toString());
    const invite = await host.evaluate(() => {
      const {roomId, inviteToken} = JSON.parse(sessionStorage.getItem('multi-live/session')!);
      return `${location.origin}/${location.search}#invite=${roomId}.${inviteToken}`;
    });
    const standard = [host];
    for (const index of [2, 3, 4]) standard.push(await join(index, invite));
    const fifth = await join(5, invite);
    await Promise.all(standard.map((tab) => tab.getByRole('button', { name: '共享屏幕' }).click()));
    await expect(fifth.getByText('共享画面 4/4')).toBeVisible();
    await fifth.getByRole('button', { name: '共享屏幕' }).click();
    await fifth.getByRole('button', { name: '继续并选择来源' }).click();
    await expect(host.getByRole('button', { name: '观看 发布者5' })).toBeVisible();
    expect(await attachedVideos(fifth)).toBe(0);
    await host.getByRole('button', { name: '网格布局' }).click();
    const primary = host.getByRole('region', { name: '发布者2' }).getByTestId('remote-video');
    await host.getByRole('combobox', { name: '画质 发布者2' }).selectOption('preview');
    await playing(primary, 640);
    await host.getByRole('button', { name: '观看 发布者5' }).click();
    const panel = host.getByRole('region', { name: '发布者5' });
    const video = panel.getByTestId('remote-video');
    await playing(video, 320);
    const shareId = await panel.getAttribute('data-share-id');
    expect(await attachedVideos(fifth)).toBe(1);
    await expectRelayPair(host);
    await writeFile(flag, 'drop RTP only\n', { flag: 'wx' });
    try {
      await expect.poll(() => attachedVideos(fifth), { timeout: 24_000 }).toBe(0);
      await expect(panel.getByText('已暂停 · 优先保护现有画面').first()).toBeVisible();
      const frames = () => primary.evaluate((v: HTMLVideoElement) => v.getVideoPlaybackQuality().totalVideoFrames);
      const before = await frames();
      await expect.poll(frames, { timeout: 8_000 }).toBeGreaterThan(before);
    } finally { await rm(flag, { force: true }); }
    await expect.poll(() => attachedVideos(fifth), { timeout: 48_000 }).toBe(1);
    await playing(video, 320);
    expect(await panel.getAttribute('data-share-id')).toBe(shareId);
    await expect(standard[1].getByRole('button', { name: '观看 发布者5' })).toBeVisible();
  } finally { await Promise.all(contexts.map((context) => context.close())); }
});

test('protects an existing picture when real relay packets are lost and restores an HD request', async ({ browser, baseURL }) => {
  test.skip(!relay, 'The packet-loss fixture only runs through the local TURN relay.');
  test.setTimeout(80_000);
  const flag = new URL('../turn/.loss-active', import.meta.url);
  const contexts: BrowserContext[] = [];
  async function join(name: string, url: string, create = false) {
    const context = await browser.newContext();
    contexts.push(context);
    await installTestCapture(context, '#225588');
    const tab = await context.newPage();
    await tab.goto(url);
    await tab.getByLabel('昵称').fill(name);
    await tab.getByRole('button', { name: create ? '创建房间' : '加入房间' }).click();
    await expect(tab.getByText('房间已连接')).toBeVisible();
    return tab;
  }
  await rm(flag, { force: true });
  try {
    const host = await join('主画面', new URL('/?ice=relay', baseURL).toString(), true);
    const invite = await host.evaluate(() => {
      const saved = JSON.parse(sessionStorage.getItem('multi-live/session')!);
      return `${location.origin}/${location.search}#invite=${saved.roomId}.${saved.inviteToken}`;
    });
    const second = await join('第二画面', invite);
    const viewer = await join('观察者', invite);
    await Promise.all([host, second].map((publisher) => publisher.getByRole('button', { name: '共享屏幕' }).click()));
    await viewer.getByRole('button', { name: '网格布局' }).click();
    const main = viewer.getByRole('region', { name: '主画面' });
    const secondary = viewer.getByRole('region', { name: '第二画面' });
    await playing(main.getByTestId('remote-video'), 320);
    await playing(secondary.getByTestId('remote-video'), 320);
    await viewer.getByRole('combobox', { name: '画质 主画面' }).selectOption('hd');
    await playing(main.getByTestId('remote-video'), 640);
    await expectRelayPair(viewer);

    await writeFile(flag, 'drop RTP only\n');
    await expect(viewer.getByText('连接或设备负载偏高，正在优先保护已有画面。')).toBeVisible({ timeout: 18_000 });
    await viewer.getByRole('combobox', { name: '画质 第二画面' }).selectOption('ultra');
    await expect(secondary.getByText('暂缓超清 · 继续播放缩略图')).toBeVisible({ timeout: 12_000 });
    const mainVideo = main.getByTestId('remote-video');
    await expect(mainVideo).toBeVisible();
    const frame = await mainVideo.evaluate((video: HTMLVideoElement) => video.getVideoPlaybackQuality().totalVideoFrames);
    await expect.poll(() => mainVideo.evaluate((video: HTMLVideoElement) => video.getVideoPlaybackQuality().totalVideoFrames), { timeout: 7_000 }).toBeGreaterThan(frame);
    await rm(flag, { force: true });
    await expect(secondary.getByText('实际画质 · 高清 1080p 30fps', { exact: true })).toBeVisible({ timeout: 34_000 });
    // The browser's own congestion controller may recover the full source size more slowly.
    await expect.poll(() => secondary.getByTestId('remote-video').evaluate((video: HTMLVideoElement) =>
      !video.paused && video.currentTime > 0 ? video.videoWidth : 0), { timeout: 15_000 }).toBeGreaterThan(320);
  } finally {
    await rm(flag, { force: true });
    await Promise.all(contexts.map((context) => context.close()));
  }
});
