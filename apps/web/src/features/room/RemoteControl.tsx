import { useEffect, useRef } from 'react';
import type { PointerEvent, RefObject } from 'react';
import { controlPoint, isControlKey, scrollSteps } from '../../remote-control';
import type { Point, RemoteInput } from '../../remote-control';
import type { RemoteShare, Room } from '../../room';

type Props = { share: RemoteShare; room: Room };

export function RemoteControlButton({ share, room }: Props) {
  const { member, shareId, controlReady, controlPhase } = share;
  const state = member.remoteControl?.status;
  useEffect(() => () => room.endControl(member.id, shareId), [room, member.id, shareId]);
  if (!state) return null;
  if (controlPhase) return <>
    {controlPhase !== 'active' && <span className="remote-control-status" role="status">
      {controlPhase === 'approved' ? '已同意，等待输入授权' : '等待共享者确认'}
    </span>}
    <button type="button" className="quality-button remote-control-stop"
      onClick={() => room.endControl(member.id, shareId)}>{controlPhase === 'active' ? '停止控制' : '取消控制请求'}</button>
  </>;
  if (state !== 'available') return <span className="remote-control-status">{state === 'busy' ? '控制中' : '远控未开启'}</span>;
  return <button type="button" className="quality-button" disabled={!controlReady}
    onClick={() => room.requestControl(member.id, shareId)}>{controlReady ? '请求控制' : '等待输入连接'}</button>;
}

export function RemoteControlOverlay({ share, room, video }: Props & { video: RefObject<HTMLVideoElement | null> }) {
  const overlay = useRef<HTMLDivElement>(null);
  const lastMove = useRef(-Infinity);
  const lastPoint = useRef<Point | null>(null);
  const buttons = useRef(new Set<number>());
  const memberId = share.member.id;
  const shareId = share.shareId;

  function send(event: RemoteInput) { return room.sendControlInput(memberId, shareId, event); }
  function stop() { room.endControl(memberId, shareId); }

  useEffect(() => {
    const surface = overlay.current;
    if (!surface) return;
    const end = () => room.endControl(memberId, shareId);
    const hidden = () => { if (document.hidden) end(); };
    const wheel = (event: WheelEvent) => {
      const element = video.current;
      if (!element) return;
      const point = controlPoint(element.getBoundingClientRect(), element.videoWidth, element.videoHeight, event.clientX, event.clientY);
      if (!point) return;
      event.preventDefault();
      const delta = scrollSteps(event.deltaY, event.deltaMode);
      if (delta) room.sendControlInput(memberId, shareId, { type: 'wheel', ...point, delta });
    };
    surface.focus({ preventScroll: true });
    surface.addEventListener('wheel', wheel, { passive: false });
    window.addEventListener('blur', end);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      surface.removeEventListener('wheel', wheel);
      window.removeEventListener('blur', end);
      document.removeEventListener('visibilitychange', hidden);
    };
  }, [memberId, room, shareId, video]);

  function pointFor(event: PointerEvent) {
    const element = video.current;
    return element && event.pointerType === 'mouse'
      ? controlPoint(element.getBoundingClientRect(), element.videoWidth, element.videoHeight, event.clientX, event.clientY)
      : null;
  }

  return <div className="remote-control-surface" aria-label="远程操作区域" tabIndex={0} ref={overlay}
    onBlur={stop} onContextMenu={(event) => event.preventDefault()} onPointerCancel={stop}
    onLostPointerCapture={() => { if (buttons.current.size) stop(); }}
    onPointerDown={(event) => {
      const point = pointFor(event);
      if (!point || event.button < 0 || event.button > 2 || buttons.current.has(event.button)) return;
      event.preventDefault();
      if (send({ type: 'button', ...point, button: event.button, down: true })) {
        event.currentTarget.setPointerCapture(event.pointerId);
        lastPoint.current = point;
        buttons.current.add(event.button);
      }
    }}
    onPointerUp={(event) => {
      if (!buttons.current.delete(event.button)) return;
      const point = pointFor(event) ?? lastPoint.current;
      if (point) send({ type: 'button', ...point, button: event.button, down: false });
      else stop();
    }}
    onPointerMove={(event) => {
      const point = pointFor(event);
      if (!point) return;
      lastPoint.current = point;
      const now = performance.now();
      if (now - lastMove.current < 24) return;
      lastMove.current = now;
      send({ type: 'move', ...point });
    }}
    onKeyDown={(event) => {
      if (event.code === 'Escape') { event.preventDefault(); stop(); return; }
      if (!isControlKey(event.code) || event.altKey || event.metaKey || event.nativeEvent.isComposing) return;
      event.preventDefault();
      if (!event.repeat) send({ type: 'key', code: event.code, down: true });
    }}
    onKeyUp={(event) => {
      if (!isControlKey(event.code) || event.nativeEvent.isComposing) return;
      event.preventDefault();
      send({ type: 'key', code: event.code, down: false });
    }}><span className="remote-control-hint">{share.active ? '正在操作共享电脑' : '画面暂不可用，已暂停输入'} · Esc 退出</span></div>;
}
