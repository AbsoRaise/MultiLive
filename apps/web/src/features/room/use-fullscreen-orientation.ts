import { useEffect, useState } from 'react';

type LockableOrientation = ScreenOrientation & {
  lock?: (direction: 'landscape') => Promise<void>;
};

export function useFullscreenOrientation(isFullscreen: boolean, isLandscapeVideo: boolean) {
  const [lockUnavailable, setLockUnavailable] = useState(false);

  useEffect(() => {
    setLockUnavailable(false);
    if (!isFullscreen || !isLandscapeVideo || !window.matchMedia('(any-pointer: coarse)').matches) return;

    const orientation = window.screen.orientation as LockableOrientation | undefined;
    if (typeof orientation?.lock !== 'function' || typeof orientation.unlock !== 'function') {
      setLockUnavailable(true);
      return;
    }

    let current = true;
    let requested = true;
    try {
      void orientation.lock('landscape').catch(unavailable);
    } catch { unavailable(); }

    function unavailable() {
      requested = false;
      if (current) setLockUnavailable(true);
    }
    return () => {
      current = false;
      // Unlock also cancels a request that is still awaiting device rotation.
      if (requested) {
        try { orientation.unlock(); }
        catch { /* The browser may have already unlocked on fullscreen exit. */ }
      }
    };
  }, [isFullscreen, isLandscapeVideo]);

  return isFullscreen && isLandscapeVideo && lockUnavailable;
}
