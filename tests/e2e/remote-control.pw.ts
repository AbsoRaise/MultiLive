import { test, expect } from '@playwright/test';
import type { WebSocketRoute } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { REMOTE_INPUT_CHANNEL } from '@multi-live/protocol';
import type { ClientMessage, Member, Signal } from '@multi-live/protocol';

type TestNative = Window & { nativePeer: RTCPeerConnection; nativeChannel: RTCDataChannel;
  inputPackets: Array<{ type: string; code?: string; down?: boolean; seq?: number }>;
  nativeCandidates: RTCIceCandidateInit[] };

function member(name: string, sharing = true): Member {
  return { id: randomUUID(), connectionId: randomUUID(), name, online: true,
    sharing, shareId: sharing ? randomUUID() : null, shareTier: sharing ? 'standard' : null, shareOrder: sharing ? 1 : null };
}

test('a managed native share grants control on its own data channel and Escape stops input', async ({ page }) => {
  test.skip(process.env.PLAYWRIGHT_RELAY === '1', 'Synthetic host uses direct ICE for the control UI interaction.');
  const self = member('普通观众', false);
  const regular = member('普通共享者');
  const host = { ...member('主屏共享者'), nativeHost: true as const, nativeConnectionId: randomUUID(),
    remoteControl: { sourceId: randomUUID(), status: 'available' as const } };
  const session = { roomId: randomUUID(), memberId: self.id, sessionToken: 'a'.repeat(43), inviteToken: 'b'.repeat(43) };
  const source = { from: host.id, fromConnectionId: host.nativeConnectionId };
  let socket: WebSocketRoute | undefined;
  let request: Extract<ClientMessage, { type: 'control_request' }> | undefined;
  let cancelled: string | undefined;
  await page.route('**/api/rooms', (route) => route.fulfill({ status: 201, json: session }));
  await page.routeWebSocket('**/api/signal', (ws) => {
    ws.onMessage(async (data) => {
      const message = JSON.parse(data.toString()) as ClientMessage;
      if (message.type === 'hello') {
        ws.send(JSON.stringify({ type: 'welcome', version: 1, members: [self, host, regular], iceServers: [] }));
        socket = ws;
      } else if (message.type === 'signal' && message.to === host.id && message.toConnectionId === host.nativeConnectionId) {
        await page.evaluate(async (signal: Signal) => {
          const local = window as unknown as TestNative;
          if (signal.kind === 'candidate') {
            if (local.nativePeer.remoteDescription) await local.nativePeer.addIceCandidate(signal.candidate);
            else local.nativeCandidates.push(signal.candidate);
          } else if (signal.kind === 'description') {
            await local.nativePeer.setRemoteDescription(signal.description);
            for (const candidate of local.nativeCandidates.splice(0)) await local.nativePeer.addIceCandidate(candidate);
          }
        }, message.signal);
      } else if (message.type === 'subscribe' && message.to === host.id && message.toConnectionId === host.nativeConnectionId) {
        ws.send(JSON.stringify({ type: 'subscription', ...source, shareId: message.shareId,
          requestId: message.requestId, quality: message.quality === 'off' ? 'off' : 'hd-low' }));
      } else if (message.type === 'control_request') request = message;
      else if (message.type === 'control_cancel') cancelled = message.requestId;
    });
  });
  await page.goto('/');
  const offer = await page.evaluate(async (label) => {
    const local = window as unknown as TestNative;
    local.nativePeer = new RTCPeerConnection();
    local.nativeCandidates = [];
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 360;
    const context = canvas.getContext('2d')!;
    let frame = 0;
    const paint = () => {
      context.fillStyle = '#285b91';
      context.fillRect(0, 0, 640, 360);
      context.fillStyle = '#fff';
      context.fillRect(++frame % 600, 20, 30, 30);
    };
    paint();
    setInterval(paint, 65);
    const track = canvas.captureStream(15).getVideoTracks()[0];
    local.nativePeer.addTransceiver(track, { direction: 'sendonly' });
    local.nativeChannel = local.nativePeer.createDataChannel(label);
    local.inputPackets = [];
    local.nativeChannel.addEventListener('message', ({ data }) => local.inputPackets.push(JSON.parse(data)));
    await local.nativePeer.setLocalDescription(await local.nativePeer.createOffer());
    if (local.nativePeer.iceGatheringState !== 'complete') {
      await new Promise<void>((resolve) => {
        local.nativePeer.addEventListener('icegatheringstatechange', () => {
          if (local.nativePeer.iceGatheringState === 'complete') resolve();
        });
      });
    }
    return local.nativePeer.localDescription!.toJSON();
  }, REMOTE_INPUT_CHANNEL);
  await page.getByLabel('昵称').fill(self.name);
  await page.getByRole('button', { name: '创建房间' }).click();
  await expect.poll(() => Boolean(socket)).toBe(true);
  socket!.send(JSON.stringify({ type: 'signal', ...source, signal: { kind: 'description', description: offer } }));
  const requestButton = page.getByRole('button', { name: '请求控制' });
  await expect(requestButton).toBeEnabled({ timeout: 15_000 });
  await expect(requestButton).toHaveCount(1);
  await requestButton.click();
  await expect(page.getByRole('button', { name: '取消控制请求' })).toBeVisible();
  await expect.poll(() => request?.toConnectionId).toBe(host.nativeConnectionId);
  expect(request?.to).toBe(host.id);
  socket!.send(JSON.stringify({ type: 'control_result', ...source, shareId: request!.shareId,
    sourceId: request!.sourceId, requestId: request!.requestId, status: 'allowed' }));
  await expect(page.getByText('已同意，等待输入授权')).toBeVisible();
  await expect(page.getByLabel('远程操作区域')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as TestNative).inputPackets)).toHaveLength(0);

  const grant = randomUUID();
  await page.evaluate((packet) => (window as unknown as TestNative).nativeChannel.send(JSON.stringify(packet)),
    { type: 'grant', requestId: request!.requestId, grant });
  await expect(page.getByLabel('远程操作区域')).toBeFocused();
  await page.keyboard.press('KeyA');
  await expect.poll(() => page.evaluate(() => (window as unknown as TestNative).inputPackets
    .filter(({ type }) => type === 'key').map(({ code, down }) => [code, down]))).toEqual([['KeyA', true], ['KeyA', false]]);
  await page.getByLabel('远程操作区域').click();
  await expect.poll(() => page.evaluate(() => (window as unknown as TestNative).inputPackets
    .filter(({ type }) => type === 'button').map(({ down }) => down))).toEqual([true, false]);
  await page.keyboard.press('Escape');
  await expect(page.getByLabel('远程操作区域')).toHaveCount(0);
  await expect.poll(() => cancelled).toBe(request!.requestId);
  await expect(requestButton).toBeEnabled();
});

test('a loopback operator explicitly starts and manages native sharing without adding a room member', async ({ page }) => {
  const owner = member('本机用户', false);
  const viewer = member('访客', false);
  const published = { ...owner, sharing: true, shareId: randomUUID(), shareTier: 'standard', shareOrder: 1,
    nativeHost: true, nativeConnectionId: randomUUID() };
  const session = { roomId: randomUUID(), memberId: owner.id, sessionToken: 'a'.repeat(43), inviteToken: 'b'.repeat(43) };
  const messages: ClientMessage[] = [];
  const accessToken = 'c'.repeat(43);
  const token = 'd'.repeat(43);
  const publicOrigin = 'https://visitors.example';
  const refused = randomUUID();
  const accepted = randomUUID();
  let socket: WebSocketRoute | undefined;
  await page.addInitScript(() => {
    Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', { value: async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 320;
      canvas.height = 200;
      return canvas.captureStream(1);
    } });
  });
  await page.route('**/api/local-access', async (route) => {
    expect(route.request().method()).toBe('POST');
    expect(route.request().postDataJSON()).toEqual({ token });
    await route.fulfill({ json: { accessToken, publicOrigin } });
  });
  await page.route('**/api/rooms', (route) => route.fulfill({ status: 201, json: session }));
  await page.routeWebSocket('**/api/signal', (ws) => {
    socket = ws;
    ws.onMessage((data) => {
      const message = JSON.parse(data.toString()) as ClientMessage;
      messages.push(message);
      switch (message.type) {
        case 'hello':
          ws.send(JSON.stringify({ type: 'welcome', version: 1, members: [owner, viewer], iceServers: [], nativeAvailable: true }));
          break;
        case 'native_start': ws.send(JSON.stringify({ type: 'native_status', phase: 'starting' })); break;
        case 'native_stop_control': ws.send(JSON.stringify({ type: 'native_status', phase: 'sharing' })); break;
        case 'native_stop': ws.send(JSON.stringify({ type: 'native_status', phase: 'idle' })); break;
        case 'native_decision': ws.send(JSON.stringify({ type: 'native_status', phase: 'sharing',
          controller: message.approved ? viewer.name : undefined })); break;
        case 'sharing':
          if (message.sharing) ws.send(JSON.stringify({ type: 'members', version: 4, members: [
            { ...owner, sharing: true, shareId: randomUUID(), shareTier: 'standard', shareOrder: 2 }, viewer,
          ] }));
          break;
      }
    });
  });

  await page.goto(`/#local=${token}`);
  await expect(page).not.toHaveURL(/#local=/);
  await page.getByLabel('昵称').fill(owner.name);
  await page.getByRole('button', { name: '创建房间' }).click();
  await expect(page.getByText('在线 2/8')).toBeVisible();
  expect(messages).toEqual([expect.objectContaining({ type: 'hello', localAccess: accessToken })]);
  await page.getByRole('button', { name: /打开邀请/ }).click();
  await expect(page.getByRole('textbox', { name: '邀请链接' })).toHaveValue(`${publicOrigin}/#invite=${session.roomId}.${session.inviteToken}`);
  await page.keyboard.press('Escape');

  await page.getByRole('button', { name: '共享屏幕' }).click();
  const picker = page.getByRole('dialog', { name: '选择共享来源' });
  await expect(picker.getByRole('button', { name: '浏览器共享（仅观看）' })).toBeEnabled();
  expect(messages.map(({ type }) => type)).toEqual(['hello']);
  await picker.getByRole('button', { name: '本机主屏（可申请远控）' }).click();
  await expect(page.getByText('正在启动本机主屏…')).toBeVisible();
  socket!.send(JSON.stringify({ type: 'members', version: 2, members: [published, viewer] }));
  socket!.send(JSON.stringify({ type: 'native_status', phase: 'sharing', request: { requestId: refused, name: viewer.name } }));
  const operator = page.getByRole('region', { name: '本机主屏共享状态' });
  await expect(operator.getByText('访客 请求远程控制。', { exact: false })).toBeVisible();
  await expect(page.getByText('在线 2/8')).toBeVisible();
  await expect(page.getByTestId('local-video')).toHaveCount(0);
  await expect(page.getByTestId('remote-video')).toHaveCount(0);
  await operator.getByRole('button', { name: '拒绝' }).click();
  await expect.poll(() => messages.at(-1)).toEqual({ type: 'native_decision', requestId: refused, approved: false });
  await expect(operator.getByRole('button', { name: '拒绝' })).toHaveCount(0);
  socket!.send(JSON.stringify({ type: 'native_status', phase: 'sharing', request: { requestId: accepted, name: viewer.name } }));
  await operator.getByRole('button', { name: '允许' }).click();
  await expect(operator.getByText('访客 正在远程控制。', { exact: false })).toBeVisible();
  expect(messages.at(-1)).toEqual({ type: 'native_decision', requestId: accepted, approved: true });
  await operator.getByRole('button', { name: '停止控制' }).click();
  await expect(operator.getByRole('button', { name: '停止控制' })).toHaveCount(0);
  expect(messages.at(-1)).toEqual({ type: 'native_stop_control' });

  await page.getByRole('button', { name: '切换来源' }).click();
  await picker.getByRole('button', { name: '停止本机共享以切换' }).click();
  await expect(picker.getByText('正在等待本机主屏停止…')).toBeVisible();
  await expect(picker.getByRole('button', { name: '浏览器共享（仅观看）' })).toHaveCount(0);
  expect(messages.at(-1)).toEqual({ type: 'native_stop' });
  socket!.send(JSON.stringify({ type: 'members', version: 3, members: [owner, viewer] }));
  await picker.getByRole('button', { name: '浏览器共享（仅观看）' }).click();
  await expect(page.getByTestId('local-video')).toHaveCount(1);
  expect(messages.some((message) => message.type === 'sharing' && message.sharing)).toBe(true);
  await expect(operator).toHaveCount(0);
});

test('administrator sharing requires explicit local confirmation and shows its actual mode', async ({ page }) => {
  const owner = member('本机用户', false);
  const viewer = member('访客', false);
  const session = { roomId: randomUUID(), memberId: owner.id, sessionToken: 'a'.repeat(43), inviteToken: 'b'.repeat(43) };
  const messages: ClientMessage[] = [];
  const confirmations = [randomUUID(), randomUUID()];
  const requestId = randomUUID();
  await page.route('**/api/local-access', (route) => route.fulfill({ json: { accessToken: 'c'.repeat(43), publicOrigin: 'https://visitors.example' } }));
  await page.route('**/api/rooms', (route) => route.fulfill({ status: 201, json: session }));
  await page.routeWebSocket('**/api/signal', (ws) => {
    const status = (message: object) => ws.send(JSON.stringify({ type: 'native_status', ...message }));
    ws.onMessage((data) => {
      const message = JSON.parse(data.toString()) as ClientMessage;
      messages.push(message);
      if (message.type === 'hello') {
        ws.send(JSON.stringify({ type: 'welcome', version: 1, members: [owner, viewer], iceServers: [], nativeAvailable: true }));
      } else if (message.type === 'native_start') {
        if (!message.adminFallbackId) status({ phase: 'idle', adminFallbackId: confirmations.shift() });
        else status({ phase: 'sharing', administrator: true, request: { requestId, name: viewer.name } });
      } else if (message.type === 'native_stop') status({ phase: 'idle' });
    });
  });
  await page.goto(`/#local=${'d'.repeat(43)}`);
  await page.getByLabel('昵称').fill(owner.name);
  await page.getByRole('button', { name: '创建房间' }).click();
  const choosePrimary = async () => {
    await page.getByRole('button', { name: '共享屏幕' }).click();
    await page.getByRole('button', { name: '本机主屏（可申请远控）' }).click();
  };
  await choosePrimary();
  const confirm = page.getByRole('dialog', { name: '以管理员权限共享主屏？' });
  await expect(confirm).toBeVisible();
  await expect(confirm.getByRole('button', { name: '关闭弹窗' })).toBeFocused();
  expect(messages.filter(({ type }) => type === 'native_start')).toEqual([{ type: 'native_start' }]);
  await page.keyboard.press('Escape');
  await expect(confirm).toHaveCount(0);
  await expect.poll(() => messages.at(-1)).toEqual({ type: 'native_stop' });

  const id = confirmations[0];
  await choosePrimary();
  await confirm.getByRole('button', { name: '确认使用管理员权限' }).click();
  await expect(confirm).toHaveCount(0);
  const operator = page.getByRole('region', { name: '本机主屏共享状态' });
  await expect(operator.getByText('管理员权限', { exact: true })).toBeVisible();
  await expect(operator.getByRole('button', { name: '允许' })).toBeVisible();
  expect(messages.filter(({ type }) => type === 'native_start')).toEqual([
    { type: 'native_start' }, { type: 'native_start' }, { type: 'native_start', adminFallbackId: id },
  ]);
  expect(messages.some(({ type }) => type === 'native_decision')).toBe(false);
  await operator.getByRole('button', { name: '允许' }).click();
  await expect.poll(() => messages.at(-1)).toEqual({ type: 'native_decision', requestId, approved: true });
  await operator.getByRole('button', { name: '停止共享' }).click();
  await expect(operator).toHaveCount(0);
});
