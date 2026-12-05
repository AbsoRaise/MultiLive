import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

export function useSharePlayback(track: MediaStreamTrack | undefined, volume: number) {
  const audio = useRef<HTMLAudioElement>(null);
  const [blockedTrack, setBlockedTrack] = useState<MediaStreamTrack>();
  const audible = volume > 0;

  const play = useCallback(async () => {
    const element = audio.current;
    const source = element?.srcObject as MediaStream | null | undefined;
    if (!element || !source || element.muted) return;
    try {
      await element.play();
      if (element.srcObject === source) setBlockedTrack(undefined);
    } catch (error) {
      if (element.srcObject === source && !(error instanceof DOMException && error.name === 'AbortError')) {
        setBlockedTrack(source.getAudioTracks()[0]);
      }
    }
  }, []);

  useLayoutEffect(() => {
    const element = audio.current;
    if (!element || !track) return;
    element.srcObject = new MediaStream([track]);
    return () => {
      element.pause();
      element.srcObject = null;
    };
  }, [track]);

  useLayoutEffect(() => {
    const element = audio.current;
    if (!element) return;
    element.volume = volume / 100;
    element.muted = volume === 0;
  }, [volume]);

  useEffect(() => {
    if (track && audible) void play();
    else audio.current?.pause();
  }, [track, audible, play]);

  return { audio, needsPlaybackPermission: Boolean(track && audible && blockedTrack === track), play };
}
