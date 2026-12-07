import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';

const assets = new URL('../../apps/host/internal/panel/assets/', import.meta.url);

test('local management page shows the controller and separates the two stop actions', async ({ page }) => {
  const key = 'a'.repeat(43);
  const commands: string[] = [];
  for (const [path, file, contentType] of [
    ['/host-panel', 'index.html', 'text/html'],
    ['/panel.css', 'panel.css', 'text/css'],
    ['/panel.js', 'panel.js', 'application/javascript'],
  ]) await page.route(`**${path}`, (route) => readFile(new URL(file, assets)).then((body) => route.fulfill({ body, contentType })));

  await page.routeWebSocket('**/operator', (ws) => {
    ws.onMessage((data) => {
      const command = JSON.parse(String(data));
      commands.push(command.type);
      if (command.type === 'attach' && command.key === key) ws.send(JSON.stringify({ sharing: true, controller: '<b>测试观众</b>' }));
      if (command.type === 'stop-control') ws.send(JSON.stringify({ sharing: true }));
      if (command.type === 'stop-sharing') ws.close();
    });
  });
  await page.goto(`/host-panel#key=${key}`);
  await expect(page.getByRole('status')).toContainText('正在被远程控制');
  await expect(page.getByRole('status')).toContainText('<b>测试观众</b>');
  await expect(page).toHaveURL(/\/host-panel$/);
  const stopControl = page.getByRole('button', { name: '停止控制' });
  const stopSharing = page.getByRole('button', { name: '停止共享' });
  await stopControl.click();
  await expect(page.getByRole('status')).toContainText('正在共享主屏');
  await expect(stopControl).toBeDisabled();
  await expect(stopSharing).toBeEnabled();
  await stopSharing.click();
  await expect(page.getByRole('status')).toContainText('共享连接已关闭');
  expect(commands).toEqual(['attach', 'stop-control', 'stop-sharing']);
});
