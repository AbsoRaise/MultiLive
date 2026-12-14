import { describe, expect, it } from 'vitest';
import { MediaHealth } from './media-health';

type Row = RTCStats & { [key: string]: unknown };
type Fields = Record<string, unknown>;

const empty = { inbound: 'unknown', outbound: 'unknown', inboundBps: 0, outboundBps: 0 };

function report(...rows: Row[]): RTCStatsReport {
  return new Map(rows.map((row) => [row.id, row]));
}

function inbound(timestamp: number, fields: Fields = {}): Row {
  return { id: 'in', type: 'inbound-rtp', kind: 'video', timestamp, ...fields };
}

function outbound(timestamp: number, fields: Fields = {}): Row {
  return { id: 'out', type: 'outbound-rtp', kind: 'video', timestamp, remoteId: 'feedback', ...fields };
}

function feedback(timestamp: number, fields: Fields = {}): Row {
  return { id: 'feedback', type: 'remote-inbound-rtp', kind: 'video', timestamp, localId: 'out', ...fields };
}

describe('MediaHealth', () => {
  it('requires a baseline and measures ingress and egress independently in bits per second', () => {
    const health = new MediaHealth();
    const first = report(
      inbound(100, { bytesReceived: 20_000, packetsReceived: 50, packetsLost: 0 }),
      outbound(100, { bytesSent: 40_000, framesEncoded: 20, qualityLimitationReason: 'none' }),
    );
    expect(health.sample(first, 100)).toEqual(empty);
    expect(health.sample(report(
      inbound(2_100, { bytesReceived: 120_000, packetsReceived: 150, packetsLost: 0 }),
      outbound(2_100, { bytesSent: 90_000, framesEncoded: 30, qualityLimitationReason: 'cpu' }),
    ), 2_100)).toEqual({ inbound: 'good', outbound: 'unknown', inboundBps: 400_000, outboundBps: 200_000 });
  });

  it.each(['cpu', 'bandwidth'])('checks real frame throughput before treating %s as bad', (reason) => {
    const health = new MediaHealth();
    const sample = (at: number, captured: number, encoded: number, cap = 30) => health.sample(report(
      outbound(at, { ssrc: 1, mediaSourceId: 'source', framesEncoded: encoded, bytesSent: encoded * 1_000, qualityLimitationReason: reason }),
      { id: 'source', type: 'media-source', kind: 'video', timestamp: at, frames: captured },
    ), at, cap).outbound;

    expect(sample(1_000, 0, 0)).toBe('unknown');
    expect(sample(2_500, 45, 45)).toBe('good');
    expect(sample(4_000, 51, 51)).toBe('unknown'); // Static content provides too few frames to diagnose.
    expect(sample(5_500, 96, 66)).toBe('bad');
    expect(sample(7_000, 141, 66)).toBe('bad'); // Capture continues even if encoding stalls completely.
    expect(sample(8_500, 186, 81, 12)).toBe('unknown'); // The interval straddles a change of cap.
    expect(sample(10_000, 231, 99, 12)).toBe('good'); // 12 fps is expected in this tier.
  });

  it('detects new Chrome-style UDP losses from local video RTP counters and recovers while total losses stay high', () => {
    const health = new MediaHealth();
    const sample = (at: number, packetsReceived: number, packetsLost: number) => health.sample(report(inbound(at, {
      bytesReceived: packetsReceived * 1_000, packetsReceived, packetsLost,
    })), at);

    expect(sample(1_000, 1_000, 500).inbound).toBe('unknown');
    expect(sample(2_000, 1_090, 510).inbound).toBe('bad');
    expect(sample(3_000, 1_190, 510).inbound).toBe('good');
    expect(sample(4_000, 1_290, 507).inbound).toBe('good');
  });

  it('detects dropped frames even with healthy packet counters and allows tuning the threshold', () => {
    const health = new MediaHealth({ inboundDropFraction: 0.1 });
    health.sample(report(inbound(1_000, { framesDecoded: 20, framesDropped: 1, packetsReceived: 80, packetsLost: 0 })), 1_000);
    expect(health.sample(report(inbound(2_000, {
      framesDecoded: 37, framesDropped: 4, packetsReceived: 160, packetsLost: 0,
    })), 2_000).inbound).toBe('bad');
  });

  it('ignores audio and returns unknown for idle, explicitly inactive or unmeasurable video', () => {
    const health = new MediaHealth();
    const sample = (at: number, bytes: number, active = true) => health.sample(report(
      inbound(at, { kind: 'audio', bytesReceived: bytes, packetsReceived: at, packetsLost: at }),
      inbound(at, { id: 'screen', bytesReceived: bytes }),
      outbound(at, { id: 'idle', bytesSent: 1_000, framesEncoded: 5, qualityLimitationReason: 'bandwidth' }),
      outbound(at, { id: 'paused', active, bytesSent: bytes, qualityLimitationReason: 'bandwidth' }),
      outbound(at, { kind: 'audio', bytesSent: bytes, qualityLimitationReason: 'cpu' }),
    ), at);

    expect(sample(1_000, 1_000)).toEqual(empty);
    expect(sample(2_000, 2_000, false)).toEqual({ ...empty, inboundBps: 8_000 });
    expect(sample(3_000, 2_000, false)).toEqual(empty);
    expect(health.sample(report(), 4_000)).toEqual(empty);
    expect(sample(5_000, 10_000)).toEqual(empty);
  });

  it('reports active egress bitrate when its encoder and remote quality signals are missing', () => {
    const health = new MediaHealth();
    health.sample(report(outbound(1_000, { bytesSent: 1_000, framesEncoded: 5 })), 1_000);
    expect(health.sample(report(outbound(2_000, { bytesSent: 25_000, framesEncoded: 8 })), 2_000))
      .toEqual({ ...empty, outboundBps: 192_000 });
  });

  it('applies each bound receiver report once, even when local snapshots overlap or arrive out of order', () => {
    const health = new MediaHealth();
    const old = feedback(900, { fractionLost: 0, packetsLost: 390, roundTripTime: 0.05 });
    const lossy = feedback(1_800, { fractionLost: 0.23, packetsLost: 420, roundTripTime: 0.05 });
    const recovered = feedback(3_800, { fractionLost: 0, packetsLost: 420, roundTripTime: 0.05 });
    const sample = (at: number, statsAt: number, remote: Row, reason?: RTCQualityLimitationReason) => health.sample(report(
      outbound(statsAt, { bytesSent: statsAt * 100, qualityLimitationReason: reason }), remote,
    ), at);

    expect(sample(1_000, 1_000, old)).toEqual(empty);
    expect(sample(2_000, 2_000, lossy).outbound).toBe('bad');
    expect(sample(2_100, 2_000, lossy)).toEqual(empty);
    expect(sample(2_200, 1_500, old)).toEqual(empty);
    expect(sample(2_150, 2_100, old)).toEqual(empty);
    expect(sample(3_000, 3_000, lossy).outbound).toBe('unknown');
    expect(sample(4_000, 4_000, recovered).outbound).toBe('good');
    expect(sample(5_000, 5_000, lossy, 'none').outbound).toBe('good');
  });

  it('uses cumulative remote loss only as a delta when fresh reports omit fractionLost', () => {
    const health = new MediaHealth();
    const sample = (at: number, remoteAt: number, packetsLost: number) => health.sample(report(
      outbound(at, { bytesSent: at * 100, qualityLimitationReason: 'none' }), feedback(remoteAt, { packetsLost }),
    ), at);

    expect(sample(1_000, 900, 500).outbound).toBe('unknown');
    expect(sample(2_000, 1_900, 500).outbound).toBe('good');
    expect(sample(3_000, 2_900, 525).outbound).toBe('bad');
    expect(sample(4_000, 2_900, 525).outbound).toBe('good');
    expect(sample(5_000, 4_900, 525).outbound).toBe('good');
    expect(sample(12_000, 11_900, 550).outbound).toBe('good');
  });

  it('uses RTT from the reverse video binding and ignores mismatched or old remote reports', () => {
    const health = new MediaHealth();
    const sample = (at: number, remote: Row) => health.sample(report(
      outbound(at, { remoteId: undefined, framesEncoded: at / 100, qualityLimitationReason: 'none' }), remote,
    ), at);

    expect(sample(1_000, feedback(900, { roundTripTime: 0.04 })).outbound).toBe('unknown');
    expect(sample(2_000, feedback(1_900, { roundTripTime: 1.2, localId: 'another' })).outbound).toBe('good');
    expect(sample(3_000, feedback(2_900, { roundTripTime: 1.2, kind: 'audio' })).outbound).toBe('good');
    expect(sample(4_000, feedback(3_900, { roundTripTime: 1.2, roundTripTimeMeasurements: 4 })).outbound).toBe('bad');
    expect(sample(5_000, feedback(4_900, { roundTripTime: 1.2, roundTripTimeMeasurements: 4 })).outbound).toBe('good');
    expect(sample(11_000, feedback(5_100, { roundTripTime: 1.2, roundTripTimeMeasurements: 5 })).outbound).toBe('good');
  });

  it('takes new baselines after counter resets or stream replacement', () => {
    const health = new MediaHealth();
    const sample = (at: number, bytesReceived: number, ssrc = 1) => health.sample(report(inbound(at, {
      ssrc, bytesReceived, packetsReceived: bytesReceived / 100, packetsLost: 0,
    })), at);

    expect(sample(1_000, 10_000)).toEqual(empty);
    expect(sample(2_000, 1_000)).toEqual(empty);
    expect(sample(3_000, 11_000)).toEqual({ ...empty, inbound: 'good', inboundBps: 80_000 });
    expect(sample(4_000, 15_000, 2)).toEqual(empty);
    expect(sample(5_000, 19_000, 2)).toEqual({ ...empty, inbound: 'good', inboundBps: 32_000 });
  });
});
