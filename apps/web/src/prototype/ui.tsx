import { useEffect, useRef } from 'react';
import type { Share } from './model';
import { iconsBySource, sourceNames } from './model';
import { Icon } from '../components/ui';

export { Avatar, Brand, Icon, Modal } from '../components/ui';

export function Screen({ share, stream, fileUrl, muted = true, onError }: {
  share: Share; stream?: MediaStream | null; fileUrl?: string; muted?: boolean; onError?: () => void;
}) {
  const video = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const element = video.current;
    if (!element || !stream) return;
    element.srcObject = stream;
    void element.play().catch(() => undefined);
    return () => { element.srcObject = null; };
  }, [stream]);
  return stream || fileUrl ? <video ref={video} src={fileUrl || undefined} className="screen-media" autoPlay playsInline muted={muted} loop={Boolean(fileUrl)} onError={onError}/>
    : <div className={`screen-media art art-${share.art}`} aria-hidden="true"/>;
}

export function ScreenSource({ share }: { share: Share }) {
  return <><Icon name={share.source ? iconsBySource[share.source] : 'monitor'} size={14}/>{share.source ? sourceNames[share.source] : '正在共享'}</>;
}
