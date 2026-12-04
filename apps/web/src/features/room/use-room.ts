import { useEffect, useRef, useState } from 'react';
import type { Session } from '@multi-live/protocol';
import { emptyRoom, Room, SharingError } from '../../room';

export const STANDARD_SHARES = 4;
export const MAX_MEMBERS = 8;

function stopTracks(stream: MediaStream | null) {
  stream?.getTracks().forEach((track) => track.stop());
}

export function captureLabel(stream: MediaStream) {
  switch (stream.getVideoTracks()[0]?.getSettings().displaySurface) {
    case 'window': return '单个应用窗口';
    case 'monitor': return '单块屏幕';
    case 'browser': return '浏览器标签页';
    default: return '正在共享';
  }
}

function captureError(error: unknown, switching: boolean) {
  if (error instanceof SharingError) return error.message;
  if (error instanceof DOMException) {
    if (error.name === 'NotAllowedError' || error.name === 'AbortError') return switching ? '未切换来源，原画面继续共享。' : '未开始共享。你可以重新选择来源。';
    if (error.name === 'NotReadableError') return '浏览器无法读取所选来源，请检查系统的屏幕录制权限。';
  }
  return switching ? '暂时无法切换来源，原画面不变。' : '无法启动共享，请重新选择来源。';
}

export function useRoom(session: Session) {
  const [connection, setConnection] = useState<Room | null>(null);
  const [state, setState] = useState(emptyRoom);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [local, setLocal] = useState<MediaStream | null>(null);
  const [audio, setAudio] = useState(false);
  const [confirmOverflow, setConfirmOverflow] = useState(false);
  const room = useRef<Room | null>(null);
  const localRef = useRef<MediaStream | null>(null);
  const choosing = useRef(false);
  const captureSupported = Boolean(navigator.mediaDevices?.getDisplayMedia);
  const members = state.members.filter((member) => member.online);
  const shareCount = members.filter((member) => member.shareTier === 'standard').length;

  useEffect(() => {
    const current = new Room(session, setState, () => { void stopCapture(); });
    room.current = current;
    setConnection(current);
    current.connect();
    return () => {
      if (room.current === current) room.current = null;
      current.close();
      stopTracks(localRef.current);
      localRef.current = null;
    };
  }, [session]);

  function leave() {
    room.current?.close(true);
    room.current = null;
    stopTracks(localRef.current);
    localRef.current = null;
  }

  async function stopCapture(expected = localRef.current) {
    if (!expected || localRef.current !== expected) return;
    localRef.current = null;
    stopTracks(expected);
    setLocal(null);
    await room.current?.setCapture(null).catch(() => undefined);
  }

  async function startCapture(confirmed = false) {
    const current = room.current;
    if (!current || !state.online || !captureSupported || choosing.current) return;
    if (!localRef.current && shareCount >= STANDARD_SHARES && !confirmed) {
      setConfirmOverflow(true);
      return;
    }
    setConfirmOverflow(false);
    let previous: MediaStream | null = null;
    let next: MediaStream | null = null;
    choosing.current = true;
    setBusy(true);
    setNotice('');
    try {
      const selected = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 30 } }, audio });
      next = selected;
      if (room.current !== current) return;
      const video = selected.getVideoTracks()[0];
      if (!video || video.readyState !== 'live') throw new Error('missing live video');
      previous = localRef.current;
      localRef.current = selected;
      video.addEventListener('ended', () => { void stopCapture(selected); }, { once: true });
      await current.setCapture(selected, confirmed);
      if (room.current !== current) return;
      stopTracks(previous);
      if (localRef.current !== selected) return;
      setLocal(selected);
      next = null;
      if (video.readyState !== 'live') await stopCapture(selected);
      else if (audio && !selected.getAudioTracks().length) setNotice('所选来源没有可共享的音频，仍会正常共享画面。');
    } catch (error) {
      if (room.current === current) {
        if (next && localRef.current === next) {
          const restored = previous?.getVideoTracks().some((track) => track.readyState === 'live') ? previous : null;
          localRef.current = restored;
          setLocal(restored);
        }
        setNotice(captureError(error, Boolean(localRef.current)));
        if (error instanceof SharingError && error.needsConfirmation) setConfirmOverflow(true);
      }
    } finally {
      stopTracks(next);
      choosing.current = false;
      if (room.current === current) setBusy(false);
      else stopTracks(previous);
    }
  }

  return {
    connection, state, local, members, shareCount, captureSupported, busy, notice, setNotice, audio, setAudio,
    confirmOverflow, cancelOverflow: () => setConfirmOverflow(false), startCapture, stopCapture, leave,
  };
}
