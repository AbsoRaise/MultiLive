import { useState } from 'react';
import { Modal } from '../../components/ui';
import { mediaConnectionStatus, sumMeasurements } from '../../connection-diagnostics';
import type { ConnectionSample } from '../../connection-diagnostics';
import { candidateStepLabels, candidateTypes, describeIceChecks } from '../../media-trace';
import type { MediaAttempt } from '../../media-trace';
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

function iceModeLabel({ iceMode }: PeerDiagnostic) {
  return iceMode === 'relay' ? '仅 TURN 中继' : '直连优先';
}

function fields(row: PeerDiagnostic): [string, string][] {
  const { stats, connection, iceMode } = row;
  let path = routeLabel(stats);
  if (!stats?.routes.length && iceMode === 'relay') {
    if (connection.negotiationFailed || connection.iceState === 'failed' || connection.state === 'failed') path = '未建立 TURN 中继';
    else if (connection.state === 'new' || connection.state === 'connecting') path = '正在建立 TURN 中继';
  }
  return [
    ['媒体路径', path],
    ['延迟（RTT）', stats?.rttMs != null ? `${stats.rttMs} ms` : '暂无数据'],
    ['上行速率', bitrate(stats?.uploadBps)],
    ['下行速率', bitrate(stats?.downloadBps)],
    ['ICE / 收集', `${connection.iceState ?? '暂无数据'} / ${connection.gatheringState ?? '暂无数据'}`],
    ['候选对（本端 / 对端）', stats?.routes.map(({ local, remote }) => `${local ?? '?'} / ${remote ?? '?'}`).join('，') || '暂无数据'],
    ['收帧 / 解码帧', `${stats?.framesReceived ?? '暂无数据'} / ${stats?.framesDecoded ?? '暂无数据'}`],
  ];
}

function measurement(value: number | null | undefined) {
  return value == null ? '未知' : String(value);
}

function attemptFields(attempt: MediaAttempt): [string, string][] {
  const { candidates, checks, dtls, iceErrors, incoming, outgoing, incomingProgress, outgoingProgress } = attempt;
  const candidateFields = (Object.keys(candidateStepLabels) as (keyof typeof candidateStepLabels)[]).map((step): [string, string] => [
    `ICE 候选 · ${candidateStepLabels[step]}`,
    candidateTypes.flatMap((type) => candidates[step][type] ? [`${type} ${candidates[step][type]}`] : []).join('，') || '无记录',
  ]);
  const pairCounts = checks && Object.entries(checks.states).map(([state, count]) => `${state} ${count}`).join('，');
  return [
    ...candidateFields,
    ['最近可用的 ICE 候选对', checks ? `${checks.pairs} 对，已选 ${checks.selected}${pairCounts ? `，${pairCounts}` : ''}` : '浏览器未报告'],
    ['ICE 发出请求 / 收到响应', checks ? `${measurement(checks.requests)} / ${measurement(checks.responses)}` : '浏览器未报告'],
    ['ICE 收到请求 / 发出响应', checks ? `${measurement(checks.requestsReceived)} / ${measurement(checks.responsesSent)}` : '浏览器未报告'],
    ['ICE 服务器错误码（候选收集）', iceErrors.join('，') || '无记录'],
    ['DTLS 加密握手', dtls.join('，') || '浏览器未报告'],
    ['接收视频包 / 解码帧（累计）', `${measurement(incoming?.packets)} / ${measurement(incoming?.frames)}`],
    ['发送视频包 / 编码帧（累计）', `${measurement(outgoing?.packets)} / ${measurement(outgoing?.frames)}`],
    ['接收视频包 / 解码帧（最近增量）', `${measurement(incomingProgress?.packets)} / ${measurement(incomingProgress?.frames)}`],
    ['发送视频包 / 编码帧（最近增量）', `${measurement(outgoingProgress?.packets)} / ${measurement(outgoingProgress?.frames)}`],
    ['接收 / 发送视频编码', `${incoming?.codecs.join('、') || '未知'} / ${outgoing?.codecs.join('、') || '未知'}`],
  ];
}

function subscriptionFields({ receiving, sending, senderTrack, receiverTrack }: PeerDiagnostic): [string, string][] {
  const track = { live: '已挂载', muted: '已挂载，尚无媒体或已暂停', ended: '已结束', missing: '未挂载' };
  return [
    ['接收画质（请求 / 已应用）', receiving
      ? `${receiving.wanted} / ${receiving.applied}${receiving.pending ? ' · 等待回复' : receiving.rejected ? ' · 共享端应用失败' : ''}` : '无接收共享'],
    ['发送画质', sending ?? '无本地共享'],
    ['接收视频轨', receiverTrack ? track[receiverTrack] : '不适用'],
    ['发送视频轨', senderTrack ? track[senderTrack] : '不适用'],
  ];
}

function nextCheck(row: PeerDiagnostic, { relayConfigured }: RoomSnapshot) {
  const { connection, trace } = row;
  const failed = connection.state === 'failed' || connection.state === 'disconnected' || connection.iceState === 'failed';
  const checks = trace?.current.checks;
  if (connection.state === 'unavailable') return '本端没有媒体连接对象。查看是否有可用的 WebRTC 浏览器和房间连接。';
  if (connection.negotiationFailed) return '媒体信令处理报错。查看时间线里失败的步骤和错误名。';
  if (failed && row.iceMode === 'relay' && !relayConfigured) return '当前只允许中继，但房间没有提供 TURN，无法建立媒体路径。';
  if (failed && (!checks?.selected || connection.iceState === 'failed' || connection.iceState === 'disconnected')) return describeIceChecks(checks);
  if (failed && trace?.current.dtls.includes('failed')) return '浏览器报告 DTLS 握手失败。请对照两端的 ICE 候选对和 DTLS 状态。';
  if (failed && !relayConfigured) return '房间未提供 TURN。若直连无法建立，可对照同一设备换网络后的结果，或在配置 TURN 后复测。';
  if (failed) return '媒体路径未建立或已断开。对照两端的候选交换、检查响应和 ICE 服务器错误码。';
  if (row.videoStatus === '已收到视频数据，尚未解码') return '视频数据已到达。对照两端的视频编码、解码帧和播放器状态。';
  if (row.videoStatus === '尚未收到视频' && row.receiving?.applied !== 'off') return '连接已建立。检查共享端是否挂载发送视频轨，以及编码帧和发包是否增长。';
  return null;
}

function eventLine({ ms, label }: MediaAttempt['events'][number]) {
  return `+${(ms / 1000).toFixed(3)} 秒 ${label}`;
}

const iceComparison = '对照同一次连接：本端发出检查、对端未观测到请求，优先排查去程；对端观测到请求并发出响应、本端未观测到响应，优先排查回程。候选类型和协议只能辅助对照；记录无法对应或字段未知时，不判定方向。';

function pairLines(checks: MediaAttempt['checks']) {
  if (!checks) return [];
  const lines = checks.details.map((pair, index) =>
    `候选对 ${index + 1} · ${pair.local} → ${pair.remote} · ${pair.protocol} · ${pair.state}${pair.selected ? ' · 已选' : ''}；发出请求 / 收到响应 ${measurement(pair.requests)} / ${measurement(pair.responses)}；收到请求 / 发出响应 ${measurement(pair.requestsReceived)} / ${measurement(pair.responsesSent)}`);
  if (checks.omitted) lines.push(`另有 ${checks.omitted} 对未列出，已计入汇总。`);
  return lines;
}

function attemptLines(attempt: MediaAttempt, label: string) {
  return [label, ...attemptFields(attempt).map(([key, value]) => `${key} ${value}`), ...pairLines(attempt.checks), ...attempt.events.map(eventLine)];
}

function AttemptDetails({ attempt }: { attempt: MediaAttempt }) {
  const pairs = pairLines(attempt.checks);
  return <>
    <dl className="diagnostic-metrics">
      {attemptFields(attempt).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
    </dl>
    {pairs.length > 0 && <details className="diagnostic-details">
      <summary>逐候选对 ICE 检查</summary>
      <ul className="diagnostic-timeline" aria-label="逐候选对 ICE 检查">
        {pairs.map((line, index) => <li key={index}>{line}</li>)}
      </ul>
      <p className="panel-help">{iceComparison}</p>
    </details>}
    <ol className="diagnostic-timeline" aria-label="媒体时间线">
      {attempt.events.map((event, index) => <li key={index}>{eventLine(event)}</li>)}
    </ol>
  </>;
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

export function ConnectionDiagnostics({ state, focusMember, onClose, onSetRelayTest }: {
  state: RoomSnapshot; focusMember?: string; onClose: () => void; onSetRelayTest: (memberId: string, relayOnly: boolean) => boolean;
}) {
  const [feedback, setFeedback] = useState('');
  const [manualCopy, setManualCopy] = useState('');
  const [routeError, setRouteError] = useState('');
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
      ...ordered.flatMap((row, index) => {
        const hint = nextCheck(row, state);
        return [
          `\n对端 ${index + 1} · ${statuses(row)}`,
          `连接状态 ${row.connection.state}，协商状态 ${row.connection.signalingState ?? '暂无数据'}`,
          `连接策略 ${iceModeLabel(row)}`,
          ...[...fields(row), ...subscriptionFields(row)].map(([label, value]) => `${label} ${value}`),
          ...(hint ? [`排查提示：${hint}`] : []),
          ...(row.trace ? [
            ...attemptLines(row.trace.current, '本轮媒体诊断'),
            ...(row.trace.previous ? attemptLines(row.trace.previous, '上一次重连前的媒体诊断') : []),
          ] : []),
        ];
      }),
      ...(ordered.some((row) => row.trace?.current.checks || row.trace?.previous?.checks) ? [`\n${iceComparison}`] : []),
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
    {ordered.map((row) => {
      const hint = nextCheck(row, state);
      return <section key={row.member.id} className={`diagnostic-peer${row === preferred ? ' diagnostic-peer-focus' : ''}`} aria-label={`${row.member.name} 的媒体连接`}>
        <h3>{row.member.name}</h3>
        <p>{statuses(row)}</p>
        {row.canTestRoute && <div className="diagnostic-route-test" role="group" aria-label={`${row.member.name} 媒体路径测试`}>
          <span role="status">连接策略 · {iceModeLabel(row)}</span>
          <button type="button" className="button" disabled={!state.relayConfigured && row.iceMode !== 'relay'}
            title={!state.relayConfigured && row.iceMode !== 'relay' ? '房间没有配置 TURN 地址' : '会重新建立与该成员的媒体连接'}
            onClick={() => setRouteError(onSetRelayTest(row.member.id, row.iceMode !== 'relay') ? '' : row.member.id)}>
            {row.iceMode === 'relay' ? '恢复直连优先' : '测试 TURN 中继'}
          </button>
          {routeError === row.member.id && <span role="alert">无法切换连接策略，请检查房间连接后重试。</span>}
        </div>}
        {hint && <p className="panel-help">{hint}</p>}
        <dl className="diagnostic-metrics">
          {fields(row).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
        </dl>
        {row.trace && <details className="diagnostic-details" open={row === preferred || undefined}>
          <summary>媒体排查详情</summary>
          <dl className="diagnostic-metrics">
            {subscriptionFields(row).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
          </dl>
          <AttemptDetails attempt={row.trace.current}/>
          {row.trace.previous && <details className="diagnostic-details">
            <summary>上一次重连前的媒体诊断</summary>
            <AttemptDetails attempt={row.trace.previous}/>
          </details>}
        </details>}
      </section>;
    })}
    <div className="modal-actions"><button type="button" className="button" onClick={() => void copy()}>复制诊断摘要</button></div>
    {feedback && <p className="panel-feedback" role="status">{feedback}</p>}
    {manualCopy && <textarea className="diagnostic-copy" aria-label="诊断摘要" value={manualCopy} rows={5} readOnly onFocus={(event) => event.target.select()}/>}
  </Modal>;
}
