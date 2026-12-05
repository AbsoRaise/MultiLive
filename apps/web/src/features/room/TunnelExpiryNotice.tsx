import { Icon } from '../../components/ui';

export function TunnelExpiryNotice({ minutes }: { minutes?: number }) {
  return <div className="tunnel-expiry-status" role="status">
    {minutes !== undefined && <div className={`tunnel-expiry-notice${minutes <= 5 ? ' urgent' : ''}`}>
      <Icon name="alert" size={17}/>
      <span className="tunnel-expiry-title">Pinggy 公网分享预计剩余 <strong>{minutes} 分钟</strong></span>
      <span>到期后本次房间将关闭</span>
    </div>}
  </div>;
}
