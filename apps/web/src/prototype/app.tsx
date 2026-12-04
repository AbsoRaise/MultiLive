import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import type { DemoRoom, Member, Message, Preferences, Session, Share, Source } from './model';
import { createMember, createRoom, findRoom, makeMessage, maxMembers, readPreferences, readRoom, readSession, removeMember, removeShares, roomCode, roomKey, sampleMessages, savePreferences, saveRoom, saveSession, sourceNames, standardCapacity } from './model';
import { ConnectionPanel, InvitePanel, PreferencesPanel } from './panels';
import type { Route } from './panels';
import { Avatar, Brand, Icon, Modal } from './ui';
import { Player, Sidebar, Thumbnail, reactions } from './workspace';
import type { Layout, Network, Tab } from './workspace';
import './prototype.css';

type Dialog = 'invite' | 'connection' | 'preferences' | 'rename' | 'share' | 'overflow' | 'leave' | 'close' | Member | null;
const inviteId = new URLSearchParams(location.hash.slice(1)).get('invite');
const lobbyQuery = new URLSearchParams(location.search).get('lobby');

function prototypeUrl(search = '', hash = '') {
  const url = new URL(location.href);
  url.search = search;
  url.hash = hash;
  return url.href;
}

const sourceOptions = [
  { type: 'window', icon: 'window', detail: '只分享选中的应用窗口' },
  { type: 'monitor', icon: 'monitor', detail: '分享一块显示器及其可见内容' },
  { type: 'browser', icon: 'browser', detail: '只分享选中的一个标签页' },
  { type: 'camera', icon: 'camera', detail: '使用浏览器授权的摄像头' },
  { type: 'file', icon: 'file', detail: '从设备选择视频文件' },
] as const;

function readableCaptureTitle(track: MediaStreamTrack | undefined) {
  const label = track?.label.trim();
  // Some capture tracks expose internal identifiers such as window:42:0.
  if (!label || /^(?:current-)?(?:window|screen|monitor|web-contents-media-stream[-a-z]*|tab):/i.test(label)) return '';
  return label;
}

function loadVideoFile(url: string) {
  return new Promise<boolean>((resolve) => {
    const video = document.createElement('video');
    function finish(valid: boolean) {
      window.clearTimeout(timeout);
      video.onloadedmetadata = null;
      video.onerror = null;
      video.removeAttribute('src');
      video.load();
      resolve(valid);
    }
    const timeout = window.setTimeout(() => finish(false), 5000);
    video.preload = 'metadata';
    video.onloadedmetadata = () => finish(video.videoWidth > 0);
    video.onerror = () => finish(false);
    video.src = url;
  });
}

function initialState(): { room: DemoRoom | null; session: Session | null } {
  const session = readSession();
  if (inviteId) return { room: readRoom(inviteId), session: null };
  if (lobbyQuery !== null) return { room: null, session: null };
  const saved = session && readRoom(session.roomId);
  if (saved) return { room: saved, session };
  const self = createMember('访客', 0);
  const room = createRoom(self, true);
  return { room, session: { roomId: room.id, memberId: self.id } };
}

function App() {
  const [initial] = useState(initialState);
  const [room, setRoom] = useState(initial.room);
  const [session, setSession] = useState(initial.session);
  const [incoming, setIncoming] = useState(inviteId);
  const [lobbyMode, setLobbyMode] = useState<'create' | 'join'>(inviteId || lobbyQuery === 'join' ? 'join' : 'create');
  const [address, setAddress] = useState('');
  const [name, setName] = useState('');
  const [roomName, setRoomName] = useState('');
  const [dialog, setDialog] = useState<Dialog>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [notice, setNotice] = useState('');
  const [preferences, setPreferences] = useState(readPreferences);
  const [layout, setLayout] = useState<Layout>(preferences.layout);
  const [tab, setTab] = useState<Tab>('chat');
  const [network, setNetwork] = useState<Network>('healthy');
  const [route, setRoute] = useState<Route>('local');
  const [selected, setSelected] = useState('');
  const [pinned, setPinned] = useState<string[]>([]);
  const [pendingQuality, setPendingQuality] = useState<string[]>([]);
  const [subscribed, setSubscribed] = useState<string[]>([]);
  const [source, setSource] = useState<Source>('window');
  const [shareTitle, setShareTitle] = useState('');
  const [localSourceTitle, setLocalSourceTitle] = useState('');
  const [shareAudio, setShareAudio] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [fileUrl, setFileUrl] = useState('');
  const [reaction, setReaction] = useState<Message | null>(null);
  const [messages, setMessages] = useState<Message[]>(initial.room?.demo ? sampleMessages : []);
  const broadcast = useRef<BroadcastChannel>(null);
  const capture = useRef<MediaStream>(null);
  const captureFile = useRef('');
  const fileInput = useRef<HTMLInputElement>(null);
  const qualityTimers = useRef(new Map<string, number>());
  const currentNetwork = useRef<Network>('healthy');
  const roomId = room?.id;
  const self = room?.members.find((member) => member.id === session?.memberId);
  const active = Boolean(session && self && !room?.closed);
  const owner = Boolean(active && room?.owner === self?.id);
  const localShare = room?.shares.find((share) => share.memberId === self?.id);
  const standard = room?.shares.filter((share) => share.tier === 'standard') ?? [];
  const overflow = room?.shares.filter((share) => share.tier === 'overflow') ?? [];
  const visible = [...standard, ...overflow.filter((share) => share.id === localShare?.id || subscribed.includes(share.id))].map((share) => {
    const defaultTitle = share.title === '我的预览' ? (share.source ? sourceNames[share.source] : '共享画面') : share.title;
    const title = share.customTitle || (share.id === localShare?.id ? localSourceTitle : '') || defaultTitle;
    return title === share.title ? share : { ...share, title };
  });
  const availableOverflow = overflow.filter((share) => !visible.some(({ id }) => id === share.id));
  const focused = visible.find((share) => share.id === selected) ?? visible[0];
  const activePins = pinned.filter((id) => visible.some((share) => share.id === id));
  const focusIds = new Set([...activePins, focused?.id]);
  const focusOrder = [...activePins, focused?.id];
  const players = layout === 'grid' ? visible : [...visible.filter((share) => focusIds.has(share.id))].sort((a, b) => focusOrder.indexOf(a.id) - focusOrder.indexOf(b.id));
  const inviteLink = room ? prototypeUrl('', `invite=${room.id}`) : '';

  useEffect(() => {
    if (!roomId) return;
    const sync = (event: StorageEvent) => {
      if (event.key === roomKey(roomId)) setRoom(readRoom(roomId));
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, [roomId]);

  useEffect(() => {
    if (!session || !initial.room || session.roomId !== initial.room.id) return;
    if (!readRoom(session.roomId)) saveRoom(initial.room);
    saveSession(session);
  }, [session, initial]);

  useEffect(() => {
    if (!roomId || !active || typeof BroadcastChannel === 'undefined') return;
    const channel = new BroadcastChannel(roomKey(roomId));
    broadcast.current = channel;
    channel.onmessage = ({ data }: MessageEvent<Message>) => receiveMessage(data);
    return () => { broadcast.current = null; channel.close(); };
  }, [roomId, active]);

  useEffect(() => {
    const timers = qualityTimers.current;
    return () => {
      timers.forEach((timer) => window.clearTimeout(timer));
      timers.clear();
    };
  }, [roomId, active]);

  useEffect(() => {
    if (!active) releaseCapture();
    return () => releaseCapture();
  }, [active]);

  useEffect(() => {
    if (!notice) return;
    const timeout = window.setTimeout(() => setNotice(''), 5200);
    return () => window.clearTimeout(timeout);
  }, [notice]);

  useEffect(() => {
    if (!settingsOpen) return;
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Element && !event.target.closest('.room-popover-anchor')) setSettingsOpen(false);
    };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') setSettingsOpen(false); };
    window.addEventListener('pointerdown', dismiss);
    window.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('pointerdown', dismiss);
      window.removeEventListener('keydown', escape);
    };
  }, [settingsOpen]);

  function commit(change: (current: DemoRoom) => DemoRoom) {
    if (!room) return;
    const next = change(readRoom(room.id) ?? room);
    saveRoom(next);
    setRoom(next);
  }

  function enter(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const nickname = name.trim();
    if (!nickname) return;
    const invited = incoming ? readRoom(incoming) : lobbyMode === 'join' ? findRoom(address) : null;
    if (lobbyMode === 'join' && (!invited || invited.closed)) { setNotice('找不到此房间，或邀请已失效。'); return; }
    if (invited?.locked) { setNotice('房间已锁定，请联系房主。'); return; }
    if (invited && invited.members.length >= maxMembers) { setNotice('房间已满（最多 8 人）。'); return; }
    const member = createMember(nickname, invited?.members.length ?? 0);
    const next = invited ? { ...invited, members: [...invited.members, member] } : createRoom(member, false);
    enterRoom(next, member);
  }

  function enterRoom(next: DemoRoom, member: Member) {
    const nextSession = { roomId: next.id, memberId: member.id };
    saveRoom(next);
    saveSession(nextSession);
    setRoom(next);
    setSession(nextSession);
    setIncoming(null);
    setMessages(next.demo ? sampleMessages : []);
    setSelected('');
    setPinned([]);
    setPendingQuality([]);
    setSubscribed([]);
    setLayout(preferences.layout);
    setTab('chat');
    setReaction(null);
    setRoute('local');
    updateNetwork('healthy');
    setNotice('');
    history.replaceState(null, '', prototypeUrl());
  }

  function lobby() {
    releaseCapture();
    saveSession(null);
    setStream(null);
    setFileUrl('');
    setLocalSourceTitle('');
    setSession(null);
    setRoom(null);
    setIncoming(null);
    setAddress('');
    setLobbyMode('create');
    setDialog(null);
    setSettingsOpen(false);
    setNotice('');
    history.replaceState(null, '', prototypeUrl('lobby'));
  }

  function askToShare() {
    setConfirmed(false);
    setSource(localShare?.source ?? 'window');
    setShareTitle(localShare?.customTitle ?? '');
    setShareAudio(localShare?.audio ?? preferences.shareAudio);
    setDialog(!localShare && standard.length >= standardCapacity ? 'overflow' : 'share');
  }

  function releaseCapture() {
    capture.current?.getTracks().forEach((track) => track.stop());
    capture.current = null;
    if (captureFile.current) URL.revokeObjectURL(captureFile.current);
    captureFile.current = '';
  }

  function stopSharing() {
    if (!self) return;
    releaseCapture();
    setStream(null);
    setFileUrl('');
    setLocalSourceTitle('');
    commit((current) => removeShares(current, self.id));
    setNotice('已停止共享。');
  }

  async function startShare(input: 'demo' | 'native' | File) {
    if (!room || !self || busy) return;
    let nextStream: MediaStream | null = null;
    let nextFile = '';
    const screenSource = source !== 'camera' && source !== 'file';
    setBusy(true);
    setNotice('');
    try {
      if (input === 'native' && screenSource) {
        nextStream = await navigator.mediaDevices.getDisplayMedia({ video: { displaySurface: source }, audio: shareAudio });
      } else if (input === 'native' && source === 'camera') {
        nextStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      } else if (input instanceof File) {
        nextFile = URL.createObjectURL(input);
        if (!await loadVideoFile(nextFile)) throw new Error('Unsupported local video');
      }
      const latest = readRoom(room.id) ?? room;
      if (latest.closed || !latest.members.some((member) => member.id === self.id)) return;
      const existing = latest.shares.find((share) => share.memberId === self.id);
      const over = latest.shares.filter((share) => share.tier === 'standard').length >= standardCapacity;
      if (!existing && over && !confirmed) { setDialog('overflow'); return; }
      if (!existing && currentNetwork.current === 'limited') {
        setDialog(null);
        setNotice('当前连接负载偏高，暂无法开始共享。');
        return;
      }
      const track = nextStream?.getVideoTracks()[0];
      const picked = track?.getSettings().displaySurface;
      const actualSource = input !== 'native' || !screenSource ? source : picked === 'window' || picked === 'monitor' || picked === 'browser' ? picked : null;
      const id = existing?.id ?? crypto.randomUUID();
      const customTitle = shareTitle.trim();
      const share: Share = {
        id, memberId: self.id, title: actualSource ? sourceNames[actualSource] : '共享画面', source: actualSource,
        customTitle: customTitle || undefined,
        art: source === 'camera' ? 'design' : source === 'window' ? 'code' : source === 'browser' ? 'orbit' : 'valley',
        tier: existing?.tier ?? (over ? 'overflow' : 'standard'),
        audio: screenSource && (input === 'native' ? Boolean(nextStream?.getAudioTracks().length) : shareAudio),
      };
      const next = { ...latest, shares: existing ? latest.shares.map((item) => item.id === id ? share : item) : [...latest.shares, share] };
      saveRoom(next);
      setRoom(next);
      releaseCapture();
      const chosen = nextStream;
      capture.current = chosen;
      captureFile.current = nextFile;
      setStream(chosen);
      setFileUrl(nextFile);
      setLocalSourceTitle(input instanceof File ? input.name : readableCaptureTitle(track));
      track?.addEventListener('ended', () => {
        if (capture.current === chosen) stopSharing();
      }, { once: true });
      nextStream = null;
      nextFile = '';
      setSelected(id);
      setDialog(null);
      setNotice(input === 'native' && screenSource && shareAudio && !share.audio ? '所选来源没有可共享的音频，画面已开始共享。' : existing ? '已切换共享来源。' : '已开始共享。');
    } catch (error) {
      setDialog(null);
      if (error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'AbortError')) {
        setNotice(localShare ? '未切换来源，原画面继续共享。' : '未开始共享，可以重新选择来源。');
      } else if (source === 'camera') setNotice('无法开启摄像头，请检查设备和浏览器权限。');
      else if (source === 'file') setNotice('无法播放这个视频文件，请改用浏览器支持的格式。');
      else setNotice('浏览器无法读取所选来源，请检查屏幕录制权限。');
    } finally {
      nextStream?.getTracks().forEach((track) => track.stop());
      if (nextFile) URL.revokeObjectURL(nextFile);
      setBusy(false);
    }
  }

  function toggleQuality(share: Share) {
    if (pinned.includes(share.id)) { setPinned((ids) => ids.filter((id) => id !== share.id)); return; }
    const timer = qualityTimers.current.get(share.id);
    if (timer !== undefined) {
      window.clearTimeout(timer);
      qualityTimers.current.delete(share.id);
      setPendingQuality((ids) => ids.filter((id) => id !== share.id));
      return;
    }
    setPendingQuality((ids) => [...ids, share.id]);
    qualityTimers.current.set(share.id, window.setTimeout(() => {
      qualityTimers.current.delete(share.id);
      setPendingQuality((ids) => ids.filter((id) => id !== share.id));
      if (currentNetwork.current === 'limited') setNotice('当前带宽或设备负载不足，暂无法切换高清。');
      else setPinned((ids) => [...ids, share.id]);
    }, 450));
  }

  function updateNetwork(next: Network) {
    currentNetwork.current = next;
    setNetwork(next);
  }

  function updatePreferences(next: Preferences) {
    if (next.layout !== preferences.layout) setLayout(next.layout);
    if (!next.motion) setReaction(null);
    setPreferences(next);
    savePreferences(next);
  }

  function watchOverflow(share: Share) {
    if (network === 'limited') { setNotice('当前负载偏高，暂无法打开超额画面。'); return; }
    setSubscribed([...subscribed, share.id]);
    setSelected(share.id);
  }

  function send(body: string) {
    if (!self) return;
    const message = makeMessage(self, body);
    receiveMessage(message);
    broadcast.current?.postMessage(message);
  }

  function receiveMessage(message: Message) {
    setMessages((previous) => [...previous.slice(-99), message]);
    if (reactions.includes(message.body)) setReaction(message);
  }

  const toast = notice && <div className="toast" role="status"><Icon name="signal" size={17}/>{notice}<button type="button" className="icon-button" aria-label="关闭提示" onClick={() => setNotice('')}><Icon name="close" size={16}/></button></div>;
  const motion = preferences.motion ? 'on' : 'off';

  if (session && !active) return <div className="prototype-page lobby-page" data-motion={motion}>
    <header className="app-header"><Brand/></header>
    <main className="lobby-center"><div className="entry-card"><span className="modal-icon"><Icon name="leave" size={24}/></span>
      <h1>{room?.closed ? '房间已关闭' : '你已离开房间'}</h1><p>{room?.closed ? '共享与聊天会话已结束。' : '如需重新加入，请联系房主获取邀请。'}</p>
      <button type="button" className="button primary" onClick={lobby}>返回大厅<Icon name="arrow"/></button></div></main>
  </div>;

  if (!room || !self || !session) return <div className="prototype-page lobby-page" data-motion={motion}>
    <header className="app-header"><Brand/><span className="prototype-label">交互原型</span></header>
    <main className="lobby-center"><form className="entry-card" onSubmit={enter}>
      <span className="modal-icon"><Icon name={lobbyMode === 'join' ? 'link' : 'share'} size={24}/></span>
      <h1>{lobbyMode === 'join' ? '连接共享房间' : '创建共享房间'}</h1>
      <p>{incoming && room && !room.closed ? `你收到了一份来自「${room.title}」的邀请。` : lobbyMode === 'join' ? '使用房主发来的房间号或邀请链接。' : '输入昵称，开始本次共享会话。'}</p>
      {!incoming && <div className="panel-segments" role="group" aria-label="进入方式">
        <button type="button" aria-pressed={lobbyMode === 'create'} onClick={() => { setLobbyMode('create'); setNotice(''); }}>新建房间</button>
        <button type="button" aria-pressed={lobbyMode === 'join'} onClick={() => { setLobbyMode('join'); setNotice(''); }}>连接房间</button>
      </div>}
      {lobbyMode === 'join' && !incoming && <div className="lobby-address">
        <label htmlFor="room-address">房间号或邀请链接</label>
        <input id="room-address" autoComplete="off" spellCheck={false} placeholder="输入 6 位房间号或粘贴链接" value={address} onChange={(event) => setAddress(event.target.value)} required/>
      </div>}
      <label htmlFor="prototype-name">昵称</label>
      <input id="prototype-name" autoComplete="nickname" maxLength={24} placeholder="怎么称呼你？" value={name} onChange={(event) => setName(event.target.value)} required/>
      <button className="button primary" disabled={!name.trim() || (lobbyMode === 'join' && !incoming && !address.trim())}>{lobbyMode === 'join' ? '加入房间' : '创建房间'}<Icon name="arrow"/></button>
      {incoming ? <button type="button" className="button ghost" onClick={lobby}>返回大厅</button> : lobbyMode === 'create' && <button type="button" className="button ghost" onClick={() => {
        const member = createMember(name.trim() || '访客', 0);
        enterRoom(createRoom(member, true), member);
      }}>打开示例房间</button>}
    </form></main>{toast}
  </div>;

  const nativeAvailable = source === 'file' || (source === 'camera' ? typeof navigator.mediaDevices?.getUserMedia === 'function' : typeof navigator.mediaDevices?.getDisplayMedia === 'function');
  return <div className="prototype-page" data-motion={motion}>
    <header className="app-header">
      <div className="header-brand"><Brand/><span className="prototype-label">交互原型</span></div>
      <div className="header-actions">
        <button type="button" className={`connection ${network}`} aria-label="连接状态" aria-haspopup="dialog" onClick={() => setDialog('connection')}><i/><span>{network === 'healthy' ? '房间连接' : '连接受限'}</span><Icon name="route" size={16}/></button>
      </div>
    </header>

    <main className="room-shell">
      <div className="room-heading">
        <div><button type="button" className="room-id" aria-label={`邀请与房间号 ${roomCode(room.id)}`} onClick={() => setDialog('invite')}><Icon name={room.locked ? 'lock' : 'window'} size={15}/><span>{room.locked ? '房间已锁定' : '房间号'}<i/>{roomCode(room.id)}</span></button><h1>{room.title}</h1></div>
        <button type="button" className="presence-button" aria-label={`查看在线成员 ${room.members.length}/${maxMembers}`} onClick={() => {
          setTab('members');
          if (window.matchMedia('(max-width: 940px)').matches) document.querySelector('.side-panel')?.scrollIntoView({ block: 'nearest' });
        }}><span className="avatar-stack">{room.members.slice(0, 4).map((member) => <Avatar key={member.id} member={member}/>)}</span><span><b>{room.members.length}</b> / {maxMembers} 在线</span></button>
      </div>

      <div className="workspace">
        <section className="stage" aria-label="观看区">
          <div className="stage-heading">
            <div className="stage-title"><Icon name="monitor" size={19}/><h2>共享画面</h2><span>{visible.length} 路</span></div>
            <div className="layout-toggle" aria-label="画面布局">
              <button type="button" aria-label="主画面布局" title="主画面布局" aria-pressed={layout === 'focus'} onClick={() => setLayout('focus')}><Icon name="focus" size={17}/></button>
              <button type="button" aria-label="网格布局" title="网格布局" aria-pressed={layout === 'grid'} onClick={() => setLayout('grid')}><Icon name="grid" size={17}/></button>
            </div>
          </div>
          {players.length > 0 ? <div className={`players${players.length > 1 ? ' players-multi' : ''}`}>
            {players.map((share) => <Player key={share.id} share={share} author={room.members.find((member) => member.id === share.memberId)}
              stream={share.id === localShare?.id ? stream : null} fileUrl={share.id === localShare?.id ? fileUrl : ''} local={share.id === localShare?.id} pinned={activePins.includes(share.id)} pending={pendingQuality.includes(share.id)}
              onQuality={() => toggleQuality(share)} onNotice={setNotice}
              onStopWatching={share.tier === 'overflow' && share.id !== localShare?.id ? () => {
                if (qualityTimers.current.has(share.id)) toggleQuality(share);
                setSubscribed(subscribed.filter((id) => id !== share.id));
                setPinned(pinned.filter((id) => id !== share.id));
                if (selected === share.id) setSelected('');
              } : undefined}/>)}
            {preferences.motion && reaction && <span className="stage-reaction" key={reaction.id} aria-hidden="true" onAnimationEnd={() => setReaction(null)}>{reaction.body}</span>}
          </div> : <div className="stage-empty"><span className="modal-icon"><Icon name="monitor" size={25}/></span><strong>还没有人在共享</strong><p>共享屏幕，或邀请其他成员加入。</p></div>}

          {visible.length > 0 && <section className="preview-section" aria-label="缩略画面">
            <div className="preview-heading"><h3>全部画面</h3><span><span>{standard.length}/{standardCapacity} 路标准共享</span>{overflow.length > 0 && <> <i/> <span>{overflow.length} 路超额</span></>}{activePins.length > 0 && <> <i/> <span>{activePins.length} 路高清</span></>}</span></div>
            <div className="thumbnails">{visible.map((share) => <Thumbnail key={share.id} share={share} stream={share.id === localShare?.id ? stream : null} fileUrl={share.id === localShare?.id ? fileUrl : ''} selected={focused?.id === share.id} pinned={activePins.includes(share.id)} onSelect={() => { setSelected(share.id); setLayout('focus'); }}/>)}</div>
          </section>}
          {availableOverflow.length > 0 && <div className="overflow-list"><span>可选的超额共享</span>{availableOverflow.map((share) => <button type="button" className="button" key={share.id} onClick={() => watchOverflow(share)}>观看 {room.members.find((member) => member.id === share.memberId)?.name}</button>)}</div>}
        </section>

        <Sidebar key={room.id} room={room} self={self} tab={tab} setTab={setTab} messages={messages} onSend={send} owner={owner} onRemove={setDialog}/>
      </div>
    </main>

    <footer className="control-dock">
      <div className="dock-self"><Avatar member={self}/><div><strong>{self.name}{owner && <Icon name="crown" size={14}/>}</strong><span>{localShare ? '正在共享' : '你在房间中'}</span></div></div>
      <div className="dock-center">
        {localShare ? <><button type="button" className="button primary" onClick={askToShare}><Icon name="swap"/>切换来源</button><button type="button" className="button danger stop-button" onClick={stopSharing}><Icon name="stop"/>停止共享</button></>
          : <button type="button" className="button primary" onClick={askToShare}><Icon name="share"/>共享屏幕</button>}
        <button type="button" className="button dock-invite" onClick={() => setDialog('invite')}><Icon name="userPlus" size={17}/>邀请成员</button>
      </div>
      <div className="dock-right">
        {owner ? <div className="room-popover-anchor">
          <button type="button" className="icon-button room-settings" aria-label="房间设置" title="房间设置" aria-expanded={settingsOpen} onClick={() => setSettingsOpen(!settingsOpen)}><Icon name="sliders" size={19}/></button>
          {settingsOpen && <div className="popover settings-popover"><strong>房间设置</strong>
            <button type="button" onClick={() => { setSettingsOpen(false); setDialog('preferences'); }}><Icon name="sliders" size={16}/>播放设置</button>
            <button type="button" onClick={() => { setRoomName(room.title); setSettingsOpen(false); setDialog('rename'); }}><Icon name="window" size={16}/>编辑房间名称</button>
            <button type="button" onClick={() => { commit((current) => ({ ...current, locked: !current.locked })); setSettingsOpen(false); setNotice(room.locked ? '房间已解锁。' : '房间已锁定，现有成员可继续使用。'); }}><Icon name={room.locked ? 'unlock' : 'lock'} size={16}/>{room.locked ? '解锁房间' : '锁定房间'}</button>
            <button type="button" className="danger-text" onClick={() => { setSettingsOpen(false); setDialog('close'); }}><Icon name="stop" size={16}/>关闭房间</button>
          </div>}
        </div> : <button type="button" className="icon-button room-settings" aria-label="播放设置" title="播放设置" onClick={() => setDialog('preferences')}><Icon name="sliders" size={19}/></button>}
        <button type="button" className="button leave-button" onClick={() => setDialog('leave')}><Icon name="leave" size={17}/><span>离开房间</span></button>
      </div>
    </footer>

    {dialog === 'invite' && <InvitePanel link={inviteLink} code={roomCode(room.id)} title={room.title} locked={room.locked} onClose={() => setDialog(null)}/>}
    {dialog === 'connection' && <ConnectionPanel route={route} network={network} onRoute={setRoute} onClose={() => setDialog(null)} onNetwork={(next) => {
      updateNetwork(next);
      setDialog(null);
      setNotice(next === 'healthy' ? '连接已恢复，可以重试高清或超额订阅。' : '连接受限，优先保留当前播放的画面。');
    }}/>}
    {dialog === 'preferences' && <PreferencesPanel preferences={preferences} onChange={updatePreferences} onClose={() => setDialog(null)}/>}
    {dialog === 'rename' && <Modal title="编辑房间名称" onClose={() => setDialog(null)}>
      <form className="rename-form" onSubmit={(event) => {
        event.preventDefault();
        if (!roomName.trim()) return;
        commit((current) => ({ ...current, title: roomName.trim() }));
        setDialog(null);
        setNotice('房间名称已更新。');
      }}><label htmlFor="room-name">房间名称</label><input id="room-name" maxLength={24} value={roomName} onChange={(event) => setRoomName(event.target.value)} required/>
        <div className="modal-actions"><button type="button" className="button" onClick={() => setDialog(null)}>取消</button><button className="button primary" disabled={!roomName.trim()}>保存名称</button></div>
      </form>
    </Modal>}
    {dialog === 'overflow' && <Modal title="当前已有 4 人共享" icon="alert" onClose={() => setDialog(null)}>
      <p>继续后不保证共享质量。新画面会进入可选列表，由成员按需观看。</p>
      <div className="modal-actions"><button type="button" className="button" onClick={() => setDialog(null)}>取消</button><button type="button" className="button primary" onClick={() => { setConfirmed(true); setDialog('share'); }}>继续共享</button></div>
    </Modal>}
    {dialog === 'share' && <Modal title={localShare ? '切换共享来源' : '选择共享来源'} icon="share" onClose={() => { if (!busy) setDialog(null); }}>
      <p>可试用演示画面，或预览浏览器授权的来源。真实画面只在当前标签页显示。</p>
      <fieldset className="source-options" disabled={busy}><legend className="sr-only">共享来源</legend>{sourceOptions.map((option) => <label key={option.type} className={option.type === source ? 'source-selected' : ''}>
        <Icon name={option.icon}/><span><strong>{sourceNames[option.type]}</strong><small>{option.detail}</small></span><input type="radio" name="source" value={option.type} checked={option.type === source} onChange={() => setSource(option.type)}/>
      </label>)}</fieldset>
      <div className="share-name">
        <label htmlFor="share-name">共享名称（可选）</label>
        <input id="share-name" maxLength={64} value={shareTitle} disabled={busy} placeholder="例如：Visual Studio Code" onChange={(event) => setShareTitle(event.target.value)}/>
        <small>填写的名称会显示给房间成员。</small>
      </div>
      {source !== 'camera' && source !== 'file' && <label className="audio-check"><input type="checkbox" checked={shareAudio} disabled={busy} onChange={(event) => setShareAudio(event.target.checked)}/>请求共享音频</label>}
      <input className="sr-only" hidden type="file" accept="video/*,.mp4,.webm,.mov,.ogv" ref={fileInput} onChange={(event) => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = '';
        if (file) void startShare(file);
      }}/>
      <div className="modal-actions"><button type="button" className="button" disabled={busy || !nativeAvailable} onClick={() => {
        if (source === 'file') fileInput.current?.click(); else void startShare('native');
      }}>{busy ? '正在打开来源…' : source === 'file' ? '选择视频文件' : source === 'camera' ? '开启摄像头' : '浏览器选屏'}</button><button type="button" className="button primary" disabled={busy} onClick={() => void startShare('demo')}>{localShare ? '切换演示来源' : '开始演示共享'}</button></div>
    </Modal>}
    {dialog === 'leave' && <Modal title="离开房间？" icon="leave" onClose={() => setDialog(null)}>
      <p>你的共享会随离开停止。</p><div className="modal-actions"><button type="button" className="button" onClick={() => setDialog(null)}>继续留在房间</button><button type="button" className="button danger" onClick={() => { commit((current) => removeMember(current, self.id)); lobby(); }}>确认离开</button></div>
    </Modal>}
    {dialog === 'close' && <Modal title="关闭房间？" icon="alert" onClose={() => setDialog(null)}>
      <p>所有成员都会离开房间，现有邀请链接将失效。</p><div className="modal-actions"><button type="button" className="button" onClick={() => setDialog(null)}>取消</button><button type="button" className="button danger" onClick={() => { commit((current) => ({ ...current, closed: true, shares: [] })); setDialog(null); }}>确认关闭</button></div>
    </Modal>}
    {dialog && typeof dialog === 'object' && <Modal title={`移除「${dialog.name}」？`} icon="people" onClose={() => setDialog(null)}>
      <p>该成员将离开房间，对应的共享也会停止。</p><div className="modal-actions"><button type="button" className="button" onClick={() => setDialog(null)}>取消</button><button type="button" className="button danger" onClick={() => { commit((current) => removeMember(current, dialog.id)); setDialog(null); }}>确认移除</button></div>
    </Modal>}
    {toast}
  </div>;
}

createRoot(document.getElementById('root')!).render(<App/>);
