import { afterEach, describe, expect, it, vi } from 'vitest';
import { initializeLocalAccess, localAccessToken } from './local-access';
import { inviteLink } from './session';

const accessToken = 'a'.repeat(43);
const publicOrigin = 'https://visitors.example';

function fixture(url: string) {
  const href = new URL(url);
  const values = new Map<string, string>();
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ accessToken, publicOrigin })));
  const replace = vi.fn((_state, _title, next: string) => { href.href = new URL(next, href).href; });
  vi.stubGlobal('location', href);
  vi.stubGlobal('history', { replaceState: replace });
  vi.stubGlobal('sessionStorage', { setItem: (key: string, value: string) => values.set(key, value),
    getItem: (key: string) => values.get(key), removeItem: (key: string) => values.delete(key) });
  vi.stubGlobal('fetch', fetcher);
  return { values, fetcher, replace };
}

afterEach(() => vi.unstubAllGlobals());

describe('loopback operator access', () => {
  it('strips the boot fragment synchronously and exchanges it once before using local access', async () => {
    const { fetcher, replace } = fixture('http://127.0.0.1:5173/?ice=relay#local=once&invite=original');
    const loading = initializeLocalAccess();
    expect(location.hash).toBe('#invite=original');
    expect(replace.mock.invocationCallOrder[0]).toBeLessThan(fetcher.mock.invocationCallOrder[0]);
    expect(fetcher).toHaveBeenCalledWith('/api/local-access', expect.objectContaining({ method: 'POST', redirect: 'error', body: '{"token":"once"}' }));
    const { access } = await loading;
    expect(localAccessToken(access, location.origin)).toBe(accessToken);
    expect(localAccessToken(access, 'http://127.0.0.1:5174')).toBeUndefined();
    expect(await initializeLocalAccess()).toEqual({ access });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(inviteLink({ roomId: 'room', sessionToken: 'session', memberId: 'self', inviteToken: 'invite' }, access?.publicOrigin))
      .toBe(`${publicOrigin}/?ice=relay#invite=room.invite`);
  });

  it('never reads or exchanges operator access on a public site', async () => {
    const { fetcher } = fixture(`${publicOrigin}/#local=once`);
    vi.stubGlobal('sessionStorage', { getItem: vi.fn(() => { throw new Error('private storage'); }) });
    expect((await initializeLocalAccess()).access).toBeUndefined();
    expect(location.hash).toBe('');
    expect(fetcher).not.toHaveBeenCalled();
    expect(sessionStorage.getItem).not.toHaveBeenCalled();
  });

  it('drops stale access when a new boot token cannot be exchanged and keeps the page usable', async () => {
    const { values, fetcher } = fixture('http://localhost:5173/#local=first');
    expect((await initializeLocalAccess()).access).toBeDefined();
    location.hash = '#local=expired';
    fetcher.mockResolvedValueOnce(new Response('', { status: 403 }));
    const state = await initializeLocalAccess();
    expect(state.access).toBeUndefined();
    expect(state.error).toContain('仍可');
    expect(values.size).toBe(0);
  });
});
