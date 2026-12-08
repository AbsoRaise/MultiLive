import type { LocalAccess } from '@multi-live/protocol';

const storageKey = 'multi-live/local-access';
const failed = '本机主屏功能未授权。仍可正常使用房间，或从启动器重新打开页面。';

export type LocalOperatorAccess = LocalAccess & { origin: string };
export type LocalAccessState = { access?: LocalOperatorAccess; error?: string };

function isLoopback(url: URL) {
  return ['http:', 'https:'].includes(url.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

function parseAccess(value: unknown): LocalAccess | undefined {
  if (!value || typeof value !== 'object') return;
  const { accessToken, publicOrigin } = value as Partial<LocalAccess>;
  if (typeof accessToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(accessToken) || typeof publicOrigin !== 'string') return;
  try {
    const url = new URL(publicOrigin);
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== publicOrigin) return;
    return { accessToken, publicOrigin };
  } catch { return; }
}

export function localAccessToken(access: LocalOperatorAccess | undefined, httpOrigin: string) {
  if (!access || access.origin !== httpOrigin) return undefined;
  return isLoopback(new URL(httpOrigin)) ? access.accessToken : undefined;
}

export async function initializeLocalAccess(): Promise<LocalAccessState> {
  const page = new URL(location.href);
  const fragment = new URLSearchParams(page.hash.slice(1));
  const boot = fragment.get('local');
  if (boot !== null) {
    fragment.delete('local');
    const rest = fragment.toString();
    try { history.replaceState(null, '', `${page.pathname}${page.search}${rest ? `#${rest}` : ''}`); }
    catch { return { error: failed }; }
  }
  if (!isLoopback(page)) return boot === null ? {} : { error: failed };
  if (boot === null) {
    try {
      const stored = JSON.parse(sessionStorage.getItem(storageKey) ?? 'null');
      const access = stored?.origin === page.origin ? parseAccess(stored) : undefined;
      return access ? { access: { ...access, origin: page.origin } } : {};
    } catch { return {}; }
  }
  try { sessionStorage.removeItem(storageKey); } catch { /* Storage is optional. */ }
  try {
    if (!boot) return { error: failed };
    const response = await fetch('/api/local-access', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: boot }),
    });
    const details = response.ok ? parseAccess(await response.json()) : undefined;
    if (!details) return { error: failed };
    const access = { ...details, origin: page.origin };
    try { sessionStorage.setItem(storageKey, JSON.stringify(access)); } catch { /* In-memory access still works. */ }
    return { access };
  } catch { return { error: failed }; }
}
