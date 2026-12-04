import { test, expect } from '@playwright/test';
import { rm, writeFile } from 'node:fs/promises';
import type { BrowserContext, Locator, Page } from '@playwright/test';

const relay = process.env.PLAYWRIGHT_RELAY === '1';
type TestWindow = Window & { testPeerConnections: RTCPeerConnection[] };

async function installTestCapture(context: BrowserContext, color: string, fullHd = false) {
  await context.addInitScript(({ fill, fullHd }) => {
    const peers: RTCPeerConnection[] = [];
    (window as unknown as TestWindow).testPeerConnections = peers;
    window.RTCPeerConnection = new Proxy(window.RTCPeerConnection, {
      construct(target, args: [RTCConfiguration?]) {
        const peer = new target(...args);
        peers.push(peer);
        return peer;
      },
    });
    let selections = 0;
    Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', { value: async () => {
      selections++;
      if (selections === 2) throw new DOMException('Cancelled', 'NotAllowedError');
      const canvas = document.createElement('canvas');
      canvas.width = fullHd ? 1920 : selections === 1 ? 640 : 480;
      canvas.height = fullHd ? 1080 : 360;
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
      const track = stream.getVideoTracks()[0];
      const timer = window.setInterval(() => {
        if (track.readyState === 'ended') window.clearInterval(timer);
        else draw();
      }, 42);
      return stream;
    } });
  }, { fill: color, fullHd });
}

async function playing(locator: Locator, width: number) {
  await expect(locator).toBeVisible();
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

test(`invite, simultaneous bidirectional media, replace, stop, and leave (${relay ? 'forced TURN' : 'standard ICE'})`, async ({ browser, baseURL }) => {
  const left = await browser.newContext();
  const right = await browser.newContext();
  await installTestCapture(left, '#0b7564');
  await installTestCapture(right, '#415eb1');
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
    await a.getByRole('button', { name: '邀请成员', exact: true }).click();
    const invitation = a.getByRole('dialog', { name: '邀请成员' });
    const invite = await invitation.getByRole('textbox', { name: '邀请链接' }).inputValue();
    expect(new URL(invite).hash).toMatch(/^#invite=[\w-]+\.[\w-]+$/);
    await invitation.getByRole('button', { name: '二维码' }).click();
    await expect(invitation.getByRole('img', { name: '房间邀请二维码' })).toBeVisible();
    await a.keyboard.press('Escape');
    await expect(invitation).toHaveCount(0);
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
    await Promise.all([a, b].map((page) => playing(page.getByTestId('remote-video'), 320)));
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
    await playing(stage.getByTestId('remote-thumbnail'), 320);
    await stage.getByRole('button', { name: '查看 我的预览' }).click();
    await expect(stage.getByTestId('local-video')).toBeVisible();
    await stage.getByRole('button', { name: '网格布局' }).click();
    await expect(stage.getByTestId('local-video')).toBeVisible();
    await expect(stage.getByTestId('remote-video')).toBeVisible();
    if (!relay) {
      await b.setViewportSize({ width: 390, height: 844 });
      expect((await sidebar.boundingBox())!.y).toBeGreaterThan((await stage.boundingBox())!.y);
      expect(await b.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
      await expect(b.getByRole('button', { name: '离开房间' })).toBeInViewport();
      await b.setViewportSize({ width: 1280, height: 720 });
      expect((await sidebar.boundingBox())!.x).toBeGreaterThan((await stage.boundingBox())!.x);
    }

    const panel = b.getByRole('region', { name: '测试甲' });
    const key = await panel.getAttribute('data-share-id');
    const video = b.getByTestId('remote-video');
    const quality = panel.getByRole('button', { name: /^画质 / });
    const track = await trackId(video);
    await expect(quality).toHaveText('流畅');
    await panel.getByRole('button', { name: '全屏', exact: true }).click();
    await expect.poll(() => b.evaluate(() => document.fullscreenElement?.getAttribute('aria-label'))).toBe('测试甲');
    await expect(quality).toHaveText('高清');
    await playing(video, 640);
    await panel.getByRole('button', { name: '退出全屏' }).click();
    await expect(quality).toHaveText('流畅');
    await playing(video, 320);
    await quality.click();
    await expect(quality).toHaveText('高清');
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
    await expect(b.getByRole('region', { name: '测试甲' }).getByRole('button', { name: '画质 测试甲：流畅' })).toBeEnabled();
    await playing(b.getByTestId('remote-video'), 320);
    await a.getByRole('button', { name: '停止共享' }).click();
    await expect(b.getByTestId('remote-video')).toHaveCount(0);
    await expect(a.getByRole('button', { name: '画质 测试乙：高清' })).toBeEnabled();
    const remaining = a.getByTestId('remote-video');
    await expect(remaining).toBeVisible();
    const before = await remaining.evaluate((video: HTMLVideoElement) => video.getVideoPlaybackQuality().totalVideoFrames);
    await expect.poll(() => remaining.evaluate((video: HTMLVideoElement) => video.getVideoPlaybackQuality().totalVideoFrames)).toBeGreaterThan(before);
    await a.evaluate(() => {
      const peer = (window as unknown as TestWindow).testPeerConnections.find((pc) => pc.connectionState === 'connected')!;
      Object.defineProperties(peer, { connectionState: { value: 'failed' }, iceConnectionState: { value: 'failed' } });
      peer.dispatchEvent(new Event('connectionstatechange'));
    });
    await expect(a.getByText('房间已连接')).toBeVisible();
    await a.getByRole('button', { name: '诊断 测试乙 的画面' }).click();
    const failedConnection = a.getByRole('dialog', { name: '连接诊断' }).getByRole('region', { name: '测试乙 的媒体连接' });
    await expect(failedConnection.getByText('ICE 连接失败', { exact: true })).toBeVisible();
    await expect(failedConnection.getByText(/^\d+ ms$/)).toHaveCount(0);
    await a.keyboard.press('Escape');
    await b.getByRole('button', { name: '离开房间' }).click();
    await expect(a.getByText('等待对方加入').first()).toBeVisible();
  } finally {
    await Promise.all([left.close(), right.close()]);
  }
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
    await Promise.all(main.map((video) => playing(video, 320)));
    const frames = await viewer.getByTestId('remote-video').evaluateAll((videos: HTMLVideoElement[]) => videos.map((video) => video.getVideoPlaybackQuality().totalVideoFrames));
    await expect.poll(() => viewer.getByTestId('remote-video').evaluateAll((videos: HTMLVideoElement[], before) =>
      videos.length === before.length && videos.every((video, index) => video.getVideoPlaybackQuality().totalVideoFrames >= before[index] + 6), frames)).toBe(true);
    const track = await trackId(main[0]);
    await viewer.getByRole('button', { name: '画质 成员1：流畅' }).click();
    await viewer.getByRole('button', { name: '画质 成员2：流畅' }).click();
    await Promise.all([playing(main[0], 1920), playing(main[1], 1920), playing(main[2], 320), playing(main[3], 320), playing(videoFor(otherViewer, 1), 320)]);
    await expect(viewer.getByText('已为我选择 2 路高清')).toBeVisible();
    await viewer.getByRole('button', { name: '主画面布局' }).click();
    await expect(viewer.getByTestId('remote-video')).toHaveCount(2);
    await expect(viewer.getByTestId('remote-thumbnail')).toHaveCount(4);
    await Promise.all([playing(main[0], 1920), playing(main[1], 1920)]);
    await viewer.getByRole('button', { name: '网格布局' }).click();
    expect(await trackId(main[0])).toBe(track);
    await viewer.getByRole('button', { name: '画质 成员1：高清' }).click();
    await playing(main[0], 320);
    await playing(main[1], 1920);
    expect(await trackId(main[0])).toBe(track);
    const excess = await page();
    await enter(excess, invite, '第九位');
    await expect(excess.getByText('房间已满（最多 8 人）。')).toBeVisible();
    await viewer.reload();
    await expect(viewer.getByText('在线 8/8')).toBeVisible();
    await viewer.getByRole('button', { name: '网格布局' }).click();
    await Promise.all(main.map((video) => playing(video, 320)));

    const extraPublisher = members[6];
    await extraPublisher.getByRole('button', { name: '共享屏幕' }).click();
    await expect(extraPublisher.getByText('当前已有 4 路标准共享')).toBeVisible();
    await extraPublisher.getByRole('button', { name: '继续并选择来源' }).click();
    await expect(viewer.getByText('共享画面 4/4 + 1 路超额')).toBeVisible();
    await expect(videoFor(viewer, 7)).toHaveCount(0);
    await viewer.getByRole('button', { name: '观看 成员7', exact: true }).click();
    await playing(videoFor(viewer, 7), 320);
    await expect(videoFor(otherViewer, 7)).toHaveCount(0);
    const extraPanel = viewer.getByRole('region', { name: '成员7' });
    const overflowId = await extraPanel.getAttribute('data-share-id');
    await host.getByRole('button', { name: '停止共享' }).click();
    await expect(viewer.getByText('共享画面 4/4', { exact: true })).toBeVisible();
    await playing(videoFor(otherViewer, 7), 320);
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
    await host.getByRole('button', { name: '画质 发布者2：流畅' }).click();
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
    await viewer.getByRole('button', { name: '画质 主画面：流畅' }).click();
    await playing(main.getByTestId('remote-video'), 640);
    await expectRelayPair(viewer);

    await writeFile(flag, 'drop RTP only\n');
    await expect(viewer.getByText('连接或设备负载偏高，正在优先保护已有画面。')).toBeVisible({ timeout: 18_000 });
    await viewer.getByRole('button', { name: '画质 第二画面：流畅' }).click();
    await expect(secondary.getByText('暂缓高清 · 继续播放缩略图')).toBeVisible({ timeout: 12_000 });
    const mainVideo = main.getByTestId('remote-video');
    await expect(mainVideo).toBeVisible();
    const frame = await mainVideo.evaluate((video: HTMLVideoElement) => video.getVideoPlaybackQuality().totalVideoFrames);
    await expect.poll(() => mainVideo.evaluate((video: HTMLVideoElement) => video.getVideoPlaybackQuality().totalVideoFrames), { timeout: 7_000 }).toBeGreaterThan(frame);
    await rm(flag, { force: true });
    await expect(secondary.getByText('高清档', { exact: true })).toBeVisible({ timeout: 34_000 });
    // The browser's own congestion controller may recover the full source size more slowly.
    await expect.poll(() => secondary.getByTestId('remote-video').evaluate((video: HTMLVideoElement) =>
      !video.paused && video.currentTime > 0 ? video.videoWidth : 0), { timeout: 15_000 }).toBeGreaterThan(320);
  } finally {
    await rm(flag, { force: true });
    await Promise.all(contexts.map((context) => context.close()));
  }
});
