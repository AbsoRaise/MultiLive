import { useState } from 'react';
import type { FormEvent } from 'react';
import type { Session } from '@multi-live/protocol';
import { Brand, Icon } from '../components/ui';
import { LoadingMascot } from '../components/LoadingMascot';
import { clearIncomingInvite, enterRoom, hasIncomingInvite } from '../features/room/session';
import type { LocalAccessState } from '../features/room/local-access';

export function LobbyPage({ onEnter, localAccess }: { onEnter: (session: Session) => void; localAccess: LocalAccessState }) {
  const [incoming, setIncoming] = useState(hasIncomingInvite);
  const [mode, setMode] = useState<'create' | 'join'>(incoming ? 'join' : 'create');
  const [name, setName] = useState('');
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const joining = mode === 'join';
  const ready = Boolean(name.trim() && (!joining || incoming || address.trim()));

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !ready) return;
    setBusy(true);
    setNotice('');
    try {
      onEnter(await enterRoom(name, joining ? (incoming ? location.href : address) : undefined, localAccess.access?.publicOrigin));
    } catch (error) {
      setNotice(error instanceof TypeError ? '无法连接房间服务，请检查网络后重试。' : (error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return <div className="app-page lobby-page">
    <header className="app-header"><Brand/></header>
    <main className="lobby-center">
      <form className="entry-card" onSubmit={submit}>
        <span className="modal-icon lobby-loading-icon">{busy ? <LoadingMascot/> : <Icon name={joining ? 'link' : 'share'} size={24}/>}</span>
        <h1>{joining ? '连接共享房间' : '创建共享房间'}</h1>
        <p>{incoming ? '输入昵称，加入邀请中的房间。' : joining ? '粘贴房主发来的邀请链接。' : '输入昵称，开始本次共享会话。'}</p>
        {!incoming && <div className="panel-segments" role="group" aria-label="进入方式">
          <button type="button" aria-pressed={!joining} disabled={busy} onClick={() => { setMode('create'); setNotice(''); }}>新建房间</button>
          <button type="button" aria-pressed={joining} disabled={busy} onClick={() => { setMode('join'); setNotice(''); }}>连接房间</button>
        </div>}
        {joining && !incoming && <div className="lobby-address">
          <label htmlFor="room-address">邀请链接</label>
          <input id="room-address" type="url" value={address} onChange={(event) => setAddress(event.target.value)} disabled={busy} autoComplete="off" spellCheck={false} placeholder="粘贴邀请链接" required/>
        </div>}
        <label htmlFor="nickname">昵称</label>
        <input id="nickname" value={name} onChange={(event) => setName(event.target.value)} disabled={busy} maxLength={32} placeholder="怎么称呼你？" autoComplete="nickname" required/>
        <button className="button primary" disabled={busy || !ready}>{busy ? '正在连接…' : joining ? '加入房间' : '创建房间'}<Icon name="arrow"/></button>
        {incoming && <button type="button" className="button ghost" disabled={busy} onClick={() => {
          clearIncomingInvite();
          setIncoming(false);
          setMode('create');
          setNotice('');
        }}>返回大厅</button>}
        {localAccess.error && <p className="entry-notice" role="status">{localAccess.error}</p>}
        {notice && <p className="entry-notice" role="alert">{notice}</p>}
      </form>
    </main>
  </div>;
}
