import { useEffect, useRef, useState } from 'react';
import type { Session } from '@multi-live/protocol';
import { emptyRoom, Room, SharingError } from '../../room';
import { ShareAudioMixer } from './share-audio';
import type { LocalOperatorAccess } from './local-access';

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

export function useRoom(session: Session, access?: LocalOperatorAccess) {
  const [connection, setConnection] = useState<Room | null>(null);
  const [state, setState] = useState(emptyRoom);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [local, setLocal] = useState<MediaStream | null>(null);
  const [microphoneOn, setMicrophoneOn] = useState(false);
  const [microphoneBusy, setMicrophoneBusy] = useState(false);
  const [microphoneVolume, setMicrophoneVolume] = useState(100);
  const [confirmOverflow, setConfirmOverflow] = useState(false);
  const room = useRef<Room | null>(null);
  const localRef = useRef<MediaStream | null>(null);
  const choosing = useRef(false);
  const mixer = useRef<ShareAudioMixer | null>(null);
  const microphoneTask = useRef<{ context?: AudioContext } | null>(null);
  const microphoneLevel = useRef(100);
  const captureSupported = Boolean(navigator.mediaDevices?.getDisplayMedia);
  const microphoneSupported = typeof navigator.mediaDevices?.getUserMedia === 'function' && typeof window.AudioContext === 'function';
  const members = state.members.filter((member) => member.online);
  const shareCount = members.filter((member) => member.shareTier === 'standard').length;

  useEffect(() => {
    const current = new Room(session, setState, () => { void stopCapture(); }, access);
    room.current = current;
    setConnection(current);
    current.connect();
    return () => {
      if (room.current === current) room.current = null;
      current.close();
      stopTracks(localRef.current);
      localRef.current = null;
      releaseMicrophone();
    };
  }, [session, access]);

  function releaseMicrophone() {
    const context = microphoneTask.current?.context;
    microphoneTask.current = null;
    if (mixer.current) mixer.current.close();
    else if (context && context.state !== 'closed') void context.close().catch(() => undefined);
    mixer.current = null;
  }

  function leave() {
    room.current?.close(true);
    room.current = null;
    stopTracks(localRef.current);
    localRef.current = null;
    releaseMicrophone();
  }

  async function stopCapture(expected = localRef.current) {
    if (!expected || localRef.current !== expected) return;
    localRef.current = null;
    stopTracks(expected);
    releaseMicrophone();
    setMicrophoneOn(false);
    setMicrophoneBusy(false);
    setLocal(null);
    await room.current?.setCapture(null).catch(() => undefined);
  }

  function changeMicrophoneVolume(volume: number) {
    microphoneLevel.current = volume;
    setMicrophoneVolume(volume);
    mixer.current?.setVolume(volume);
  }

  async function detachMicrophone(current: Room, attached: ShareAudioMixer) {
    if (mixer.current !== attached) return;
    mixer.current = null;
    attached.close();
    setMicrophoneOn(false);
    try {
      await current.setCaptureAudio(localRef.current?.getAudioTracks()[0]);
    } catch {
      if (room.current === current) setNotice('麦克风已关闭，恢复共享来源的音频失败。');
    }
  }

  async function toggleMicrophone() {
    const current = room.current;
    const capture = localRef.current;
    if (!current || !capture || !microphoneSupported || microphoneTask.current || choosing.current) return;
    const task: { context?: AudioContext } = {};
    microphoneTask.current = task;
    setMicrophoneBusy(true);
    setNotice('');
    let input: MediaStream | null = null;
    let attached: ShareAudioMixer | undefined;
    try {
      if (mixer.current) {
        await detachMicrophone(current, mixer.current);
        return;
      }
      const context = new AudioContext();
      task.context = context;
      const resumed = context.resume();
      void resumed.catch(() => undefined);
      input = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      if (microphoneTask.current !== task || room.current !== current || localRef.current !== capture) return;
      await resumed;
      if (microphoneTask.current !== task) return;
      const microphone = input.getAudioTracks()[0];
      if (microphone?.readyState !== 'live') throw new Error('No live microphone track');
      attached = new ShareAudioMixer(context, input, microphoneLevel.current);
      mixer.current = attached;
      input = null;
      attached.setScreen(capture.getAudioTracks()[0]);
      await current.setCaptureAudio(attached.track);
      if (microphoneTask.current !== task || mixer.current !== attached) return;
      const activeMixer = attached;
      microphone.addEventListener('ended', () => { void detachMicrophone(current, activeMixer); }, { once: true });
      if (microphone.readyState !== 'live') await detachMicrophone(current, activeMixer);
      else setMicrophoneOn(true);
    } catch (error) {
      if (microphoneTask.current !== task) return;
      if (attached) await detachMicrophone(current, attached);
      if (microphoneTask.current === task) {
        const denied = error instanceof DOMException && error.name === 'NotAllowedError';
        setNotice(denied ? '未获麦克风权限，屏幕共享继续。' : '无法开启麦克风，屏幕共享继续。');
      }
    } finally {
      stopTracks(input);
      if (!attached && task.context && task.context.state !== 'closed') void task.context.close().catch(() => undefined);
      if (microphoneTask.current === task) {
        microphoneTask.current = null;
        setMicrophoneBusy(false);
      }
    }
  }

  async function startCapture(confirmed = false) {
    const current = room.current;
    if (!current || !state.online || !captureSupported || current.nativeBusy || choosing.current || microphoneTask.current) return;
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
      const selected = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 30 } }, audio: true });
      next = selected;
      if (room.current !== current) return;
      const video = selected.getVideoTracks()[0];
      if (!video || video.readyState !== 'live') throw new Error('missing live video');
      previous = localRef.current;
      localRef.current = selected;
      video.addEventListener('ended', () => { void stopCapture(selected); }, { once: true });
      const attached = mixer.current;
      const screenAudio = selected.getAudioTracks()[0];
      const outgoing = new MediaStream([video]);
      const audioTrack = attached?.track ?? screenAudio;
      if (audioTrack) outgoing.addTrack(audioTrack);
      await current.setCapture(outgoing, confirmed);
      if (room.current !== current) return;
      stopTracks(previous);
      if (localRef.current !== selected) return;
      setLocal(selected);
      next = null;
      if (video.readyState !== 'live') await stopCapture(selected);
      else if (attached) {
        if (mixer.current === attached) {
          try { attached.setScreen(screenAudio); }
          catch { await detachMicrophone(current, attached); }
        } else {
          await current.setCaptureAudio(screenAudio).catch(() => setNotice('当前画面的来源音频无法发送。'));
        }
      }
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

  async function startNativeCapture(adminFallbackId?: string) {
    const current = room.current;
    if (!current || !state.online || !state.nativeAvailable || current.nativeBusy || choosing.current || microphoneTask.current) return;
    choosing.current = true;
    setBusy(true);
    setNotice('');
    try {
      if (localRef.current) await stopCapture();
      if (room.current === current && !current.startNative(adminFallbackId)) setNotice('无法启动本机主屏，请检查连接后重试。');
    } finally {
      choosing.current = false;
      if (room.current === current) setBusy(false);
    }
  }

  return {
    connection, state, local, members, shareCount, captureSupported, busy, notice, setNotice,
    nativeBusy: connection?.nativeBusy ?? false, startNativeCapture,
    microphoneOn, microphoneBusy, microphoneVolume, microphoneSupported, changeMicrophoneVolume, toggleMicrophone,
    confirmOverflow, cancelOverflow: () => setConfirmOverflow(false), startCapture, stopCapture, leave,
  };
}
