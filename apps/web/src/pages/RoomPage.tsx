import { useLayoutEffect, useRef, useState } from 'react';
import type { Session } from '@multi-live/protocol';
import { Avatar, Brand, Icon, Modal } from '../components/ui';
import { ConnectionDiagnostics } from '../features/room/ConnectionDiagnostics';
import { DanmakuSettings } from '../features/room/DanmakuSettings';
import { readDanmakuPreferences, saveDanmakuPreferences } from '../features/room/danmaku-preferences';
import type { DanmakuPreferences } from '../features/room/danmaku-preferences';
import { InviteDialog } from '../features/room/InviteDialog';
import { ShareStage } from '../features/room/ShareStage';
import { RoomSidebar } from '../features/room/RoomSidebar';
import { TunnelExpiryNotice } from '../features/room/TunnelExpiryNotice';
import type { SidebarTab } from '../features/room/RoomSidebar';
import { inviteLink } from '../features/room/session';
import type { LocalAccessState } from '../features/room/local-access';
import { MAX_MEMBERS, STANDARD_SHARES, useRoom } from '../features/room/use-room';

function VolumeControl({ label, volume, onChange, disabled }: {
  label: string; volume: number; onChange: (value: number) => void; disabled?: boolean;
}) {
  return <label className="dock-volume">
    <span>{label}</span>
    <input type="range" aria-label={label} min={0} max={100} value={volume} disabled={disabled}
      onChange={(event) => onChange(event.currentTarget.valueAsNumber)}/>
    <span aria-hidden="true">{volume}%</span>
  </label>;
}

export function RoomPage({ session, localAccess, onLeave }: { session: Session; localAccess: LocalAccessState; onLeave: () => void }) {
  const {
    connection, state, local, members, shareCount, captureSupported, busy, notice, setNotice, nativeBusy, startNativeCapture,
    microphoneOn, microphoneBusy, microphoneVolume, microphoneSupported, changeMicrophoneVolume, toggleMicrophone,
    confirmOverflow, cancelOverflow, startCapture, stopCapture, leave,
  } = useRoom(session, localAccess.access);
  const [inviteOpen, setInviteOpen] = useState<'link' | 'qr' | null>(null);
  const [sourceOpen, setSourceOpen] = useState(false);
  const [inviteCopied, setInviteCopied] = useState(false);
  const [playbackVolume, setPlaybackVolume] = useState(100);
  const [diagnostics, setDiagnostics] = useState<{ memberId?: string } | null>(null);
  const [tab, setTab] = useState<SidebarTab>('chat');
  const [danmaku, setDanmaku] = useState(readDanmakuPreferences);
  const [danmakuOpen, setDanmakuOpen] = useState(false);
  const sidebar = useRef<HTMLElement>(null);
  const dock = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const element = dock.current;
    const page = element?.parentElement;
    if (!element || !page) return;
    const fitChatAboveDock = () => page.style.setProperty('--room-dock-height', `${element.offsetHeight}px`);
    fitChatAboveDock();
    const observer = new ResizeObserver(fitChatAboveDock);
    observer.observe(element, { box: 'border-box' });
    return () => observer.disconnect();
  }, []);
  const self = members.find((member) => member.id === session.memberId) ?? { id: session.memberId, name: '你', shareId: null };
  const overflowCount = members.filter((member) => member.shareTier === 'overflow').length;
  const link = inviteLink(session, localAccess.access?.publicOrigin);
  const code = session.roomId.slice(0, 8).toUpperCase();
  const tunnelMinutes = state.online ? state.tunnelMinutes : undefined;
  const { nativeAvailable, nativeStatus, nativeStopping, nativeDecision } = state;
  const { request, controller, adminFallbackId, administrator } = nativeStatus;
  const nativeSharing = nativeAvailable ? nativeStatus.phase === 'sharing' : Boolean('nativeHost' in self && self.nativeHost);
  const controlDisabled = 'remoteControl' in self && self.remoteControl?.status === 'disabled';

  function stopNative() {
    setNotice(connection?.stopNative() ? '' : '未能发出停止共享指令，请检查房间连接后重试。');
  }

  function decideNative(requestId: string, approved: boolean) {
    setNotice(connection?.decideNative(requestId, approved) ? '' : '该控制请求已失效或房间未连接。');
  }

  function updateDanmaku(preferences: DanmakuPreferences) {
    setDanmaku(preferences);
    saveDanmakuPreferences(preferences);
  }

  async function copyInvite() {
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      setInviteCopied(true);
    } catch {
      setInviteOpen('link');
    }
  }

  return <div className="app-page">
    <header className="app-header">
      <Brand/>
      <button type="button" className={`connection${state.online && !state.pressure ? '' : ' limited'}`}
        aria-label="连接诊断" aria-haspopup="dialog" onClick={() => setDiagnostics({})}>
        <i/><span role="status">{state.online ? '房间已连接' : '房间未连接'}</span><span>· 连接诊断</span><Icon name="route" size={16}/>
      </button>
    </header>

    <main className="room-shell">
      <div className="room-heading">
        <div>
          {link ? <button type="button" className="room-id" aria-label={`房间号 ${code}，打开邀请`} aria-haspopup="dialog" onClick={() => setInviteOpen('link')}><Icon name="window" size={15}/>房间号<i/>{code}</button>
            : <span className="room-id"><Icon name="window" size={15}/>房间号<i/>{code}</span>}
          <h1>共享房间</h1>
        </div>
        <button type="button" className="presence-button" aria-controls="room-sidebar" onClick={() => {
          setTab('members');
          sidebar.current?.focus({ preventScroll: true });
          sidebar.current?.scrollIntoView({ block: 'nearest' });
        }}>
          <span className="avatar-stack">{members.slice(0, 4).map((member) => <Avatar key={member.id} member={member}/>)}</span>
          <strong>在线 {members.length}/{MAX_MEMBERS}</strong>
        </button>
      </div>
      <TunnelExpiryNotice minutes={tunnelMinutes}/>
      <div className="room-notices" role="status">
        {state.pressure && <p>连接或设备负载偏高，正在优先保护已有画面。</p>}
        {!captureSupported && !nativeAvailable && <p>当前环境支持观看。发起共享请使用支持屏幕采集的浏览器，并通过 HTTPS 或本机地址打开。</p>}
        {localAccess.error && <p>{localAccess.error}</p>}
        {state.error && <p>{state.error}</p>}
        {nativeStatus.error && <p>{nativeStatus.error}</p>}
        {notice && <p>{notice}<button type="button" className="icon-button" aria-label="关闭提示" onClick={() => setNotice('')}><Icon name="close" size={15}/></button></p>}
      </div>
      {nativeAvailable && nativeBusy && <section className="native-share-status" aria-label="本机主屏共享状态">
        <div role="status">
          <strong>{nativeStopping ? '正在停止本机主屏…' : nativeSharing ? '正在共享本机主屏' : '正在启动本机主屏…'}</strong>
          {administrator && <span><strong>管理员权限</strong> · 获批访客可以操作以管理员权限运行的应用。</span>}
          {nativeSharing && (controlDisabled
            ? <span>本次共享的远控已停用。重新共享主屏后可接受申请。</span>
            : <span>{controller ? `${controller} 正在远程控制。` : request ? `${request.name} 请求远程控制。` : '访客可以申请远程控制。'} 本机可按 Ctrl+Alt+F10 停止控制。</span>)}
        </div>
        <div className="native-share-actions">
          {request && nativeSharing && !nativeStopping && <>
            <button type="button" className="button primary" disabled={nativeDecision === request.requestId} onClick={() => decideNative(request.requestId, true)}>允许</button>
            <button type="button" className="button" disabled={nativeDecision === request.requestId} onClick={() => decideNative(request.requestId, false)}>拒绝</button>
          </>}
          {controller && <button type="button" className="button" disabled={nativeStopping} onClick={() => {
            if (!connection?.stopNativeControl()) setNotice('未能发出停止控制指令，请检查房间连接。');
          }}>停止控制</button>}
          <button type="button" className="button danger" disabled={nativeStopping} onClick={stopNative}><Icon name="stop" size={16}/>停止共享</button>
        </div>
      </section>}
      <div className="workspace">
        <ShareStage room={connection} shares={state.shares} chat={state.online ? state.chat : undefined} danmaku={danmaku} self={self} local={local} shareCount={shareCount}
          nativeSharing={nativeSharing} overflowCount={overflowCount} alone={members.length < 2} onNotice={setNotice}
          onDiagnostics={(memberId) => setDiagnostics({ memberId })} playbackVolume={playbackVolume} tunnelMinutes={tunnelMinutes}/>
        <RoomSidebar panelRef={sidebar} tab={tab} onTab={setTab} members={members} selfId={session.memberId}
          chat={state.chat} chatError={state.chatError} online={state.online} onSend={(text) => connection?.sendChat(text) ?? false}/>
      </div>
    </main>

    <footer className="control-dock" ref={dock}>
      <div className="dock-row" role="group" aria-label="房间操作">
        <span className="dock-room">房间号 <strong>{code}</strong></span>
        <div className="dock-group">
          <button type="button" className="button primary" aria-haspopup={nativeAvailable ? 'dialog' : undefined}
            onClick={() => nativeAvailable ? setSourceOpen(true) : void startCapture()}
            disabled={busy || microphoneBusy || !state.online || nativeStopping || (!captureSupported && !nativeAvailable)}>
            <Icon name={local || nativeBusy ? 'swap' : 'share'} size={17}/>{busy ? '正在选择…' : local || nativeBusy ? '切换来源' : '共享屏幕'}
          </button>
          {local && <button type="button" className="button danger" disabled={busy} onClick={() => void stopCapture()}><Icon name="stop" size={16}/>停止共享</button>}
        </div>
        <div className="dock-group dock-end">
          <button type="button" className="button" aria-haspopup="dialog" onClick={() => setDanmakuOpen(true)}><Icon name="sliders" size={17}/>弹幕设置</button>
          <button type="button" className="button dock-accent" aria-haspopup="dialog" onClick={() => setDiagnostics({})}><Icon name="route" size={17}/>连接详情</button>
          <button type="button" className="button leave-button" onClick={() => { leave(); onLeave(); }}><Icon name="leave" size={17}/><span>离开房间</span></button>
        </div>
      </div>
      <div className="dock-row" role="group" aria-label="邀请与声音">
        {link && <div className="dock-group dock-links">
          <button type="button" className="button" aria-label="复制邀请" onClick={() => void copyInvite()}>
            <Icon name={inviteCopied ? 'check' : 'link'} size={16}/><span role="status">{inviteCopied ? '链接已复制' : '复制邀请'}</span>
          </button>
          <button type="button" className="button" aria-haspopup="dialog" onClick={() => setInviteOpen('qr')}><Icon name="qr" size={16}/>二维码</button>
        </div>}
        <div className="dock-group dock-audio">
          <button type="button" className={`button${microphoneOn ? ' dock-accent' : ''}`} aria-pressed={microphoneOn}
            aria-label="麦克风" title={!local ? '开始共享后可开启麦克风' : microphoneOn ? '关闭麦克风' : '开启麦克风'}
            disabled={!local || busy || microphoneBusy || !microphoneSupported || (!state.online && !microphoneOn)} onClick={() => void toggleMicrophone()}>
            <Icon name="mic" size={16}/>{microphoneBusy ? '正在切换…' : microphoneOn ? '麦克风开' : '麦克风关'}
          </button>
          <VolumeControl label="麦克风音量" volume={microphoneVolume} onChange={changeMicrophoneVolume} disabled={!microphoneOn}/>
          <VolumeControl label="播放音量" volume={playbackVolume} onChange={setPlaybackVolume}/>
        </div>
      </div>
    </footer>

    {inviteOpen && link && <InviteDialog link={link} initialQr={inviteOpen === 'qr'} onClose={() => setInviteOpen(null)}/>}
    {diagnostics && <ConnectionDiagnostics state={state} focusMember={diagnostics.memberId} onClose={() => setDiagnostics(null)}
      onSetRelayTest={(memberId, relayOnly) => connection?.setRelayTest(memberId, relayOnly) ?? false}/>}
    {danmakuOpen && <DanmakuSettings preferences={danmaku} onChange={updateDanmaku} onClose={() => setDanmakuOpen(false)}/>}
    {sourceOpen && <Modal title="选择共享来源" icon="share" onClose={() => setSourceOpen(false)}>
      <p>浏览器来源仅供观看。本机主屏共享后，访客可以申请控制，每次都须由你允许。</p>
      {nativeBusy && captureSupported && <p role="status">{nativeStopping ? '正在等待本机主屏停止…' : '切换到浏览器来源前，需要先停止本机主屏共享。'}</p>}
      {nativeBusy && (notice || state.error) && <p role="status">{notice || state.error}</p>}
      <div className="modal-actions">
        {captureSupported && (nativeBusy
          ? <button type="button" className="button" disabled={!state.online || nativeStopping} onClick={stopNative}>停止本机共享以切换</button>
          : <button type="button" className="button" disabled={busy || !state.online} onClick={() => { setSourceOpen(false); void startCapture(); }}>浏览器共享（仅观看）</button>)}
        {nativeAvailable && <button type="button" className="button primary" disabled={nativeBusy || busy || !state.online}
          onClick={() => { setSourceOpen(false); void startNativeCapture(); }}>本机主屏（可申请远控）</button>}
      </div>
    </Modal>}
    {nativeAvailable && adminFallbackId && <Modal title="以管理员权限共享主屏？" icon="alert"
      onClose={() => connection?.cancelAdminFallback(adminFallbackId)}>
      <p>Windows 未提供普通权限关联令牌。继续后仅本次共享可使用管理员权限，获批访客可以操作以管理员权限运行的应用。</p>
      <p>访客仍需逐次获得你的批准。只允许你信任的人操作；本机可按 Ctrl+Alt+F10 急停。</p>
      <div className="modal-actions">
        <button type="button" className="button" onClick={() => connection?.cancelAdminFallback(adminFallbackId)}>取消</button>
        <button type="button" className="button primary" disabled={!state.online || busy || nativeBusy}
          onClick={() => void startNativeCapture(adminFallbackId)}>确认使用管理员权限</button>
      </div>
    </Modal>}
    {confirmOverflow && <Modal title={`当前已有 ${STANDARD_SHARES} 路标准共享`} icon="alert" onClose={cancelOverflow}>
      <p>继续后不保证共享质量。其他成员可按需观看。连接或设备负载偏高时，优先保护已在播放的画面。</p>
      <div className="modal-actions">
        <button type="button" className="button" onClick={cancelOverflow}>取消超额共享</button>
        <button type="button" className="button primary" disabled={!state.online || busy} onClick={() => void startCapture(true)}>继续并选择来源</button>
      </div>
    </Modal>}
  </div>;
}
