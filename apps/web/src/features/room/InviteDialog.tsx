import { useRef, useState } from 'react';
import { Icon, Modal } from '../../components/ui';
import { InviteQr } from '../../components/InviteQr';

export function InviteDialog({ link, onClose, initialQr = false }: { link: string; onClose: () => void; initialQr?: boolean }) {
  const [showQr, setShowQr] = useState(initialQr);
  const [feedback, setFeedback] = useState('');
  const field = useRef<HTMLInputElement>(null);

  async function copy() {
    try {
      await navigator.clipboard.writeText(link);
      setFeedback('邀请链接已复制。');
    } catch {
      field.current?.focus();
      field.current?.select();
      setFeedback('请手动复制已选中的邀请链接。');
    }
  }

  function selectMethod(qr: boolean) {
    setShowQr(qr);
    setFeedback('');
  }

  return <Modal title="邀请成员" icon="userPlus" onClose={onClose}>
    <p>发送链接或二维码，邀请对方加入当前房间。</p>
    <div className="panel-segments" role="group" aria-label="邀请方式">
      <button type="button" aria-pressed={!showQr} onClick={() => selectMethod(false)}>邀请链接</button>
      <button type="button" aria-pressed={showQr} onClick={() => selectMethod(true)}>二维码</button>
    </div>
    {showQr && <div className="qr-preview"><InviteQr link={link}/></div>}
    <label htmlFor="invite-value">邀请链接</label>
    <input id="invite-value" ref={field} value={link} readOnly onFocus={(event) => event.currentTarget.select()}/>
    <div className="modal-actions"><button type="button" className="button primary" onClick={() => void copy()}><Icon name="link"/>复制邀请链接</button></div>
    {feedback && <p className="panel-feedback" role="status">{feedback}</p>}
  </Modal>;
}
