import { useCallback, useEffect, useRef, useState } from 'react';
import type { CSSProperties, RefObject, SyntheticEvent } from 'react';
import { RemoteControlButton, RemoteControlOverlay } from './RemoteControl';
import type { ChatMessage } from '@multi-live/protocol';
import { Avatar, Icon } from '../../components/ui';
import { LoadingMascot } from '../../components/LoadingMascot';
import { mediaConnectionStatus, shouldShowVideoLoader } from '../../connection-diagnostics';
import type { PlaybackEvent } from '../../connection-diagnostics';
import type { RemoteShare, Room } from '../../room';
import { DanmakuLayer } from './DanmakuLayer';
import type { DanmakuPreferences } from './danmaku-preferences';
import { TunnelExpiryNotice } from './TunnelExpiryNotice';
import { useFullscreenOrientation } from './use-fullscreen-orientation';

export type ShareView = {
  id: string;
  member: { id: string; name: string };
  label: string;
  detail: string;
  stream: MediaStream;
  active: boolean;
  onDemand?: boolean;
  remote?: RemoteShare;
};

function StreamVideo({ stream, active, testId, onPlayback, onAspectRatio, videoRef }: {
  stream: MediaStream; active: boolean; testId: string; onPlayback?: (event: PlaybackEvent, code?: number) => void;
  onAspectRatio?: (ratio: number) => void;
  videoRef?: RefObject<HTMLVideoElement | null>;
}) {
  const localVideo = useRef<HTMLVideoElement>(null);
  const video = videoRef ?? localVideo;
  useEffect(() => {
    const element = video.current;
    if (!element) return;
    element.srcObject = stream;
    return () => { element.srcObject = null; };
  }, [stream]);
  useEffect(() => {
    if (!active) return;
    let current = true;
    void video.current?.play().catch((error: unknown) => {
      const name = error instanceof DOMException ? error.name : '';
      if (current && name !== 'AbortError') onPlayback?.(name === 'NotAllowedError' ? 'blocked' : 'error');
    });
    return () => { current = false; };
  }, [stream, active, onPlayback]);
  function measure(event: SyntheticEvent<HTMLVideoElement>) {
    const { videoWidth, videoHeight } = event.currentTarget;
    if (videoWidth && videoHeight) onAspectRatio?.(videoWidth / videoHeight);
  }
  return <video ref={video} className="screen-media" data-testid={testId} muted autoPlay playsInline hidden={!active} aria-hidden="true"
    onLoadedMetadata={measure} onResize={measure}
    onPlaying={() => { if (active) onPlayback?.('playing'); }}
    onWaiting={() => { if (active) onPlayback?.('waiting'); }}
    onStalled={() => { if (active) onPlayback?.('stalled'); }}
    onError={({ currentTarget }) => { if (active) onPlayback?.('error', currentTarget.error?.code); }}/>;
}

export function remoteShareView(share: RemoteShare): ShareView {
  const { active, diagnostic } = share;
  const onDemand = share.member.shareTier === 'overflow' && share.wanted === 'off';
  const limited = share.restriction === 'pressure' || share.restriction === 'budget' || share.senderReason === 'pressure' || share.senderReason === 'budget';
  let detail = '动态缩略';
  if (diagnostic.connection.state !== 'connected') detail = mediaConnectionStatus(diagnostic.connection);
  else if (diagnostic.videoStatus) detail = diagnostic.videoStatus;
  else if (share.member.nativeHost && active) detail = 'Windows 主屏 · 固定 1080p30';
  else if (share.rejected) detail = '未能切换 · 保持当前画面';
  else if (limited && share.wanted !== 'preview' && share.applied !== 'ultra' && share.applied !== 'hd' && share.applied !== 'hd-low') detail = `暂缓${share.wanted === 'ultra' ? '超清' : '高清'} · 继续播放缩略图`;
  else if (share.pending && !limited && share.wanted !== 'preview') detail = `正在升至${share.wanted === 'ultra' ? '超清' : '高清'}`;
  else if (share.applied === 'ultra') detail = share.wanted === 'ultra' ? '超清 · 1080p 30fps' : '实际画质 · 超清 1080p 30fps';
  else if (share.applied === 'hd') detail = share.wanted === 'hd' ? '高清 · 1080p 30fps' : '实际画质 · 高清 1080p 30fps';
  else if (share.applied === 'hd-low') detail = share.wanted === 'ultra' ? '实际画质 · 高清降帧保护' : '高清 · 降帧保护';
  else if (share.applied === 'preview-low') detail = '省带宽缩略图';
  return { id: share.shareId, member: share.member, label: share.member.name, detail: onDemand ? '超额共享 · 按需加载' : detail,
    stream: share.stream, active, onDemand, remote: share };
}

export function SharePlayer({ view, room, onNotice, onDiagnostics, fullscreenActive, onEnableAudio, tunnelMinutes, chatOverlay, danmaku }: {
  view: ShareView; room: Room | null; onNotice: (message: string) => void;
  onDiagnostics: (memberId: string) => void; fullscreenActive: boolean; onEnableAudio?: () => void;
  tunnelMinutes?: number;
  chatOverlay?: readonly ChatMessage[];
  danmaku: DanmakuPreferences;
}) {
  const [aspectRatio, setAspectRatio] = useState<number>();
  const panel = useRef<HTMLElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const { member, remote, active, stream } = view;
  const rotateHint = useFullscreenOrientation(fullscreenActive, active && (aspectRatio ?? 0) > 1);
  const pinned = remote?.wanted === 'hd' || remote?.wanted === 'ultra';
  const hd = active && (remote?.applied === 'hd' || remote?.applied === 'hd-low' || remote?.applied === 'ultra');
  const dimensions = active && aspectRatio ? { '--frame-ratio': aspectRatio } as CSSProperties : undefined;
  const connection = remote?.diagnostic.connection;
  const loading = remote ? shouldShowVideoLoader(remote.diagnostic.connection, remote) : false;
  const broken = connection?.state === 'failed' || connection?.state === 'disconnected';
  const shareId = remote?.shareId;
  const reportPlayback = useCallback((event: PlaybackEvent, code?: number) => {
    if (shareId) room?.reportPlayback(member.id, shareId, event, code);
  }, [member.id, room, shareId]);

  async function fullscreen() {
    try {
      if (document.fullscreenElement === panel.current) await document.exitFullscreen();
      else if (panel.current?.requestFullscreen) await panel.current.requestFullscreen();
      else onNotice('当前浏览器不支持全屏。');
    } catch { onNotice('当前无法打开全屏。'); }
  }

  return <section className={`player${pinned ? ' player-pinned' : ''}`} style={dimensions} aria-label={view.label} data-share-id={view.id} ref={panel}>
    <div className="player-viewport">
      <div className="player-media">
        <StreamVideo stream={stream} active={active} testId={remote ? 'remote-video' : 'local-video'}
          onAspectRatio={setAspectRatio} onPlayback={remote ? reportPlayback : undefined} videoRef={video}/>
        {room && remote?.controlPhase === 'active' && <RemoteControlOverlay share={remote} room={room} video={video}/>}
        {chatOverlay && <DanmakuLayer chat={chatOverlay} preferences={danmaku}/>}
        {active ? <span className="live-badge"><i/>{remote ? '正在共享' : '本地预览'}</span>
          : loading ? <div className="player-placeholder is-loading" role="status"><LoadingMascot/><span>{view.detail}</span></div>
            : <div className="player-placeholder"><Icon name="monitor" size={25}/></div>}
        {hd && <span className="hd-mark">HD</span>}
      </div>
    </div>
    {rotateHint && <p className="fullscreen-rotate-hint">如需横屏，请关闭系统方向锁定后转动设备。</p>}
    {fullscreenActive && <TunnelExpiryNotice minutes={tunnelMinutes}/>}
    <div className="player-bar">
      <Avatar member={member}/>
      <div className="player-caption"><strong title={view.label}>{view.label}</strong><span>{view.detail}</span></div>
      <div className="player-actions">
        {room && remote && <RemoteControlButton share={remote} room={room}/>}
        {remote && !remote.member.nativeHost && <label className="quality-select-label" aria-label={`画质 ${member.name}`}>
          <select className="quality-select" aria-label={`画质 ${member.name}`} title={fullscreenActive ? '全屏时优先请求超清' : '选择接收画质'} value={remote.wanted === 'ultra' ? 'ultra' : remote.wanted === 'hd' ? 'hd' : 'preview'} disabled={fullscreenActive}
            onChange={(event) => room?.setQuality(member.id, event.target.value as 'preview' | 'hd' | 'ultra')}>
            <option value="preview">流畅</option><option value="hd">高清</option><option value="ultra">超清</option>
          </select></label>}
        {onEnableAudio && <button type="button" className="quality-button" onClick={onEnableAudio}><Icon name="volume" size={15}/>启用声音</button>}
        {(active || fullscreenActive) && <button type="button" className="icon-button player-icon" aria-label={fullscreenActive ? '退出全屏' : '全屏'} title={fullscreenActive ? '退出全屏' : '全屏'} onClick={() => void fullscreen()}><Icon name="fullscreen" size={16}/></button>}
        {remote?.member.shareTier === 'overflow' && <button type="button" className="icon-button player-icon" aria-label="停止观看" title="停止观看超额画面" onClick={() => room?.setQuality(member.id, 'off')}><Icon name="close" size={16}/></button>}
        {remote && (!active || remote.diagnostic.videoStatus || remote.rejected || broken) && !fullscreenActive &&
          <button type="button" className="icon-button player-icon" aria-label={`诊断 ${member.name} 的画面`} title="查看画面连接诊断"
            aria-haspopup="dialog" onClick={() => onDiagnostics(member.id)}><Icon name="route" size={16}/></button>}
        {broken && <button type="button" className="icon-button player-icon" aria-label="重连画面" title="重连画面" onClick={() => room?.restartMedia(member.id)}><Icon name="refresh" size={16}/></button>}
        {remote?.rejected && <button type="button" className="quality-button" onClick={() => room?.retryQuality(member.id)}>重试档位</button>}
      </div>
    </div>
  </section>;
}

export function ShareThumbnail({ view, selected, onSelect }: { view: ShareView; selected: boolean; onSelect: () => void }) {
  const [aspectRatio, setAspectRatio] = useState<number>();
  const { onDemand } = view;
  const hd = view.remote?.wanted === 'hd' || view.remote?.wanted === 'ultra';
  return <button type="button" className={`thumbnail${selected ? ' thumbnail-current' : ''}`} aria-pressed={onDemand ? undefined : selected}
    aria-label={`${onDemand ? '观看' : '查看'} ${view.label}`} onClick={onSelect}>
    <span className="thumb-art" style={aspectRatio ? { '--thumb-ratio': aspectRatio } as CSSProperties : undefined}>
      {onDemand ? <span className="player-placeholder"><Icon name="monitor" size={19}/><span>点击观看</span></span> : <>
        <StreamVideo stream={view.stream} active={view.active} testId={view.remote ? 'remote-thumbnail' : 'local-thumbnail'} onAspectRatio={setAspectRatio}/>
        {!view.active && <span className="player-placeholder"><Icon name="monitor" size={19}/></span>}
        {(selected || hd) && <span className="thumb-badge">{selected ? (hd ? '主画面 · 高清' : '主画面') : '高清'}</span>}
      </>}
    </span>
    <span className="thumb-title">{view.active && !onDemand && <i/>}<span title={view.label}>{view.label}</span></span>
    <span className="thumb-source"><Icon name="monitor"/>{view.detail}</span>
  </button>;
}
