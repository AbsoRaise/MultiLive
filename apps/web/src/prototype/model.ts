export type Source = 'window' | 'monitor' | 'browser' | 'camera' | 'file';
export type Art = 'valley' | 'code' | 'design' | 'orbit';
export type Member = { id: string; name: string; color: string };
export type Share = {
  id: string; memberId: string; title: string; source: Source | null; customTitle?: string;
  art: Art; tier: 'standard' | 'overflow'; audio: boolean;
};
export type Message = { id: string; author: Member; body: string; time: string };
export type DemoRoom = {
  id: string; title: string; owner: string; locked: boolean; closed: boolean; demo: boolean;
  members: Member[]; shares: Share[];
};
export type Session = { roomId: string; memberId: string };
export type Preferences = { layout: 'focus' | 'grid'; motion: boolean; shareAudio: boolean };

export const maxMembers = 8;
export const standardCapacity = 4;
export const sourceNames = { window: '应用窗口', monitor: '整个屏幕', browser: '浏览器标签页', camera: '摄像头', file: '本地视频' };
export const iconsBySource = { window: 'window', monitor: 'monitor', browser: 'browser', camera: 'camera', file: 'file' } as const;
const colors = ['violet', 'mint', 'sand', 'pink', 'blue'];

const sampleMembers: Member[] = [
  { id: 'lin', name: '林屿', color: 'violet' },
  { id: 'zhou', name: '周周', color: 'mint' },
  { id: 'wu', name: '小吴', color: 'sand' },
  { id: 'chen', name: '阿辰', color: 'blue' },
  { id: 'nan', name: '楠楠', color: 'pink' },
];
const sampleShares: Share[] = [
  { id: 'valley', memberId: 'lin', title: '山间日落', source: 'monitor', art: 'valley', tier: 'standard', audio: true },
  { id: 'code', memberId: 'zhou', title: 'analysis.ts — Visual Studio Code', source: 'window', art: 'code', tier: 'standard', audio: false },
  { id: 'design', memberId: 'wu', title: 'Design Board', source: 'window', art: 'design', tier: 'standard', audio: false },
  { id: 'orbit', memberId: 'chen', title: '轨道实验室', source: 'browser', art: 'orbit', tier: 'standard', audio: false },
];
export const sampleMessages: Message[] = [
  { id: 'a', author: sampleMembers[0], time: '20:14', body: '我把日落的那段打开了，大家可以先看这块。' },
  { id: 'b', author: sampleMembers[1], time: '20:15', body: '收到！我的窗口也开好了。' },
  { id: 'c', author: sampleMembers[4], time: '20:16', body: '这个日落好漂亮 🌄' },
];

const roomPrefix = 'multi-live/prototype/room/';
export const roomKey = (id: string) => `${roomPrefix}${id}`;
export const roomCode = (id: string) => id.slice(0, 6).toUpperCase();
const sessionKey = 'multi-live/prototype/session';
const preferencesKey = 'multi-live/prototype/preferences';

export function readPreferences(): Preferences {
  const defaults: Preferences = { layout: 'focus', motion: true, shareAudio: false };
  try { return { ...defaults, ...JSON.parse(localStorage.getItem(preferencesKey) ?? '{}') }; }
  catch { return defaults; }
}

export function savePreferences(preferences: Preferences) {
  try { localStorage.setItem(preferencesKey, JSON.stringify(preferences)); } catch { /* Preferences still apply in this tab. */ }
}

export function readRoom(id: string): DemoRoom | null {
  try {
    const room = JSON.parse(localStorage.getItem(roomKey(id)) ?? 'null') as DemoRoom | null;
    if (!room?.demo) return room;
    return {
      ...room,
      shares: room.shares.map((share) => {
        const sample = sampleShares.find((item) => item.id === share.id && item.memberId === share.memberId);
        return sample ? { ...share, title: sample.title } : share;
      }),
    };
  }
  catch { return null; }
}

export function findRoom(address: string): DemoRoom | null {
  const value = address.trim();
  try {
    if (/^[a-f\d]{6}$/i.test(value)) {
      const prefix = roomKey(value.toLowerCase());
      for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index);
        if (key?.startsWith(prefix)) return readRoom(key.slice(roomPrefix.length));
      }
      return null;
    }
    const url = new URL(value);
    const id = new URLSearchParams(url.hash.slice(1)).get('invite');
    return url.origin === location.origin && url.pathname === location.pathname && id ? readRoom(id) : null;
  } catch { return null; }
}

export function saveRoom(room: DemoRoom) {
  try { localStorage.setItem(roomKey(room.id), JSON.stringify(room)); } catch { /* Single-tab mode. */ }
}

export function readSession(): Session | null {
  try { return JSON.parse(sessionStorage.getItem(sessionKey) ?? 'null') as Session | null; }
  catch { return null; }
}

export function saveSession(session: Session | null) {
  try {
    if (session) sessionStorage.setItem(sessionKey, JSON.stringify(session));
    else sessionStorage.removeItem(sessionKey);
  } catch { /* Session storage is optional. */ }
}

export function createMember(name: string, index: number): Member {
  return { id: crypto.randomUUID(), name, color: colors[index % colors.length] };
}

export function createRoom(owner: Member, demo: boolean): DemoRoom {
  let id = crypto.randomUUID();
  while (findRoom(roomCode(id))) id = crypto.randomUUID();
  return {
    id, title: demo ? '周末共享间' : '我的共享房间', owner: owner.id,
    locked: false, closed: false, demo,
    members: demo ? [owner, ...sampleMembers] : [owner],
    shares: demo ? sampleShares : [],
  };
}

export function removeShares(room: DemoRoom, memberId: string): DemoRoom {
  let slots = standardCapacity - room.shares.filter((share) => share.memberId !== memberId && share.tier === 'standard').length;
  const shares = room.shares.filter((share) => share.memberId !== memberId).map((share) => {
    if (share.tier === 'standard' || slots <= 0) return share;
    slots--;
    return { ...share, tier: 'standard' as const };
  });
  return { ...room, shares };
}

export function removeMember(room: DemoRoom, id: string): DemoRoom {
  const next = removeShares(room, id);
  return { ...next, members: next.members.filter((member) => member.id !== id) };
}

export function makeMessage(author: Member, body: string): Message {
  const time = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
  return { id: crypto.randomUUID(), author, body, time };
}
