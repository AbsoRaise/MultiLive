import { defineConfig } from '@playwright/test';

const relay = process.env.PLAYWRIGHT_RELAY === '1';
const baseURL = `http://127.0.0.1:${relay ? process.env.PLAYWRIGHT_RELAY_PORT || '5173' : '5173'}`;

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: '**/*.pw.ts',
  timeout: 50_000,
  use: {
    baseURL,
    ...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}),
  },
  webServer: {
    command: relay ? 'node tests/turn/serve.mjs' : 'npm run dev',
    url: `${baseURL}/api/health`,
    reuseExistingServer: !process.env.CI,
    timeout: 35_000,
  },
});
