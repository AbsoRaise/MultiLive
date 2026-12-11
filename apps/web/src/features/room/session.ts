import type { Session } from '@multi-live/protocol';

const storageKey = 'multi-live/session';

export function readSession(): Session | null {
  try { return JSON.parse(sessionStorage.getItem(storageKey) ?? 'null') as Session | null; }
  catch { return null; }
}

export function forgetSession() {
  try { sessionStorage.removeItem(storageKey); } catch { /* Storage is optional. */ }
}

export function hasIncomingInvite() {
  return new URLSearchParams(location.hash.slice(1)).has('invite');
}

export function clearIncomingInvite() {
  history.replaceState(null, '', `${location.pathname}${location.search}`);
}

export function inviteLink({ roomId, inviteToken }: Session, publicOrigin = location.origin) {
  if (!inviteToken) return '';
  const url = new URL('/', publicOrigin);
  url.search = location.search;
  url.hash = `invite=${roomId}.${inviteToken}`;
  return url.href;
}

function parseInvite(address: string, publicOrigin?: string) {
  let url: URL;
  try { url = new URL(address.trim()); }
  catch { throw new Error('请粘贴完整的房间邀请链接。'); }
  if (url.origin !== location.origin && url.origin !== publicOrigin) throw new Error('请直接在浏览器中打开该邀请链接。');
  const invite = new URLSearchParams(url.hash.slice(1)).get('invite');
  const parts = invite?.match(/^([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.([A-Za-z0-9_-]{43})$/i);
  if (!parts) throw new Error('邀请链接不完整，请向房主索取新链接。');
  return { roomId: parts[1], inviteToken: parts[2], search: url.search };
}

export async function enterRoom(name: string, address?: string, publicOrigin?: string, ice?: { stunUrls: string[]; turnUrls: string[]; turnSecret?: string }): Promise<Session> {
  const invite = address === undefined ? null : parseInvite(address, publicOrigin);
  const response = await fetch(invite ? `/api/rooms/${invite.roomId}/join` : '/api/rooms', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(invite ? { name, inviteToken: invite.inviteToken } : { name, ...ice }),
  });
  const payload = await response.json().catch(() => null) as (Session & { message?: string }) | null;
  const session = payload as Session | null;
  if (!response.ok || !session) {
    if (response.status === 409) throw new Error('房间已满（最多 8 人）。');
    if (invite && [403, 404].includes(response.status)) throw new Error('邀请无效或房间已结束，请向房主索取新链接。');
    if (response.status === 400 && payload?.message) throw new Error(payload.message);
    throw new Error('房间服务暂不可用，请稍后重试。');
  }
  if (invite) history.replaceState(null, '', `${location.pathname}${invite.search}`);
  try { sessionStorage.setItem(storageKey, JSON.stringify(session)); } catch { /* In-memory session still works. */ }
  return session;
}
