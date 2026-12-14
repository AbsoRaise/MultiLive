import { useEffect, useId, useRef } from 'react';
import type { ReactNode } from 'react';

const icons = {
  logo: <><rect x="3" y="5" width="15" height="11" rx="2"/><path d="M7 19h12a2 2 0 0 0 2-2V9M6 8.5h5"/></>,
  monitor: <><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4"/></>,
  window: <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M7 6.5h.01m3 0h.01"/></>,
  browser: <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18m-13 5h8"/></>,
  share: <><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4m0-7V7m-3 3 3-3 3 3"/></>,
  people: <><circle cx="9" cy="8" r="3"/><path d="M3 20v-2a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v2m2-15a3 3 0 0 1 0 6m4 9v-2a4 4 0 0 0-3-4"/></>,
  userPlus: <><circle cx="9" cy="8" r="3"/><path d="M3 20v-2a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v2m4-14v6m-3-3h6"/></>,
  chat: <path d="M21 11.5a8 8 0 0 1-8 8H5l1.2-3A8 8 0 1 1 21 11.5ZM9 11.5h6"/>,
  grid: <><rect x="4" y="4" width="6" height="6" rx="1"/><rect x="14" y="4" width="6" height="6" rx="1"/><rect x="4" y="14" width="6" height="6" rx="1"/><rect x="14" y="14" width="6" height="6" rx="1"/></>,
  focus: <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M16 4v16m0-8h5"/></>,
  collapse: <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M16 4v16m-7-5-3-3 3-3"/></>,
  expand: <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M16 4v16m-7-10 3 3-3 3"/></>,
  more: <><circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/></>,
  lock: <><rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3m-4 4v3"/></>,
  unlock: <><rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 7.5-2m-3.5 9v3"/></>,
  signal: <path d="M4 18v2m5-6v6m5-10v10m5-16v16"/>,
  link: <><path d="m10 13 4-4m-5 7-1.5 1.5a3.5 3.5 0 0 1-5-5L7 8a3.5 3.5 0 0 1 5 0m0 3a3.5 3.5 0 0 0 5 0l4.5-4.5a3.5 3.5 0 0 0-5-5L15 3" transform="translate(0 2)"/></>,
  leave: <path d="M10 17v3H4V4h6v3m2 5h9m-4-4 4 4-4 4"/>,
  smile: <><circle cx="12" cy="12" r="9"/><path d="M8 14a4 4 0 0 0 8 0M9 9h.01M15 9h.01"/></>,
  send: <path d="m3 11 17-7-7 17-2-8-8-2Zm8 2 9-9"/>,
  fullscreen: <path d="M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5"/>,
  muted: <path d="M11 5 6 9H3v6h3l5 4V5Zm5 5 4 4m0-4-4 4"/>,
  volume: <path d="M11 5 6 9H3v6h3l5 4V5Zm4 4a4 4 0 0 1 0 6m2-8a7 7 0 0 1 0 10"/>,
  mic: <><rect x="9" y="3" width="6" height="12" rx="3"/><path d="M6 10v2a6 6 0 0 0 12 0v-2m-6 8v3m-3 0h6"/></>,
  qr: <><rect x="3" y="3" width="6" height="6" rx="1"/><rect x="15" y="3" width="6" height="6" rx="1"/><rect x="3" y="15" width="6" height="6" rx="1"/><path d="M15 15h2v2h4m-6 4h2m4-1v1"/></>,
  close: <path d="m6 6 12 12M18 6 6 18"/>,
  arrow: <path d="M5 12h14m-6-6 6 6-6 6"/>,
  check: <path d="m5 12 4 4L19 6"/>,
  stop: <rect x="6" y="6" width="12" height="12" rx="2"/>,
  swap: <path d="M4 8h15m-4-4 4 4-4 4m5 4H5m4-4-4 4 4 4"/>,
  alert: <><path d="M10.3 4.4 2.9 18a2 2 0 0 0 1.7 3h14.8a2 2 0 0 0 1.7-3L13.7 4.4a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4m0 4h.01"/></>,
  crown: <path d="m3 7 5 4 4-6 4 6 5-4-2 11H5L3 7Z"/>,
  camera: <><rect x="3" y="6" width="13" height="12" rx="2"/><path d="m16 10 5-3v10l-5-3"/></>,
  file: <><path d="M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V10Zm0 0v7h7"/><path d="m9 12 5 3-5 3Z"/></>,
  sliders: <><path d="M4 7h16M4 17h16"/><circle cx="8" cy="7" r="2" fill="var(--surface)"/><circle cx="16" cy="17" r="2" fill="var(--surface)"/></>,
  route: <><circle cx="5" cy="12" r="2"/><circle cx="19" cy="6" r="2"/><circle cx="19" cy="18" r="2"/><path d="M7 12h4m0 0V6h6m-6 6v6h6"/></>,
  relay: <><rect x="4" y="4" width="16" height="7" rx="2"/><rect x="4" y="13" width="16" height="7" rx="2"/><path d="M8 7.5h.01m0 9h.01m3-9h5m-5 9h5"/></>,
  refresh: <path d="M20 10a8 8 0 1 0-1 7m1-12v5h-5"/>,
  external: <path d="M13 4h7v7m0-7-9 9M10 5H6a2 2 0 0 0-2 2v11a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-4"/>,
};

export function Icon({ name, size = 18 }: { name: keyof typeof icons; size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{icons[name]}</svg>;
}

const avatarColors = ['violet', 'mint', 'sand', 'pink', 'blue'];

export function Avatar({ member }: { member: { id: string; name: string; color?: string } }) {
  const color = member.color ?? avatarColors[Number.parseInt(member.id.slice(0, 2), 16) % avatarColors.length] ?? 'violet';
  return <span className={`avatar ${color}`} aria-hidden="true">{Array.from(member.name)[0]?.toUpperCase()}</span>;
}

export function Brand() {
  return <div className="brand"><span className="brand-icon"><Icon name="logo" size={20}/></span><span>MultiLive</span></div>;
}

export function Modal({ title, children, onClose, icon = 'window', className }: {
  title: string; children: ReactNode; onClose: () => void; icon?: keyof typeof icons | false; className?: string;
}) {
  const titleId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);
  return <dialog ref={dialog} className={className ? `modal ${className}` : 'modal'} aria-labelledby={titleId} onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <button type="button" className="icon-button modal-close" aria-label="关闭弹窗" onClick={onClose}><Icon name="close"/></button>
    {icon && <span className="modal-icon"><Icon name={icon} size={23}/></span>}
    <h2 id={titleId}>{title}</h2>
    {children}
  </dialog>;
}
