import { useEffect, useRef, useState } from 'react';
import type { FormEvent, Ref } from 'react';
import { CHAT_HISTORY_LIMIT, CHAT_TEXT_LIMIT } from '@multi-live/protocol';
import type { ChatMessage, Member } from '@multi-live/protocol';
import { Avatar, Icon } from '../../components/ui';

export type SidebarTab = 'chat' | 'members';
const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' });

export function RoomSidebar({ panelRef, tab, onTab, members, selfId, chat, chatError, online, onSend }: {
  panelRef: Ref<HTMLElement>;
  tab: SidebarTab;
  onTab: (tab: SidebarTab) => void;
  members: Member[];
  selfId: string;
  chat: ChatMessage[];
  chatError: string;
  online: boolean;
  onSend: (text: string) => boolean;
}) {
  const [draft, setDraft] = useState('');
  const [sendError, setSendError] = useState('');
  const scroll = useRef<HTMLDivElement>(null);
  const tabs = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (tab === 'chat' && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [chat, tab]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!online || !draft.trim()) return;
    if (!onSend(draft)) {
      setSendError('消息未发送，请检查连接后重试。');
      return;
    }
    setSendError('');
    setDraft('');
  }

  return <aside className="side-panel" aria-label="房间互动" id="room-sidebar" ref={panelRef} tabIndex={-1}>
    <div className="side-tabs" role="tablist" aria-label="房间互动" ref={tabs} onKeyDown={(event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === 'Home' ? 'chat' : event.key === 'End' ? 'members' : tab === 'chat' ? 'members' : 'chat';
      onTab(next);
      tabs.current?.querySelector<HTMLButtonElement>(`#room-tab-${next}`)?.focus();
    }}>
      <button type="button" role="tab" id="room-tab-chat" aria-selected={tab === 'chat'} aria-controls="room-chat" tabIndex={tab === 'chat' ? 0 : -1} onClick={() => onTab('chat')}><Icon name="chat"/>聊天室</button>
      <button type="button" role="tab" id="room-tab-members" aria-selected={tab === 'members'} aria-controls="room-members" tabIndex={tab === 'members' ? 0 : -1} onClick={() => onTab('members')}><Icon name="people"/>成员 <span className="tab-count">{members.length}</span></button>
    </div>
    <section className="side-content" role="tabpanel" id="room-chat" aria-labelledby="room-tab-chat" hidden={tab !== 'chat'}>
      <div className="chat-scroll" ref={scroll}>
        <div className="chat-divider">房间消息</div>
        {chat.length === 0 && <p className="chat-empty">发条消息和大家打个招呼。</p>}
        <ol className="chat-messages" aria-label="聊天记录" aria-live="polite" aria-relevant="additions">
          {chat.map((entry) => <li key={entry.id} className={entry.author.id === selfId ? 'own-message' : ''}>
            <Avatar member={entry.author}/>
            <div className="chat-body"><div className="chat-meta"><strong>{entry.author.name}</strong><time dateTime={new Date(entry.sentAt).toISOString()}>{clock.format(entry.sentAt)}</time></div><p>{entry.text}</p></div>
          </li>)}
        </ol>
      </div>
      <form className="chat-form" onSubmit={submit}>
        <div className="chat-composer">
          <input aria-label="聊天消息" placeholder={online ? '发条消息…' : '等待房间连接…'} value={draft} maxLength={CHAT_TEXT_LIMIT} disabled={!online} onChange={(event) => { setDraft(event.target.value); setSendError(''); }}/>
          <button type="submit" className="button primary" aria-label="发送消息" disabled={!online || !draft.trim()}><Icon name="send" size={16}/></button>
        </div>
        <p role="status">{sendError || chatError || `最近 ${CHAT_HISTORY_LIMIT} 条消息仅在当前房间保留`}</p>
      </form>
    </section>
    <section className="side-content member-content" role="tabpanel" id="room-members" aria-labelledby="room-tab-members" hidden={tab !== 'members'}>
      <ul className="members-list" aria-label="在线成员">
        {members.map((member) => <li key={member.id}>
          <Avatar member={member}/>
          <div className="member-summary"><strong>{member.name}{member.id === selfId && <small>（我）</small>}</strong><span>{member.shareTier === 'overflow' ? '超额共享' : member.sharing ? '正在共享' : '在线'}</span></div>
        </li>)}
      </ul>
    </section>
  </aside>;
}
