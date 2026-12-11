import { sumMeasurements } from './connection-diagnostics';

export const candidateTypes = ['host', 'srflx', 'prflx', 'relay', 'unknown'] as const;
type CandidateType = typeof candidateTypes[number];
type CandidateCounts = Partial<Record<CandidateType, number>>;
type CandidateStep = 'local' | 'sent' | 'remote' | 'applied' | 'ignored' | 'rejected';
const pairStates = ['frozen', 'waiting', 'in-progress', 'failed', 'succeeded'] as const;
type PairState = typeof pairStates[number];
const dtlsStates = ['new', 'connecting', 'connected', 'closed', 'failed'] as const;
type DtlsState = typeof dtlsStates[number];
const videoCodecs = ['VP8', 'VP9', 'H264', 'H265', 'AV1'] as const;
type Codec = typeof videoCodecs[number];

type IceCounters = {
  requests: number | null;
  responses: number | null;
  requestsReceived: number | null;
  responsesSent: number | null;
};

type IceProtocol = 'udp' | 'tcp' | 'unknown';
type IcePair = IceCounters & {
  local: CandidateType;
  remote: CandidateType;
  protocol: IceProtocol;
  state: PairState | 'unknown';
  selected: boolean;
};

type Checks = IceCounters & {
  pairs: number;
  selected: number;
  states: Partial<Record<PairState, number>>;
  details: IcePair[];
  omitted: number;
};
const maxPairDetails = 24;
type VideoCounters = { packets: number | null; frames: number | null; codecs: Codec[] };
type Progress = { packets: number | null; frames: number | null };
type MediaEvidence = {
  checks: Checks | null;
  dtls: DtlsState[];
  incoming: VideoCounters;
  outgoing: VideoCounters;
};
type TraceEvent = { ms: number; label: string };
export type MediaAttempt = {
  candidates: Record<CandidateStep, CandidateCounts>;
  checks: Checks | null;
  dtls: DtlsState[];
  incoming: VideoCounters | null;
  outgoing: VideoCounters | null;
  incomingProgress: Progress | null;
  outgoingProgress: Progress | null;
  iceErrors: number[];
  events: TraceEvent[];
};
export type MediaTraceSnapshot = { current: MediaAttempt; previous: MediaAttempt | null };

type Inbound = RTCInboundRtpStreamStats & { mediaType?: string };
type Outbound = RTCOutboundRtpStreamStats & { mediaType?: string };

function codecs(report: RTCStatsReport, rows: (Inbound | Outbound)[]) {
  const names = new Set(rows.map(({ codecId }) => {
    const codec = codecId ? report.get(codecId) as (RTCStats & { mimeType?: string }) | undefined : undefined;
    return codec?.mimeType?.toUpperCase();
  }));
  return videoCodecs.filter((codec) => names.has(`VIDEO/${codec}`));
}

function counter(value: number | undefined) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function sumCounters(values: (number | null)[]) {
  return values.every((value) => value !== null) ? sumMeasurements(values) : null;
}

type CandidateStat = RTCStats & { candidateType?: string; protocol?: string };
function candidateFromStats(report: RTCStatsReport, id: string | undefined, kind: string) {
  const stat = id ? report.get(id) as CandidateStat | undefined : undefined;
  return stat?.type === kind ? stat : undefined;
}

function pairDetails(report: RTCStatsReport, pair: RTCIceCandidatePairStats, selected: boolean): IcePair {
  const local = candidateFromStats(report, pair.localCandidateId, 'local-candidate');
  const remote = candidateFromStats(report, pair.remoteCandidateId, 'remote-candidate');
  const protocol = local?.protocol ?? remote?.protocol;
  return {
    local: candidateTypes.find((type) => type === local?.candidateType) ?? 'unknown',
    remote: candidateTypes.find((type) => type === remote?.candidateType) ?? 'unknown',
    protocol: protocol === 'udp' || protocol === 'tcp' ? protocol : 'unknown',
    state: pairStates.find((state) => state === pair.state) ?? 'unknown',
    selected,
    requests: counter(pair.requestsSent), responses: counter(pair.responsesReceived),
    requestsReceived: counter(pair.requestsReceived), responsesSent: counter(pair.responsesSent),
  };
}

export function describeIceChecks(checks: Checks | null | undefined) {
  if (!checks) return '证据不足：浏览器未报告候选对统计。';
  if (checks.selected > 0) return '最近可用统计曾报告已选候选对，不能归为从未打通；请对照断开时间和后续检查。';
  if ((checks.responses ?? 0) > 0 || checks.details.some((pair) => (pair.responses ?? 0) > 0)) {
    return '已有响应，但未选定候选对。检查至少部分往返成功，需对照候选对状态和选定过程。';
  }
  if ((checks.requests ?? 0) > 0 && checks.responses === 0) {
    if ((checks.responsesSent ?? 0) > 0 || checks.details.some((pair) => (pair.responsesSent ?? 0) > 0)) {
      return '本端发出的检查未观测到响应；本端也向对端发过响应。需对照双方同轮候选的计数，不能仅凭本端定位去程或回程。';
    }
    return '本端发出的检查未观测到响应。需对照对端的收到请求和发出响应计数，才能区分去程或回程。';
  }
  if (checks.requests === 0) return '最近可用统计未观测到本端发出检查。请核对候选交换和 ICE 状态时间线。';
  return '证据不足：浏览器未完整报告检查或响应计数，请对照两端同一轮记录。';
}

export function readMediaEvidence(report: RTCStatsReport): MediaEvidence {
  const pairs: (RTCIceCandidatePairStats & { selected?: boolean })[] = [];
  const selected = new Set<string>();
  const states: Checks['states'] = {};
  const dtls = new Set<DtlsState>();
  const incoming: Inbound[] = [];
  const outgoing: Outbound[] = [];
  report.forEach((stat) => {
    if (stat.type === 'candidate-pair') {
      const pair = stat as RTCIceCandidatePairStats;
      pairs.push(pair);
      const state = pairStates.find((value) => value === pair.state);
      if (state) states[state] = (states[state] ?? 0) + 1;
    } else if (stat.type === 'transport') {
      const transport = stat as RTCTransportStats;
      const state = dtlsStates.find((value) => value === transport.dtlsState);
      if (state) dtls.add(state);
      if (transport.selectedCandidatePairId) selected.add(transport.selectedCandidatePairId);
    } else if (stat.type === 'inbound-rtp') {
      const row = stat as Inbound;
      if ((row.kind ?? row.mediaType) === 'video') incoming.push(row);
    } else if (stat.type === 'outbound-rtp') {
      const row = stat as Outbound;
      if ((row.kind ?? row.mediaType) === 'video') outgoing.push(row);
    }
  });
  const details = pairs.map((pair) => pairDetails(report, pair, selected.size ? selected.has(pair.id) : pair.selected === true));
  const priority = (pair: IcePair) => pair.selected ? 2 : (pair.responses ?? 0) > 0 ? 1 : 0;
  const visible = [...details].sort((a, b) => priority(b) - priority(a)).slice(0, maxPairDetails);
  return {
    checks: details.length ? {
      pairs: details.length, states,
      selected: details.filter((pair) => pair.selected).length,
      requests: sumCounters(details.map((pair) => pair.requests)),
      responses: sumCounters(details.map((pair) => pair.responses)),
      requestsReceived: sumCounters(details.map((pair) => pair.requestsReceived)),
      responsesSent: sumCounters(details.map((pair) => pair.responsesSent)),
      details: visible, omitted: details.length - visible.length,
    } : null,
    dtls: [...dtls],
    incoming: {
      packets: sumMeasurements(incoming.map(({ packetsReceived }) => packetsReceived)),
      frames: sumMeasurements(incoming.map(({ framesDecoded }) => framesDecoded)),
      codecs: codecs(report, incoming),
    },
    outgoing: {
      packets: sumMeasurements(outgoing.map(({ packetsSent }) => packetsSent)),
      frames: sumMeasurements(outgoing.map(({ framesEncoded }) => framesEncoded)),
      codecs: codecs(report, outgoing),
    },
  };
}

function progress(current: VideoCounters, previous: VideoCounters | null): Progress | null {
  if (!previous) return null;
  const { packets, frames } = current;
  return {
    packets: packets !== null && previous.packets !== null && packets >= previous.packets ? packets - previous.packets : null,
    frames: frames !== null && previous.frames !== null && frames >= previous.frames ? frames - previous.frames : null,
  };
}

function newAttempt(): MediaAttempt {
  return {
    candidates: { local: {}, sent: {}, remote: {}, applied: {}, ignored: {}, rejected: {} },
    checks: null, dtls: [], incoming: null, outgoing: null, incomingProgress: null, outgoingProgress: null,
    iceErrors: [], events: [],
  };
}

export function signalErrorName(error: unknown) {
  const name = error instanceof DOMException ? error.name : '';
  return ['InvalidStateError', 'InvalidAccessError', 'OperationError', 'RTCError', 'TypeError', 'NotSupportedError'].find((value) => value === name)
    ?? (error instanceof TypeError ? 'TypeError' : '未知错误');
}

export class MediaTrace {
  private started = performance.now();
  private current = newAttempt();
  private revision = 0;

  constructor(private previous: MediaAttempt | null = null) {}

  get generation() { return this.revision; }

  record(label: string) {
    const events = this.current.events;
    if (events.at(-1)?.label === label) return;
    events.push({ ms: Math.round(performance.now() - this.started), label });
    if (events.length > 32) events.shift();
  }

  candidate(step: CandidateStep, type?: string | null) {
    const name = candidateTypes.find((value) => value === type) ?? 'unknown';
    const counts = this.current.candidates[step];
    if (!counts[name]) this.record(`ICE 候选 · ${candidateStepLabels[step]} ${name}`);
    counts[name] = (counts[name] ?? 0) + 1;
  }

  iceError(code: number) {
    if (!Number.isInteger(code) || code < 300 || code > 701 || this.current.iceErrors.includes(code)) return;
    if (this.current.iceErrors.length >= 12) return;
    this.current.iceErrors.push(code);
    this.record(`ICE 服务器错误 · ${code}`);
  }

  sample({ checks, dtls, incoming, outgoing }: MediaEvidence) {
    if (checks) this.current.checks = checks;
    if (dtls.length) this.current.dtls = dtls;
    this.current.incomingProgress = progress(incoming, this.current.incoming);
    this.current.outgoingProgress = progress(outgoing, this.current.outgoing);
    this.current.incoming = incoming;
    this.current.outgoing = outgoing;
  }

  restart() {
    this.previous = this.current;
    this.current = newAttempt();
    this.started = performance.now();
    this.revision++;
    this.record('已请求 ICE 重连');
  }

  snapshot(): MediaTraceSnapshot {
    const { candidates, events, iceErrors } = this.current;
    return {
      current: {
        ...this.current,
        candidates: {
          local: { ...candidates.local }, sent: { ...candidates.sent }, remote: { ...candidates.remote },
          applied: { ...candidates.applied }, ignored: { ...candidates.ignored }, rejected: { ...candidates.rejected },
        },
        events: [...events], iceErrors: [...iceErrors],
      },
      previous: this.previous,
    };
  }
}

export const candidateStepLabels = {
  local: '本端收集', sent: '本端发出', remote: '收到对端', applied: '已应用对端', ignored: '已忽略对端', rejected: '应用失败',
} as const satisfies Record<CandidateStep, string>;
