import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { share, launch } = vi.hoisted(() => ({ share: vi.fn(), launch: vi.fn() }));
vi.mock('./public-share.ts', () => ({ runPublicShare: share }));
vi.mock('node:child_process', () => ({ spawn: launch }));
vi.mock('node:fs', () => ({ statSync: () => ({ isFile: () => true }) }));

const originalArgs = process.argv;
const originalExitCode = process.exitCode;
const origin = 'https://example.run.pinggy-free.link';

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  launch.mockReturnValue({ on: vi.fn(), unref: vi.fn() });
  share.mockImplementation(async ({ ready }: { ready: (origin: string, provider: string) => void }) => ready(origin, 'pinggy'));
});

afterEach(() => {
  process.argv = originalArgs;
  process.exitCode = originalExitCode;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it.each([false, true])('uses the default tunnel with no provider option, no-open: %s', async (noOpen) => {
  process.argv = ['node', 'share-cli.ts', ...(noOpen ? ['--no-open'] : [])];
  await import('./share-cli.ts');
  expect(share).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(share.mock.calls[0][0]).not.toHaveProperty('providers');
  expect(share.mock.calls[0][0].provider).toBe('tunl');
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining(`临时公网入口：${origin}`));
  expect(launch).toHaveBeenCalledTimes(noOpen ? 0 : 1);
});

it('opts into tunl.online and reports the provider that passed the probes', async () => {
  const trialOrigin = 'https://example.tunl.online';
  share.mockImplementation(async ({ ready }) => ready(trialOrigin, 'tunl'));
  process.argv = ['node', 'share-cli.ts', '--provider', 'tunl', '--no-open'];
  await import('./share-cli.ts');
  expect(share).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ provider: 'tunl', fallback: expect.any(Function) }));
  expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('请勿用于敏感房间'));
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining(`临时公网入口：${trialOrigin}`));
  expect(console.log).not.toHaveBeenCalledWith(expect.stringContaining('60 分钟'));
  expect(launch).not.toHaveBeenCalled();
});

it('passes the configured TURN URLs and secret to temporary sharing', async () => {
  vi.stubEnv('TURN_URLS', 'turn:turn.example.org:3478, turns:turn.example.org:5349');
  vi.stubEnv('TURN_SECRET', 'test-only-turn-secret');
  process.argv = ['node', 'share-cli.ts', '--no-open'];
  await import('./share-cli.ts');
  expect(share).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    turnUrls: 'turn:turn.example.org:3478, turns:turn.example.org:5349',
    turnSecret: 'test-only-turn-secret',
  }));
});

it('allows Pinggy directly and prints its expiration reminder', async () => {
  share.mockImplementation(async ({ warning }: { warning: (minutes: number) => void }) => warning(5));
  process.argv = ['node', 'share-cli.ts', '--provider', 'pinggy', '--no-open'];
  await import('./share-cli.ts');
  expect(share).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ provider: 'pinggy' }));
  expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Pinggy'));
  expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('约 5 分钟'));
  expect(launch).not.toHaveBeenCalled();
});

it('rejects the removed provider flag without starting a tunnel', async () => {
  process.argv = ['node', 'share-cli.ts', '--provider', 'cloudflare'];
  try {
    await import('./share-cli.ts');
    expect(process.exitCode).toBe(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('用法'));
    expect(share).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  } finally { process.exitCode = originalExitCode; }
});
