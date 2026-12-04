import { useState } from 'react';
import { Modal } from '../../components/ui';
import { mediaConnectionStatus, sumMeasurements } from '../../connection-diagnostics';
import type { ConnectionSample } from '../../connection-diagnostics';
import type { PeerDiagnostic, RoomSnapshot } from '../../room';

function bitrate(bps: number | null | undefined) {
  if (bps == null) return '暂无数据';
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(2)} Mbps`;
  if (bps >= 1_000) return `${(bps / 1_000).toFixed(1)} kbps`;
  return `${Math.round(bps)} bps`;
}

function routeLabel(stats: ConnectionSample | null) {
  const routes = stats?.routes ?? [];
  if (routes.length === 0) return '暂无数据';
  if (routes.some(({ local, remote }) => local === 'relay' || remote === 'relay')) return 'TURN 中继';
  if (routes.every(({ local, remote }) => local && remote)) return 'P2P 直连';
  return '路径类型未知';
}

function fields({ stats, connection }: PeerDiagnostic): [string, string][] {
  return [
    ['媒体路径', routeLabel(stats)],
    ['延迟（RTT）', stats?.rttMs != null ? `${stats.rttMs} ms` : '暂无数据'],
    ['上行速率', bitrate(stats?.uploadBps)],
    ['下行速率', bitrate(stats?.downloadBps)],
    ['ICE / 收集', `${connection.iceState ?? '暂无数据'} / ${connection.gatheringState ?? '暂无数据'}`],
    ['候选对（本端 / 对端）', stats?.routes.map(({ local, remote }) => `${local ?? '?'} / ${remote ?? '?'}`).join('，') || '暂无数据'],
    ['收帧 / 解码帧', `${stats?.framesReceived ?? '暂无数据'} / ${stats?.framesDecoded ?? '暂无数据'}`],
  ];
}

function statuses(row: PeerDiagnostic) {
  const result = [mediaConnectionStatus(row.connection)];
  if (row.member.shareId && row.connection.state === 'connected') result.push(row.videoStatus ?? '正在接收画面');
  if (row.sending !== null && row.connection.state === 'connected') result.push(row.sending === 'off' ? '未发送画面' : '正在发送画面');
  return result.join(' · ');
}

function modeLabel(state: RoomSnapshot) {
  if (!state.online) return '房间未连接';
  if (state.relayOnly && !state.relayConfigured) return '仅中继模式 · 房间未提供 TURN';
  if (state.relayOnly) return '仅中继模式';
  return state.relayConfigured ? '已配置 TURN 回退' : '房间未提供 TURN';
}

export function ConnectionDiagnostics({ state, focusMember, onClose }: {
  state: RoomSnapshot; focusMember?: string; onClose: () => void;
}) {
  const [feedback, setFeedback] = useState('');
  const [manualCopy, setManualCopy] = useState('');
  const rows = state.diagnostics;
  const preferred = rows.find(({ member }) => member.id === focusMember);
  const ordered = preferred ? [preferred, ...rows.filter((row) => row !== preferred)] : rows;
  const signal = state.online ? '房间信令已连接' : '房间信令未连接';
  const mode = modeLabel(state);
  const upload = bitrate(sumMeasurements(rows.map(({ stats }) => stats?.uploadBps)));
  const download = bitrate(sumMeasurements(rows.map(({ stats }) => stats?.downloadBps)));

  async function copy() {
    const summary = [
      'MultiLive 连接诊断', signal, mode, `当前设备媒体上行 ${upload}，下行 ${download}`,
      ...ordered.flatMap((row, index) => [
        `\n对端 ${index + 1} · ${statuses(row)}`,
        `连接状态 ${row.connection.state}，协商状态 ${row.connection.signalingState ?? '暂无数据'}`,
        ...fields(row).map(([label, value]) => `${label} ${value}`),
      ]),
    ].join('\n');
    try {
      await navigator.clipboard.writeText(summary);
      setManualCopy('');
      setFeedback('已复制诊断摘要。');
    } catch {
      setManualCopy(summary);
      setFeedback('请选中下方诊断摘要并手动复制。');
    }
  }

  return <Modal title="连接诊断" icon="route" onClose={onClose}>
    <p>{signal}{state.online && ` · ${mode}`}</p>
    <dl className="diagnostic-metrics diagnostic-totals" aria-label="当前设备媒体速率合计">
      <div><dt>上行合计</dt><dd>{upload}</dd></div>
      <div><dt>下行合计</dt><dd>{download}</dd></div>
    </dl>
    {ordered.length === 0 && <p className="panel-help">{state.online ? '有共享开始后，这里会显示媒体连接。' : '等待房间连接恢复后查看媒体状态。'}</p>}
    {ordered.map((row) => <section key={row.member.id} className={`diagnostic-peer${row === preferred ? ' diagnostic-peer-focus' : ''}`} aria-label={`${row.member.name} 的媒体连接`}>
      <h3>{row.member.name}</h3>
      <p>{statuses(row)}</p>
      <dl className="diagnostic-metrics">
        {fields(row).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
      </dl>
    </section>)}
    <div className="modal-actions"><button type="button" className="button" onClick={() => void copy()}>复制诊断摘要</button></div>
    {feedback && <p className="panel-feedback" role="status">{feedback}</p>}
    {manualCopy && <textarea className="diagnostic-copy" aria-label="诊断摘要" value={manualCopy} rows={5} readOnly onFocus={(event) => event.target.select()}/>}
  </Modal>;
}
