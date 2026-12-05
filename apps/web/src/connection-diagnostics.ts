import type { Quality, QualityReason } from '@multi-live/protocol';
import type { WatchQuality } from './watch-quality';

const candidateTypes = ['host', 'srflx', 'prflx', 'relay'] as const;
type CandidateType = typeof candidateTypes[number];
type Route = { local: CandidateType | null; remote: CandidateType | null };
export type PlaybackIssue = 'blocked' | 'error';
export type PlaybackEvent = PlaybackIssue | 'playing' | 'waiting' | 'stalled';
export const playbackLabels: Record<PlaybackEvent, string> = {
  playing: '正在播放', waiting: '等待视频数据', stalled: '取流停滞', blocked: '浏览器阻止播放', error: '播放失败',
};
export type ConnectionState = {
  state: RTCPeerConnectionState | 'unavailable';
  iceState?: RTCIceConnectionState;
  gatheringState?: RTCIceGatheringState;
  signalingState?: RTCSignalingState;
  negotiationFailed?: boolean;
};
export type ConnectionSample = {
  routes: Route[];
  rttMs: number | null;
  uploadBps: number | null;
  downloadBps: number | null;
  videoBytes: number | null;
  framesReceived: number | null;
  framesDecoded: number | null;
};
export type VideoState = {
  wanted: WatchQuality;
  applied: Quality;
  active: boolean;
  pending?: boolean;
  rejected?: boolean;
  restriction?: QualityReason;
  senderReason?: QualityReason;
  playbackIssue?: PlaybackIssue;
};

type Pair = RTCIceCandidatePairStats & { selected?: boolean };
type Candidate = RTCStats & { candidateType?: CandidateType };
type Inbound = RTCInboundRtpStreamStats & { mediaType?: string };

function measured(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value >= 0;
}

function candidateType(report: RTCStatsReport, id: string) {
  const { candidateType } = (report.get(id) as Candidate | undefined) ?? {};
  return candidateType && candidateTypes.includes(candidateType) ? candidateType : null;
}

function rate(current: number | undefined, previous: number | undefined, elapsed: number) {
  if (!measured(current) || !measured(previous) || current < previous || elapsed <= 0) return null;
  return (current - previous) * 8_000 / elapsed;
}

export function sumMeasurements(values: (number | null | undefined)[]) {
  const measuredValues = values.filter((value): value is number => value !== null && measured(value));
  return measuredValues.length > 0 ? measuredValues.reduce((total, value) => total + value, 0) : null;
}

export class ConnectionStats {
  private previous = new Map<string, Pair>();

  reset() { this.previous.clear(); }

  sample(report: RTCStatsReport): ConnectionSample {
    const selected = new Set<string>();
    const legacySelected: string[] = [];
    const video: Inbound[] = [];
    report.forEach((stat: RTCStats) => {
      if (stat.type === 'transport') {
        const id = (stat as RTCTransportStats).selectedCandidatePairId;
        if (id) selected.add(id);
      } else if (stat.type === 'candidate-pair' && (stat as Pair).selected === true) {
        legacySelected.push(stat.id);
      } else if (stat.type === 'inbound-rtp') {
        const inbound = stat as Inbound;
        if ((inbound.kind ?? inbound.mediaType) === 'video') video.push(inbound);
      }
    });

    const routes: Route[] = [];
    const uploads: (number | null)[] = [];
    const downloads: (number | null)[] = [];
    const next = new Map<string, Pair>();
    let rttMs: number | null = null;
    for (const id of selected.size ? selected : legacySelected) {
      const pair = report.get(id) as Pair | undefined;
      if (pair?.type !== 'candidate-pair' || pair.state !== 'succeeded') continue;
      routes.push({ local: candidateType(report, pair.localCandidateId), remote: candidateType(report, pair.remoteCandidateId) });
      if (measured(pair.currentRoundTripTime)) rttMs = Math.max(rttMs ?? 0, Math.round(pair.currentRoundTripTime * 1000));
      const previous = this.previous.get(id);
      next.set(id, previous && previous.timestamp > pair.timestamp ? previous : pair);
      if (!previous) continue;
      const elapsed = pair.timestamp - previous.timestamp;
      uploads.push(rate(pair.bytesSent, previous.bytesSent, elapsed));
      downloads.push(rate(pair.bytesReceived, previous.bytesReceived, elapsed));
    }
    this.previous = next;
    return {
      routes, rttMs, uploadBps: sumMeasurements(uploads), downloadBps: sumMeasurements(downloads),
      videoBytes: sumMeasurements(video.map(({ bytesReceived }) => bytesReceived)),
      framesReceived: sumMeasurements(video.map(({ framesReceived }) => framesReceived)),
      framesDecoded: sumMeasurements(video.map(({ framesDecoded }) => framesDecoded)),
    };
  }
}

export function mediaConnectionStatus({ state, iceState, negotiationFailed }: ConnectionState) {
  if (state === 'connected') return '媒体已连接';
  if (state === 'unavailable') return '无法创建媒体连接';
  if (iceState === 'failed') return 'ICE 连接失败';
  if (state === 'failed') return '媒体连接失败';
  if (state === 'disconnected') return '画面连接中断';
  if (state === 'closed') return '媒体连接已关闭';
  if (negotiationFailed) return '画面协商失败';
  if (iceState === 'checking') return '正在检查媒体连接';
  return '正在协商画面';
}

export function shouldShowVideoLoader({ state, iceState, negotiationFailed }: ConnectionState, video: VideoState) {
  if (video.active || video.wanted === 'off' || video.playbackIssue || negotiationFailed) return false;
  if (iceState === 'failed' || iceState === 'disconnected' || iceState === 'closed') return false;
  if (state !== 'new' && state !== 'connecting' && state !== 'connected') return false;
  if (video.applied !== 'off') return true;
  if (video.rejected || [video.restriction, video.senderReason].some((reason) => reason === 'pressure' || reason === 'budget')) return false;
  return state !== 'connected' || Boolean(video.pending);
}

export function receivedVideoStatus(video: VideoState, stats: ConnectionSample | null) {
  if (video.wanted === 'off') return '未订阅画面';
  if (video.applied === 'off') {
    if (video.rejected) return '共享端未能应用画质';
    if ([video.restriction, video.senderReason].some((reason) => reason === 'pressure' || reason === 'budget')) return '已暂停 · 优先保护现有画面';
    if (video.pending) return '正在请求画面';
  } else {
    if (video.playbackIssue === 'blocked') return '浏览器阻止播放';
    if (video.playbackIssue === 'error') return '浏览器播放失败';
    if ((stats?.videoBytes ?? 0) > 0 && stats?.framesDecoded === 0) return '已收到视频数据，尚未解码';
  }
  if (!video.active) return '尚未收到视频';
  return null;
}
