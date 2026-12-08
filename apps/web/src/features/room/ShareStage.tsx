import { useEffect, useState } from 'react';
import type { ChatMessage } from '@multi-live/protocol';
import { Icon } from '../../components/ui';
import type { RemoteShare, Room } from '../../room';
import { remoteShareView, SharePlayer, ShareThumbnail } from './SharePlayer';
import type { ShareView } from './SharePlayer';
import { captureLabel, STANDARD_SHARES } from './use-room';
import { useSharePlayback } from './use-share-playback';
import type { DanmakuPreferences } from './danmaku-preferences';

export function ShareStage({ room, shares, chat, danmaku, self, local, nativeSharing, shareCount, overflowCount, alone, onNotice, onDiagnostics, playbackVolume, tunnelMinutes }: {
  room: Room | null;
  shares: RemoteShare[];
  chat?: readonly ChatMessage[];
  danmaku: DanmakuPreferences;
  self: { id: string; name: string; shareId?: string | null };
  local: MediaStream | null;
  nativeSharing: boolean;
  shareCount: number;
  overflowCount: number;
  alone: boolean;
  onNotice: (message: string) => void;
  onDiagnostics: (memberId: string) => void;
  playbackVolume: number;
  tunnelMinutes?: number;
}) {
  const [layout, setLayout] = useState<'focus' | 'grid'>('focus');
  const [selected, setSelected] = useState('');
  const [fullscreen, setFullscreen] = useState<string | null>(null);
  useEffect(() => {
    function syncFullscreen() {
      const id = document.fullscreenElement?.getAttribute('data-share-id') ?? null;
      setFullscreen(id);
      room?.setFullscreenShare(id);
    }
    document.addEventListener('fullscreenchange', syncFullscreen);
    return () => document.removeEventListener('fullscreenchange', syncFullscreen);
  }, [room]);
  const visible = shares.filter((share) => share.member.shareTier !== 'overflow' || share.wanted !== 'off').map(remoteShareView);
  const available = shares.filter((share) => share.member.shareTier === 'overflow' && share.wanted === 'off');
  const pinned = visible.filter((view) => view.remote?.wanted === 'hd');
  if (local) visible.push({ id: self.shareId ?? self.id, member: self, label: '我的预览', detail: captureLabel(local), stream: local, active: true });
  const focused = visible.find((view) => view.id === selected) ?? pinned[0] ?? visible[0];
  const players: ShareView[] = layout === 'grid' ? visible : focused ? [focused, ...pinned.filter((view) => view !== focused)] : [];
  const viewing = fullscreen ? players.find((view) => view.id === fullscreen) : layout === 'focus' ? focused : undefined;
  const watching = viewing?.remote && viewing.active && viewing.remote.diagnostic.connection.state === 'connected' ? viewing : undefined;
  const audioTrack = watching?.stream.getAudioTracks().find((track) => track.readyState === 'live' && !track.muted);
  const { audio, needsPlaybackPermission, play } = useSharePlayback(audioTrack, playbackVolume);

  return <section className="stage" aria-label="观看区">
    <audio ref={audio} data-testid="focused-audio" hidden/>
    <div className="stage-heading">
      <div className="stage-title"><Icon name="monitor" size={19}/><h2>共享画面</h2><span>{visible.length + Number(nativeSharing)} 路</span></div>
      <div className="layout-toggle" role="group" aria-label="画面布局">
        <button type="button" aria-label="主画面布局" title="主画面布局" aria-pressed={layout === 'focus'} onClick={() => setLayout('focus')}><Icon name="focus" size={17}/></button>
        <button type="button" aria-label="网格布局" title="网格布局" aria-pressed={layout === 'grid'} onClick={() => setLayout('grid')}><Icon name="grid" size={17}/></button>
      </div>
    </div>
    {players.length > 0 ? <div className={`players${players.length > 1 ? ' players-multi' : ''}`}>
      {players.map((view) => <SharePlayer key={view.id} view={view} room={room} onNotice={onNotice}
        onDiagnostics={onDiagnostics} fullscreenActive={fullscreen === view.id} tunnelMinutes={tunnelMinutes}
        chatOverlay={danmaku.enabled && watching?.id === view.id ? chat : undefined} danmaku={danmaku}
        onEnableAudio={needsPlaybackPermission && watching?.id === view.id ? play : undefined}/>)}
    </div> : <div className="stage-empty"><span className="modal-icon"><Icon name="monitor" size={25}/></span>
      <strong>{nativeSharing ? '本机主屏正在共享' : alone ? '等待对方加入' : '还没有人开始共享'}</strong>
      <p>{nativeSharing ? '本机不播放自己的主屏，可继续观看其他成员的共享。' : '共享屏幕，或等待其他成员开始共享。'}</p>
    </div>}
    <section className="preview-section" aria-label="缩略画面">
      <div className="preview-heading">
        <h3>全部画面</h3>
        <span><span>共享画面 {shareCount}/{STANDARD_SHARES}{overflowCount > 0 && ` + ${overflowCount} 路超额`}</span>{pinned.length > 0 && <><i/><span>已为我选择 {pinned.length} 路高清</span></>}</span>
      </div>
      {visible.length > 0 && <div className="thumbnails">
        {visible.map((view) => <ShareThumbnail key={view.id} view={view} selected={layout === 'focus' && focused?.id === view.id} onSelect={() => { setSelected(view.id); setLayout('focus'); }}/>)}
      </div>}
    </section>
    {available.length > 0 && <section className="overflow-list" aria-label="可选的超额共享">
      <span>可选的超额共享</span>
      {available.map(({ shareId, member }) => <button type="button" key={shareId} className="button" onClick={() => {
        room?.setQuality(member.id, 'preview');
        setSelected(shareId);
      }}>观看 {member.name}</button>)}
    </section>}
  </section>;
}
