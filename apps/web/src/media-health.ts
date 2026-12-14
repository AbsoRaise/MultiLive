export type MediaSample = {
  inbound: 'good' | 'bad' | 'unknown';
  outbound: 'good' | 'bad' | 'unknown';
  inboundBps: number;
  outboundBps: number;
};

type Health = MediaSample['inbound'];

type Stat = RTCStats & Partial<RTCInboundRtpStreamStats & RTCOutboundRtpStreamStats> & {
  mediaType?: string;
  localId?: string;
  fractionLost?: number;
  roundTripTime?: number;
  roundTripTimeMeasurements?: number;
  frames?: number;
};

type CaptureSample = { id: string; frames: number; timestamp: number; fpsCap: number };
type Snapshot = { rtp: Stat; at: number; remote?: Stat; capture?: CaptureSample };

const defaults = {
  inboundLossFraction: 0.08,
  inboundMinPackets: 20,
  inboundDropFraction: 0.2,
  inboundMinFrames: 10,
  outboundLossFraction: 0.1,
  outboundMinLostPackets: 20,
  outboundRttSeconds: 0.8,
  outboundMinFrames: 10,
  outboundMinFrameRatio: 0.8,
  maxRemoteAgeMs: 5_000,
};

function finite(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value);
}

function delta(current: number | undefined, previous: number | undefined) {
  if (finite(current) && finite(previous)) return current - previous;
}

function lossDelta(current: Stat, previous: Stat) {
  const lost = delta(current.packetsLost, previous.packetsLost);
  // Late packets can lower the signed RFC 3550 loss estimate.
  return lost === undefined ? undefined : Math.max(0, lost);
}

function worst(current: Health, next: Health): Health {
  if (current === 'bad' || next === 'bad') return 'bad';
  return current === 'good' || next === 'good' ? 'good' : 'unknown';
}

export class MediaHealth {
  private readonly thresholds: typeof defaults;
  private previous = new Map<string, Snapshot>();
  private lastSampleAt = -Infinity;

  constructor(thresholds: Partial<typeof defaults> = {}) {
    this.thresholds = { ...defaults, ...thresholds };
  }

  sample(report: RTCStatsReport, nowMs = performance.now(), outboundFpsCap?: number): MediaSample {
    const result: MediaSample = { inbound: 'unknown', outbound: 'unknown', inboundBps: 0, outboundBps: 0 };
    if (!Number.isFinite(nowMs) || nowMs <= this.lastSampleAt) return result;
    this.lastSampleAt = nowMs;

    const stats = new Map<string, Stat>();
    const remotesByLocal = new Map<string, Stat>();
    report.forEach((stat: Stat) => {
      stats.set(stat.id, stat);
      if (stat.type === 'remote-inbound-rtp' && stat.localId) remotesByLocal.set(stat.localId, stat);
    });

    const next = new Map<string, Snapshot>();
    for (const rtp of stats.values()) {
      if ((rtp.kind ?? rtp.mediaType) !== 'video') continue;
      if (rtp.type !== 'inbound-rtp' && rtp.type !== 'outbound-rtp') continue;
      const inbound = rtp.type === 'inbound-rtp';
      if (!inbound && rtp.active === false) continue;

      const previous = this.previous.get(rtp.id);
      if (previous && finite(rtp.timestamp) && rtp.timestamp <= previous.rtp.timestamp) {
        next.set(rtp.id, previous);
        continue;
      }
      const before = previous?.rtp.type === rtp.type && previous.rtp.ssrc === rtp.ssrc ? previous : undefined;

      const linked = inbound ? undefined : rtp.remoteId ? stats.get(rtp.remoteId) : remotesByLocal.get(rtp.id);
      const remoteKind = linked?.kind ?? linked?.mediaType;
      const remote = linked?.type === 'remote-inbound-rtp' && finite(linked.timestamp)
        && (linked.localId === undefined || linked.localId === rtp.id)
        && (remoteKind === undefined || remoteKind === 'video') ? linked : undefined;
      const oldRemote = before?.remote;
      const newerRemote = remote && (remote.id !== oldRemote?.id || remote.timestamp > oldRemote.timestamp);
      const source = !inbound && rtp.mediaSourceId ? stats.get(rtp.mediaSourceId) : undefined;
      const capture = source?.type === 'media-source' && (source.kind ?? source.mediaType) === 'video'
        && finite(source.frames) && finite(source.timestamp) && outboundFpsCap
        ? { id: source.id, frames: source.frames, timestamp: source.timestamp, fpsCap: outboundFpsCap } : undefined;
      next.set(rtp.id, { rtp, at: nowMs, remote: newerRemote ? remote : oldRemote, capture });
      if (!before) continue;

      const bytes = inbound ? delta(rtp.bytesReceived, before.rtp.bytesReceived) : delta(rtp.bytesSent, before.rtp.bytesSent);
      const frames = inbound ? delta(rtp.framesDecoded, before.rtp.framesDecoded) : delta(rtp.framesEncoded, before.rtp.framesEncoded);
      if ((bytes ?? 0) < 0 || (frames ?? 0) < 0) continue;
      const bps = (bytes ?? 0) * 8_000 / (nowMs - before.at);

      if (inbound) {
        const packets = delta(rtp.packetsReceived, before.rtp.packetsReceived);
        const dropped = delta(rtp.framesDropped, before.rtp.framesDropped);
        if (Math.max(bytes ?? 0, frames ?? 0, packets ?? 0, dropped ?? 0) === 0) continue;
        result.inboundBps += bps;
        result.inbound = worst(result.inbound, this.inboundHealth(packets, lossDelta(rtp, before.rtp), frames, dropped));
      } else {
        const encoder = this.encoderHealth(rtp.qualityLimitationReason, frames, capture, before.capture);
        if (Math.max(bytes ?? 0, frames ?? 0) === 0 && encoder !== 'bad') continue;
        result.outboundBps += bps;
        // A remote report is timestamped at local RTCP receipt and can be reused by getStats.
        const fresh = newerRemote && remote.timestamp > before.rtp.timestamp
          && rtp.timestamp - remote.timestamp <= this.thresholds.maxRemoteAgeMs;
        const feedback = fresh ? this.remoteHealth(remote, oldRemote?.id === remote.id ? oldRemote : undefined) : 'unknown';
        result.outbound = worst(result.outbound, worst(encoder, feedback));
      }
    }
    this.previous = next;
    return result;
  }

  private encoderHealth(reason: RTCQualityLimitationReason | undefined, encoded?: number,
    capture?: CaptureSample, previous?: CaptureSample): Health {
    if (reason === 'none') return 'good';
    if (reason !== 'cpu' && reason !== 'bandwidth') return 'unknown';
    if (encoded === undefined || !capture || capture.id !== previous?.id || capture.fpsCap !== previous.fpsCap) return 'unknown';

    // A limit can be reported while the encoder keeps up with capture and the current tier.
    const seconds = (capture.timestamp - previous.timestamp) / 1_000;
    const expected = Math.min(capture.frames - previous.frames, capture.fpsCap * seconds);
    if (seconds <= 0 || expected < this.thresholds.outboundMinFrames) return 'unknown';
    return encoded < expected * this.thresholds.outboundMinFrameRatio ? 'bad' : 'good';
  }

  private inboundHealth(packets?: number, lost?: number, decoded?: number, dropped?: number): Health {
    const { inboundMinPackets, inboundLossFraction, inboundMinFrames, inboundDropFraction } = this.thresholds;
    let health: Health = 'unknown';
    if (packets !== undefined && packets >= 0 && lost !== undefined && packets + lost >= inboundMinPackets) {
      health = lost / (packets + lost) >= inboundLossFraction ? 'bad' : 'good';
    }
    if (decoded !== undefined && dropped !== undefined && dropped >= 0 && decoded + dropped >= inboundMinFrames) {
      health = worst(health, dropped / (decoded + dropped) >= inboundDropFraction ? 'bad' : 'good');
    }
    return health;
  }

  private remoteHealth(remote: Stat, previous?: Stat): Health {
    const { outboundLossFraction, outboundMinLostPackets, outboundRttSeconds } = this.thresholds;
    const rtt = remote.roundTripTime;
    const measurements = delta(remote.roundTripTimeMeasurements, previous?.roundTripTimeMeasurements);
    const hasRtt = finite(rtt) && rtt >= 0 && (measurements === undefined || measurements > 0);
    if (hasRtt && rtt >= outboundRttSeconds) return 'bad';

    const fraction = remote.fractionLost;
    if (finite(fraction) && fraction >= 0 && fraction <= 1) return fraction >= outboundLossFraction ? 'bad' : 'good';
    const comparable = previous && remote.timestamp - previous.timestamp <= this.thresholds.maxRemoteAgeMs;
    const lost = comparable ? lossDelta(remote, previous) : undefined;
    const received = comparable ? delta(remote.packetsReceived, previous.packetsReceived) : undefined;
    if (lost !== undefined && received !== undefined && received >= 0 && lost + received >= outboundMinLostPackets) {
      return lost / (lost + received) >= outboundLossFraction ? 'bad' : 'good';
    }
    if (lost !== undefined && lost >= outboundMinLostPackets) return 'bad';
    return hasRtt || lost === 0 ? 'good' : 'unknown';
  }
}
