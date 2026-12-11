import { useId, useRef, useState } from 'react';
import { Modal } from '../../components/ui';
import { InviteQr } from '../../components/InviteQr';

export function InviteDialog({ link, code, online, onClose }: { link: string; code: string; online: boolean; onClose: () => void }) {
  const fieldId = useId();
  const [feedback, setFeedback] = useState('');
  const roomField = useRef<HTMLInputElement>(null);
  const linkField = useRef<HTMLInputElement>(null);

  async function copy(label: string, field: HTMLInputElement | null) {
    if (!field) return;
    try {
      await navigator.clipboard.writeText(field.value);
      setFeedback(`${label}已复制。`);
    } catch {
      field.focus();
      field.select();
      setFeedback(`请手动复制已选中的${label}。`);
    }
  }

  return <Modal title={link ? '邀请成员' : '房间信息'} icon={false} className="invite-dialog" onClose={onClose}>
    <p>{link ? '分享邀请链接，或请好友扫码加入。' : '请向房主索取邀请链接或二维码。'}</p>
    {link && <div className="invite-scan">
      <InviteQr link={link}/>
      <div>
        <h3>扫码加入房间</h3>
        <p>用另一台设备扫描二维码，打开房间邀请。</p>
        {online && <span className="invite-open">房间开放中</span>}
      </div>
    </div>}
    <div className="invite-fields">
      <label htmlFor={`${fieldId}-code`}>房间号</label>
      <div className="invite-field invite-code">
        <input id={`${fieldId}-code`} ref={roomField} value={code} readOnly onFocus={(event) => event.currentTarget.select()}/>
        <button type="button" className="button" onClick={() => void copy('房间号', roomField.current)}>复制房间号</button>
      </div>
      {link && <>
        <label htmlFor={`${fieldId}-link`}>邀请链接</label>
        <div className="invite-field">
          <input id={`${fieldId}-link`} ref={linkField} value={link} readOnly onFocus={(event) => event.currentTarget.select()}/>
          <button type="button" className="button primary" onClick={() => void copy('邀请链接', linkField.current)}>复制链接</button>
        </div>
      </>}
    </div>
    <div className="invite-footer">
      <p role="status">{feedback}</p>
      <button type="button" className="button primary" onClick={onClose}>完成</button>
    </div>
  </Modal>;
}
