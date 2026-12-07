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

test('a native share can grant control over its data channel and Escape stops input', async ({ page }) => {
  test.skip(process.env.PLAYWRIGHT_RELAY === '1', 'Synthetic host uses direct ICE for the control UI interaction.');
  const self = member('普通观众', false);
  const regular = member('普通共享者');
  const host = { ...member('模拟 Windows 主机'), nativeHost: true as const,
    remoteControl: { sourceId: randomUUID(), status: 'available' as const } };
  const session = { roomId: randomUUID(), memberId: self.id, sessionToken: 'a'.repeat(43), inviteToken: 'b'.repeat(43) };
  const source = { from: host.id, fromConnectionId: host.connectionId };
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
      } else if (message.type === 'signal' && message.to === host.id) {
        await page.evaluate(async (signal: Signal) => {
          const local = window as unknown as TestNative;
          if (signal.kind === 'candidate') {
            if (local.nativePeer.remoteDescription) await local.nativePeer.addIceCandidate(signal.candidate);
            else local.nativeCandidates.push(signal.candidate);
          } else {
            await local.nativePeer.setRemoteDescription(signal.description);
            for (const candidate of local.nativeCandidates.splice(0)) await local.nativePeer.addIceCandidate(candidate);
          }
        }, message.signal);
      } else if (message.type === 'subscribe' && message.to === host.id) {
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
  await expect.poll(() => request?.to).toBe(host.id);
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
