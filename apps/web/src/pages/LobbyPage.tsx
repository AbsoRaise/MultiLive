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
  const [stunInput, setStunInput] = useState('');
  const [turnInput, setTurnInput] = useState('');
  const [turnSecret, setTurnSecret] = useState('');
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
      const lines = (value: string) => value.split(/[\n,]/).map((entry) => entry.trim()).filter(Boolean);
      onEnter(await enterRoom(name, joining ? (incoming ? location.href : address) : undefined, localAccess.access?.publicOrigin,
        joining ? undefined : { stunUrls: lines(stunInput), turnUrls: lines(turnInput), ...(turnSecret && { turnSecret }) }));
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
        {!joining && <details className="lobby-ice-config">
          <summary>高级设置 · STUN / TURN 媒体连接</summary>
          <div className="lobby-ice-fields">
            <label htmlFor="room-stun">STUN 地址（每行一个，可选）</label>
            <textarea id="room-stun" value={stunInput} onChange={(event) => setStunInput(event.target.value)} disabled={busy} spellCheck={false} placeholder="stun:stun.example.com:3478" rows={2}/>
            <label htmlFor="room-turn">TURN 地址（每行一个，可选）</label>
            <textarea id="room-turn" value={turnInput} onChange={(event) => setTurnInput(event.target.value)} disabled={busy} spellCheck={false} placeholder="turn:turn.example.com:3478?transport=udp" rows={2}/>
            <label htmlFor="room-turn-secret">TURN 共享密钥</label>
            <input id="room-turn-secret" type="password" value={turnSecret} onChange={(event) => setTurnSecret(event.target.value)} disabled={busy} autoComplete="new-password" maxLength={512} placeholder="与 coturn 的 static-auth-secret 相同"/>
            <p>密钥仅提交给房间服务端并保存在当前房间内存中，用于签发成员专属限时凭据，不会发送给访客或写入邀请链接。只通过 HTTPS 配置。媒体连接直连优先；这些地址不影响房间网页和信令入口。</p>
          </div>
        </details>}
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
