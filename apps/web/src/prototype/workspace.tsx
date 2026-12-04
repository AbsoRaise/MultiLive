import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { DemoRoom, Member, Message, Share } from './model';
import { maxMembers } from './model';
import { Avatar, Icon, Screen, ScreenSource } from './ui';

export type Tab = 'chat' | 'members';
export type Layout = 'focus' | 'grid';
export type Network = 'healthy' | 'limited';

export function Player({ share, author, stream, fileUrl, onQuality, onStopWatching, pinned, pending, local, onNotice }: {
  share: Share; author?: Member; stream: MediaStream | null; fileUrl: string; pinned: boolean; pending: boolean; local: boolean;
  onQuality: () => void; onStopWatching?: () => void; onNotice: (message: string) => void;
}) {
  const [listening, setListening] = useState(false);
  const panel = useRef<HTMLElement>(null);
  const ambient = useRef<HTMLAudioElement>(null);
  async function toggleAudio() {
    if (listening) { ambient.current?.pause(); setListening(false); return; }
    try {
      if (ambient.current) {
        ambient.current.volume = 0.28;
        await ambient.current.play();
      }
      setListening(true);
    } catch { onNotice('当前无法播放共享音频，请重试。'); }
  }

  async function fullscreen() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else if (panel.current?.requestFullscreen) await panel.current.requestFullscreen();
      else onNotice('当前浏览器不支持全屏。');
    } catch { onNotice('当前浏览器不支持全屏。'); }
  }

  return <article className={`player${pinned ? ' player-pinned' : ''}`} ref={panel}>
    <div className="player-media">
      <Screen key={share.source} share={share} stream={stream} fileUrl={fileUrl} muted={local || !listening} onError={() => onNotice('当前画面无法播放，请尝试切换来源。')}/>
      <span className="live-badge"><i/>{local ? '本地预览' : '正在共享'}</span>
      {pinned && <span className="hd-mark">HD</span>}
    </div>
    <div className="player-bar">
      {author && <Avatar member={author}/>}
      <div className="player-caption"><strong title={share.title}>{share.title}</strong><span>{author?.name && `${author.name} · `}<ScreenSource share={share}/></span></div>
      <div className="player-actions">
        {!local && <button type="button" className={`quality-button${pinned ? ' quality-on' : ''}`} aria-pressed={pinned} aria-label={`${pending ? '取消高清申请' : pinned ? '取消高清' : '高清观看'} ${share.title}`} onClick={onQuality}><span>HD</span><b>{pending ? '评估中' : pinned ? '已固定' : '高清'}</b></button>}
        {!local && share.audio && <button type="button" className="icon-button player-icon" aria-label={listening ? '静音' : '播放声音'} title={listening ? '静音' : '播放声音'} onClick={() => void toggleAudio()}><Icon name={listening ? 'volume' : 'muted'} size={17}/></button>}
        {onStopWatching && <button type="button" className="icon-button player-icon" aria-label="停止观看超额画面" title="停止观看超额画面" onClick={onStopWatching}><Icon name="close" size={17}/></button>}
        <button type="button" className="icon-button player-icon" aria-label="全屏" title="全屏" onClick={() => void fullscreen()}><Icon name="fullscreen" size={16}/></button>
      </div>
    </div>
    {!local && !stream && share.audio && <audio ref={ambient} src={new URL('./assets/ambient.wav', import.meta.url).href} preload="none" loop/>}
  </article>;
}

export function Thumbnail({ share, selected, pinned, onSelect, stream, fileUrl }: {
  share: Share; selected: boolean; pinned: boolean; onSelect: () => void; stream: MediaStream | null; fileUrl: string;
}) {
  return <button type="button" className={`thumbnail${selected ? ' thumbnail-current' : ''}`} onClick={onSelect} aria-label={`查看 ${share.title}`} aria-pressed={selected}>
    <div className="thumb-art"><Screen key={share.source} share={share} stream={stream} fileUrl={fileUrl}/>{(pinned || selected) && <span>{pinned ? 'HD' : '主画面'}</span>}</div>
    <span className="thumb-title"><i/><span title={share.title}>{share.title}</span></span>
    <span className="thumb-source"><ScreenSource share={share}/></span>
  </button>;
}

export const reactions = ['👍', '❤️', '👏', '😂', '🎉', '👀'];

export function Sidebar({ room, self, messages, tab, setTab, onSend, onRemove, owner }: {
  room: DemoRoom; self: Member; messages: Message[]; tab: Tab; setTab: (tab: Tab) => void;
  onSend: (text: string) => void;
  onRemove: (member: Member) => void; owner: boolean;
}) {
  const [draft, setDraft] = useState('');
  const [emoji, setEmoji] = useState(false);
  const [memberMenu, setMemberMenu] = useState('');
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => { if (list.current) list.current.scrollTop = list.current.scrollHeight; }, [messages, tab]);
  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft.trim()) return;
    onSend(draft.trim());
    setDraft('');
  }

  return <aside className="side-panel" aria-label="房间互动">
    <div className="side-tabs" role="tablist" aria-label="房间面板" onKeyDown={(event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      const next = tab === 'chat' ? 'members' : 'chat';
      setTab(next);
      document.getElementById(`tab-${next}`)?.focus();
    }}>
      <button type="button" role="tab" id="tab-chat" aria-controls="side-chat" aria-selected={tab === 'chat'} tabIndex={tab === 'chat' ? 0 : -1} onClick={() => setTab('chat')}><Icon name="chat"/>聊天室</button>
      <button type="button" role="tab" id="tab-members" aria-controls="side-members" aria-selected={tab === 'members'} tabIndex={tab === 'members' ? 0 : -1} onClick={() => setTab('members')}><Icon name="people"/>成员 <span className="tab-count">{room.members.length}</span></button>
    </div>
    <section className="side-content" id="side-chat" role="tabpanel" aria-labelledby="tab-chat" hidden={tab !== 'chat'}>
      <div className="chat-scroll" ref={list}>
        <div className="chat-divider"><span>房间消息</span></div>
        {messages.length === 0 && <p className="chat-empty">发条消息和大家打个招呼。</p>}
        <ol className="messages" aria-live="polite" aria-label="聊天记录">
          {messages.map((message) => <li key={message.id} className={message.author.id === self.id ? 'own-message' : ''}>
            <Avatar member={message.author}/><div className="message-body"><div className="message-meta"><strong>{message.author.name}</strong><time>{message.time}</time></div><p>{message.body}</p></div>
          </li>)}
        </ol>
      </div>
      <form className="chat-form" onSubmit={send}>
        {emoji && <div className="emoji-picker" aria-label="快捷表情">{reactions.map((reaction) => <button type="button" key={reaction} onClick={() => { onSend(reaction); setEmoji(false); }}>{reaction}</button>)}</div>}
        <div className="composer">
          <input value={draft} maxLength={500} aria-label="聊天消息" placeholder="发条消息…" onChange={(event) => setDraft(event.target.value)}/>
          <button type="button" className="icon-button" aria-label="快捷表情" aria-expanded={emoji} onClick={() => setEmoji(!emoji)}><Icon name="smile" size={17}/></button>
          <button type="submit" className="send-button" aria-label="发送消息" disabled={!draft.trim()}><Icon name="send" size={16}/></button>
        </div>
        <p>聊天记录仅在本次会话中显示</p>
      </form>
    </section>
    <section className="side-content member-content" id="side-members" role="tabpanel" aria-labelledby="tab-members" hidden={tab !== 'members'}>
      <p className="members-heading">在线成员 <span>{room.members.length} / {maxMembers}</span></p>
      <ul className="members-list">{room.members.map((member) => {
        const sharing = room.shares.some((share) => share.memberId === member.id);
        return <li key={member.id}><Avatar member={member}/><div className="member-summary"><strong>{member.name}{member.id === self.id && <small>（我）</small>}</strong><span>{sharing ? '正在共享' : '在线'}</span></div>
          {member.id === room.owner && <span className="owner-tag"><Icon name="crown" size={14}/>房主</span>}
          {owner && member.id !== self.id && <div className="member-actions">
            <button type="button" className="icon-button" aria-label={`成员操作 ${member.name}`} aria-expanded={memberMenu === member.id} onClick={() => setMemberMenu(memberMenu === member.id ? '' : member.id)}><Icon name="more" size={16}/></button>
            {memberMenu === member.id && <div className="popover member-popover"><button type="button" className="danger-text" onClick={() => { setMemberMenu(''); onRemove(member); }}>移除成员</button></div>}
          </div>}
        </li>;
      })}</ul>
    </section>
  </aside>;
}
