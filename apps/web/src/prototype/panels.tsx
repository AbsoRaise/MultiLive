import { useState } from 'react';
import { InviteQr } from '../components/InviteQr';
import type { Preferences } from './model';
import { Icon, Modal } from './ui';
import type { Network } from './workspace';

type InviteMethod = 'link' | 'code' | 'qr';
export type Route = 'local' | 'p2p' | 'relay';

export function InvitePanel({ link, code, title, locked, onClose }: {
  link: string; code: string; title: string; locked: boolean; onClose: () => void;
}) {
  const [method, setMethod] = useState<InviteMethod>('link');
  const [feedback, setFeedback] = useState('');
  const value = method === 'code' ? code : link;
  const label = method === 'code' ? '房间号' : '邀请链接';

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setFeedback(`${label}已复制。`);
    } catch {
      document.querySelector<HTMLInputElement>('#invite-value')?.select();
      setFeedback(`请手动复制${label}。`);
    }
  }

  async function share() {
    try { await navigator.share({ title: `加入「${title}」`, url: link }); }
    catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) setFeedback('系统分享暂不可用，可复制邀请链接。');
    }
  }

  return <Modal title="邀请成员" icon="userPlus" onClose={onClose}>
    <p>{locked ? '房间已锁定，房主解锁后访客可加入。' : '在同一浏览器的另一个标签页连接此原型房间。'}</p>
    <div className="panel-segments" aria-label="邀请方式" role="group">
      <button type="button" aria-pressed={method === 'link'} onClick={() => { setMethod('link'); setFeedback(''); }}>邀请链接</button>
      <button type="button" aria-pressed={method === 'code'} onClick={() => { setMethod('code'); setFeedback(''); }}>房间号</button>
      <button type="button" aria-pressed={method === 'qr'} onClick={() => { setMethod('qr'); setFeedback(''); }}>二维码</button>
    </div>
    {method === 'qr' && <div className="qr-preview"><InviteQr link={link}/></div>}
    <label htmlFor="invite-value">{label}</label>
    <input id="invite-value" className={method === 'code' ? 'invite-code' : ''} value={value} readOnly onFocus={(event) => event.currentTarget.select()}/>
    {method === 'code' && <p className="panel-help">在原型大厅选择「连接房间」，输入这 6 位房间号。</p>}
    <div className="modal-actions">
      {typeof navigator.share === 'function' && <button type="button" className="button" onClick={() => void share()}><Icon name="external"/>系统分享</button>}
      <button type="button" className="button primary" onClick={() => void copy()}><Icon name="link"/>复制{label}</button>
    </div>
    {feedback && <p className="panel-feedback" role="status">{feedback}</p>}
  </Modal>;
}

const routes = {
  local: { label: '本地标签页', detail: '互动消息由浏览器在同源标签页间同步。' },
  p2p: { label: 'P2P 直连', detail: '正式房间优先尝试设备之间直接传输。' },
  relay: { label: 'TURN 中继', detail: '正式房间配置 TURN 后，直连失败时可以尝试中继。' },
};

export function ConnectionPanel({ route, network, onRoute, onNetwork, onClose }: {
  route: Route; network: Network; onRoute: (route: Route) => void; onNetwork: (network: Network) => void; onClose: () => void;
}) {
  const [check, setCheck] = useState('');
  function checkBrowser() {
    if (!navigator.onLine) setCheck('浏览器当前离线。本地页面仍可用于演示。');
    else if (typeof BroadcastChannel !== 'function') setCheck('当前浏览器不支持跨标签页聊天。');
    else setCheck('浏览器在线，可使用同源标签页同步。');
  }
  return <Modal title="房间连接" icon="route" onClose={onClose}>
    <p>当前房间通过本地标签页连接。可在下方预览正式房间的传输路径。</p>
    <div className="panel-segments" aria-label="演示路径" role="group">
      <button type="button" aria-pressed={route === 'local'} onClick={() => onRoute('local')}>本地标签页</button>
      <button type="button" aria-pressed={route === 'p2p'} onClick={() => onRoute('p2p')}>模拟 P2P 直连</button>
      <button type="button" aria-pressed={route === 'relay'} onClick={() => onRoute('relay')}>模拟 TURN 中继</button>
    </div>
    <figure className="connection-map" key={route} aria-label={`${routes[route].label}路径`}>
      <div><span><Icon name="monitor" size={20}/></span>我的设备</div><i/>
      {route !== 'p2p' && <><div><span><Icon name={route === 'relay' ? 'relay' : 'browser'} size={20}/></span>{route === 'relay' ? '中继服务' : '同源浏览器'}</div><i/></>}
      <div><span><Icon name="people" size={20}/></span>其他成员</div>
    </figure>
    <p className="panel-help">{routes[route].detail}</p>
    <div className="panel-row"><span>演示网络</span><strong className={network === 'limited' ? 'limited-text' : 'healthy-text'}>{network === 'healthy' ? '正常' : '受限'}</strong></div>
    <div className="panel-actions">
      <button type="button" className="button" onClick={() => onNetwork('healthy')}>模拟网络正常</button>
      <button type="button" className="button" onClick={() => onNetwork('limited')}>模拟网络受限</button>
      <button type="button" className="button" onClick={checkBrowser}><Icon name="refresh" size={15}/>检查浏览器</button>
    </div>
    {check && <p className="panel-feedback" role="status">{check}</p>}
    <div className="panel-footer">
      <a href="?lobby=join" target="_blank" rel="noreferrer">连接其他房间 <Icon name="external" size={14}/></a>
      {location.protocol !== 'file:' && <a href="/" target="_blank" rel="noreferrer">打开实时房间 <Icon name="external" size={14}/></a>}
    </div>
  </Modal>;
}

export function PreferencesPanel({ preferences, onChange, onClose }: {
  preferences: Preferences; onChange: (next: Preferences) => void; onClose: () => void;
}) {
  return <Modal title="播放设置" icon="sliders" onClose={onClose}>
    <p>偏好保存在当前浏览器，仅影响你自己的观看和共享。</p>
    <div className="preferences-list">
      <label><span><strong>默认画面布局</strong><small>打开房间时使用的观看布局</small></span><select aria-label="默认画面布局" value={preferences.layout} onChange={(event) => onChange({ ...preferences, layout: event.target.value === 'grid' ? 'grid' : 'focus' })}>
        <option value="focus">主画面</option><option value="grid">网格</option>
      </select></label>
      <label><span><strong>界面动效</strong><small>画面过渡、反应和缩略图动效</small></span><input type="checkbox" role="switch" aria-label="界面动效" checked={preferences.motion} onChange={(event) => onChange({ ...preferences, motion: event.target.checked })}/></label>
      <label><span><strong>默认请求共享音频</strong><small>适用于屏幕、应用窗口和浏览器标签页</small></span><input type="checkbox" role="switch" aria-label="默认请求共享音频" checked={preferences.shareAudio} onChange={(event) => onChange({ ...preferences, shareAudio: event.target.checked })}/></label>
    </div>
    <div className="modal-actions"><button type="button" className="button primary" onClick={onClose}>完成</button></div>
  </Modal>;
}
