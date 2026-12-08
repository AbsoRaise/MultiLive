import { execFile, spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';
import { readConfig } from '../../apps/server/src/config.ts';
import { localOperator } from '../../apps/server/src/local-operator.ts';
import { buildServer } from '../../apps/server/src/server.ts';
import type { ManagedHostRoom } from '../../apps/server/src/remote-share.ts';

test.skip(process.env.PLAYWRIGHT_NATIVE !== '1', 'Requires a Go compiler and the production web build');

const webDist = fileURLToPath(new URL('../../apps/web/dist/', import.meta.url));

type RecordedInput = {
  type: 'input' | 'release';
  input: { type: string; code?: string; down?: boolean };
};

async function fixtureHost(executable: string, room: ManagedHostRoom, received: RecordedInput[]) {
  if (room.signal.aborted) return;
  const child = spawn(executable, ['-test.run=^TestAttachedHostProcess$'], {
    stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true,
    env: { ...process.env, MULTILIVE_TEST_ATTACHED_HOST: '1' },
  });
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    child.stdin.end();
    killTimer = setTimeout(() => child.kill(), 3_000);
  };
  const lines = createInterface({ input: child.stdout });
  room.signal.addEventListener('abort', stop, { once: true });
  try {
    await new Promise<void>((resolve, reject) => {
      const diagnostics: string[] = [];
      child.on('error', reject);
      child.stdin.on('error', reject);
      child.once('close', (code) => {
        if (code === 0 || room.signal.aborted) resolve();
        else reject(new Error(`Go fixture exited with code ${code}\n${diagnostics.join('\n')}`));
      });
      lines.on('line', (line) => {
        if (line === 'ready') room.ready();
        else if (line.startsWith('{')) received.push(JSON.parse(line) as RecordedInput);
        else diagnostics.push(line);
      });
      child.stdin.write(`${JSON.stringify({ origin: room.signalOrigin, attached: room.attached,
        roomId: room.session.roomId, memberId: room.session.memberId, sessionToken: room.session.sessionToken })}\n`);
    });
  } finally {
    room.signal.removeEventListener('abort', stop);
    clearTimeout(killTimer);
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }
}

test('one room member shares and grants browser input through the Go Host', async ({ browser, page }, info) => {
  test.setTimeout(120_000);
  const executable = info.outputPath(process.platform === 'win32' ? 'native-host-test.exe' : 'native-host-test');
  await mkdir(dirname(executable), { recursive: true });
  await promisify(execFile)('go', ['-C', 'apps/host', 'test', '-c', '-o', executable, './internal/session'], { timeout: 75_000 });

  const received: RecordedInput[] = [];
  let guestOrigin = '';
  let run: Promise<void> | undefined;
  const operator = localOperator((room) => run = fixtureHost(executable, room, received), () => guestOrigin);
  const { app } = await buildServer(readConfig({ REMOTE_CONTROL: '1' }, false), webDist, undefined, operator.config);
  const visitor = await browser.newContext();
  try {
    guestOrigin = await app.listen({ host: '127.0.0.1', port: 0 });
    await operator.listen(app.server);
    await page.goto(operator.entryURL());
    await page.getByLabel('昵称').fill('主屏分享者');
    await page.getByRole('button', { name: '创建房间' }).click();
    await expect(page.getByText('房间已连接', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: /打开邀请/ }).click();
    const invitation = await page.getByRole('textbox', { name: '邀请链接' }).inputValue();
    expect(invitation).toMatch(`${guestOrigin}/#invite=`);
    await page.keyboard.press('Escape');

    const guest = await visitor.newPage();
    await guest.goto(invitation);
    await guest.getByLabel('昵称').fill('协助访客');
    await guest.getByRole('button', { name: '加入房间' }).click();
    await expect(guest.getByText('房间已连接', { exact: true })).toBeVisible();
    const request = guest.getByRole('button', { name: '请求控制' });
    await expect(request).toHaveCount(0);
    expect(run).toBeUndefined();

    await page.getByRole('button', { name: '共享屏幕' }).click();
    await page.getByRole('button', { name: '本机主屏（可申请远控）' }).click();
    const controls = page.getByRole('region', { name: '本机主屏共享状态' });
    await expect(controls.getByText('正在共享本机主屏', { exact: true })).toBeVisible({ timeout: 25_000 });
    await guest.getByRole('tab', { name: /^成员/ }).click();
    const members = guest.getByRole('list', { name: '在线成员' });
    await expect(members.getByRole('listitem')).toHaveCount(2);
    await expect(members.getByText('主屏分享者', { exact: true })).toBeVisible();
    await expect(request).toBeEnabled({ timeout: 20_000 });
    await request.click();
    await expect(controls.getByText('协助访客 请求远程控制。', { exact: false })).toBeVisible();
    await expect(guest.getByLabel('远程操作区域')).toHaveCount(0);
    expect(received).toHaveLength(0);
    await controls.getByRole('button', { name: '允许' }).click();

    const input = guest.getByLabel('远程操作区域');
    await expect(input).toBeFocused();
    await guest.keyboard.press('KeyA');
    await input.click();
    await expect.poll(() => received.filter(({ type, input }) => type === 'input' && input.code === 'KeyA')
      .map(({ input }) => input.down)).toEqual([true, false]);
    await expect.poll(() => received.filter(({ type, input }) => type === 'input' && input.type === 'button')
      .map(({ input }) => input.down)).toEqual([true, false]);

    await controls.getByRole('button', { name: '停止控制' }).click();
    await expect(input).toHaveCount(0);
    await expect(request).toBeEnabled();
    await page.getByRole('button', { name: '停止共享', exact: true }).click();
    await expect(request).toHaveCount(0);
    await run;
    await expect(guest.getByText('房间已连接', { exact: true })).toBeVisible();
  } finally {
    await visitor.close();
    for (const socket of app.websocketServer.clients) socket.terminate();
    const closing = app.close();
    app.server.closeAllConnections();
    await Promise.all([closing, operator.close(), run]);
  }
});
