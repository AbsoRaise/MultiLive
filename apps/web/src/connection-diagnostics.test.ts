import { expect, it } from 'vitest';
import { ConnectionStats, mediaConnectionStatus, receivedVideoStatus, shouldShowVideoLoader } from './connection-diagnostics';
import { describeIceChecks, MediaTrace, readMediaEvidence } from './media-trace';

function report(...rows: (RTCStats & Record<string, unknown>)[]): RTCStatsReport {
  return new Map(rows.map((row) => [row.id, row]));
}

function connectedReport(timestamp: number, sent: number, received: number, pairId = 'selected') {
  return report(
    { id: 'transport', type: 'transport', timestamp, selectedCandidatePairId: pairId },
    { id: 'another-transport', type: 'transport', timestamp, selectedCandidatePairId: pairId },
    { id: pairId, type: 'candidate-pair', timestamp, state: 'succeeded', localCandidateId: 'local', remoteCandidateId: 'remote', bytesSent: sent, bytesReceived: received, currentRoundTripTime: 0.043 },
    { id: 'unused', type: 'candidate-pair', timestamp, state: 'succeeded', bytesSent: 990_000, currentRoundTripTime: 0.5 },
    { id: 'local', type: 'local-candidate', timestamp, candidateType: 'host', address: '192.0.2.12' },
    { id: 'remote', type: 'remote-candidate', timestamp, candidateType: 'relay', address: '203.0.113.12' },
    { id: 'video', type: 'inbound-rtp', timestamp, kind: 'video', bytesReceived: 750, framesReceived: 6, framesDecoded: 0 },
    { id: 'audio', type: 'inbound-rtp', timestamp, kind: 'audio', bytesReceived: 8_000 },
  );
}

it('reports RTT, path and rates for the selected pair only without exposing addresses', () => {
  const stats = new ConnectionStats();
  expect(stats.sample(connectedReport(1000, 2000, 3000)).uploadBps).toBeNull();
  const next = stats.sample(connectedReport(2000, 3000, 6000));
  expect(next).toEqual({
    routes: [{ local: 'host', remote: 'relay' }], rttMs: 43, uploadBps: 8000, downloadBps: 24000,
    videoBytes: 750, framesReceived: 6, framesDecoded: 0,
  });
  expect(JSON.stringify(next)).not.toMatch(/192\.0\.2|203\.0\.113/);
});

it('distinguishes zero bitrate from missing samples and starts a new baseline after pair changes', () => {
  const stats = new ConnectionStats();
  stats.sample(connectedReport(1000, 2000, 3000));
  expect(stats.sample(connectedReport(2000, 2000, 3000)).downloadBps).toBe(0);
  expect(stats.sample(connectedReport(3000, 9000, 9000, 'new-pair')).uploadBps).toBeNull();
  expect(stats.sample(connectedReport(4000, 8000, 10_000, 'new-pair')).uploadBps).toBeNull();
  expect(stats.sample(report())).toMatchObject({ routes: [], rttMs: null, uploadBps: null, downloadBps: null, framesDecoded: null });
});

it('keeps a duplicate sample as baseline and reports candidate types only when selected', () => {
  const stats = new ConnectionStats();
  stats.sample(connectedReport(1000, 1000, 1000));
  expect(stats.sample(connectedReport(1000, 1000, 1000)).uploadBps).toBeNull();
  expect(stats.sample(connectedReport(2000, 3000, 1000)).uploadBps).toBe(16000);
  expect(stats.sample(report({ id: 'unused', type: 'candidate-pair', timestamp: 3000, state: 'succeeded', nominated: true })).routes).toEqual([]);
});

it('records unsuccessful ICE checks and separates incoming and outgoing video without exposing stats identifiers', () => {
  const evidence = readMediaEvidence(report(
    { id: 'private-pair', type: 'candidate-pair', timestamp: 1000, state: 'failed', requestsSent: 9, responsesReceived: 0 },
    { id: 'second-pair', type: 'candidate-pair', timestamp: 1000, state: 'in-progress', requestsSent: 3 },
    { id: 'transport', type: 'transport', timestamp: 1000, dtlsState: 'connecting' },
    { id: 'receive', type: 'inbound-rtp', timestamp: 1000, kind: 'video', packetsReceived: 12, framesDecoded: 0, codecId: 'codec' },
    { id: 'send', type: 'outbound-rtp', timestamp: 1000, kind: 'video', packetsSent: 19, framesEncoded: 6, codecId: 'codec' },
    { id: 'codec', type: 'codec', timestamp: 1000, mimeType: 'video/VP9', sdpFmtpLine: 'private-text' },
    { id: 'audio', type: 'inbound-rtp', timestamp: 1000, kind: 'audio', packetsReceived: 98 },
  ));
  expect(evidence.checks).toMatchObject({ pairs: 2, selected: 0, states: { failed: 1, 'in-progress': 1 }, requests: 12, responses: null });
  expect(evidence).toMatchObject({
    dtls: ['connecting'], incoming: { packets: 12, frames: 0, codecs: ['VP9'] },
    outgoing: { packets: 19, frames: 6, codecs: ['VP9'] },
  });
  expect(JSON.stringify(evidence)).not.toMatch(/private-pair|private-text/);
  expect(readMediaEvidence(report())).toMatchObject({ checks: null, incoming: { packets: null, frames: null, codecs: [] } });
});

it('reports both ICE directions and per-pair metadata without exposing endpoint identifiers', () => {
  const evidence = readMediaEvidence(report(
    { id: 'private-local', type: 'local-candidate', timestamp: 1, candidateType: 'srflx', protocol: 'udp', address: '192.0.2.2', port: 56789 },
    { id: 'private-remote', type: 'remote-candidate', timestamp: 1, candidateType: 'host', protocol: 'udp', address: '203.0.113.2' },
    { id: 'secret-pair', type: 'candidate-pair', timestamp: 1, localCandidateId: 'private-local', remoteCandidateId: 'private-remote', state: 'failed', requestsSent: 9, responsesReceived: 0, requestsReceived: 3, responsesSent: 3 },
    { id: 'other-pair', type: 'candidate-pair', timestamp: 1, localCandidateId: 'private-local', remoteCandidateId: 'missing', state: 'waiting', requestsSent: 0, responsesReceived: Number.NaN, requestsReceived: -1 },
  ));
  expect(evidence.checks).toMatchObject({ requests: 9, responses: null, requestsReceived: null, responsesSent: null });
  expect(evidence.checks?.details).toEqual([
    { local: 'srflx', remote: 'host', protocol: 'udp', state: 'failed', selected: false, requests: 9, responses: 0, requestsReceived: 3, responsesSent: 3 },
    { local: 'srflx', remote: 'unknown', protocol: 'udp', state: 'waiting', selected: false, requests: 0, responses: null, requestsReceived: null, responsesSent: null },
  ]);
  expect(JSON.stringify(evidence)).not.toMatch(/private-|secret-pair|192\.0\.2\.2|203\.0\.113\.2|56789/);
});

it('describes observed ICE failure without treating missing fields or historical paths as proof', () => {
  const observations = (responses?: number, state = 'failed') => readMediaEvidence(report({
    id: 'pair', type: 'candidate-pair', timestamp: 1, state, requestsSent: 9, responsesReceived: responses,
  })).checks;
  expect(describeIceChecks(observations(0))).toContain('未观测到响应');
  expect(describeIceChecks(observations(2))).toContain('已有响应，但未选定候选对');
  expect(describeIceChecks(observations(2, 'succeeded'))).toContain('已有响应，但未选定候选对');
  expect(describeIceChecks(observations())).toContain('证据不足');
  expect(describeIceChecks(null)).toContain('证据不足');
});

it('keeps full ICE totals while bounding exported candidate rows and prioritizing the selected pair', () => {
  const details = Array.from({ length: 25 }, (_, i) => ({
    id: `pair-${i}`, type: 'candidate-pair' as const, timestamp: 1, state: i === 24 ? 'succeeded' : 'failed',
    requestsSent: 1, responsesReceived: i === 24 ? 1 : 0, requestsReceived: 0, responsesSent: 0,
  }));
  const { checks } = readMediaEvidence(report(...details,
    { id: 'transport', type: 'transport', timestamp: 1, selectedCandidatePairId: 'pair-24' }));
  expect(checks).toMatchObject({ pairs: 25, selected: 1, requests: 25, responses: 1, omitted: 1 });
  expect(checks?.details).toHaveLength(24);
  expect(checks?.details[0]).toMatchObject({ selected: true, state: 'succeeded' });
  expect(describeIceChecks(checks)).toContain('曾报告已选候选对');
});

it('keeps failed-attempt evidence when ICE restarts and bounds sanitized trace history', () => {
  const trace = new MediaTrace();
  trace.candidate('local', 'host');
  trace.candidate('remote', 'srflx');
  trace.candidate('applied', 'srflx');
  trace.record('ICE · failed');
  trace.iceError(701);
  trace.iceError(701);
  trace.sample(readMediaEvidence(report({ id: 'pair', type: 'candidate-pair', timestamp: 1000, state: 'failed', requestsSent: 3, responsesReceived: 0 })));
  trace.sample(readMediaEvidence(report()));
  trace.restart();
  const { current, previous } = trace.snapshot();
  expect(previous?.checks).toMatchObject({ states: { failed: 1 }, requests: 3, responses: 0 });
  expect(previous?.candidates).toMatchObject({ local: { host: 1 }, remote: { srflx: 1 }, applied: { srflx: 1 } });
  expect(previous?.iceErrors).toEqual([701]);
  expect(previous?.events.map(({ label }) => label)).toContain('ICE · failed');
  expect(current.events.map(({ label }) => label)).toEqual(['已请求 ICE 重连']);
  expect(current.checks).toBeNull();
  for (let i = 0; i < 80; i++) trace.record(`测试事件 ${i}`);
  expect(trace.snapshot().current.events).toHaveLength(32);
  expect(previous?.events.map(({ label }) => label)).toContain('ICE · failed');
});

it('shows the video loader only for an inactive subscribed video still waiting to start', () => {
  const video = { wanted: 'hd', applied: 'off', active: false } as const;
  expect(shouldShowVideoLoader({ state: 'connecting', iceState: 'checking' }, video)).toBe(true);
  expect(shouldShowVideoLoader({ state: 'connected' }, { ...video, pending: true })).toBe(true);
  expect(shouldShowVideoLoader({ state: 'connected' }, { ...video, applied: 'hd' })).toBe(true);
  expect(shouldShowVideoLoader({ state: 'connecting', iceState: 'failed' }, video)).toBe(false);
  expect(shouldShowVideoLoader({ state: 'disconnected' }, video)).toBe(false);
  expect(shouldShowVideoLoader({ state: 'connecting', negotiationFailed: true }, video)).toBe(false);
  expect(shouldShowVideoLoader({ state: 'connecting' }, { ...video, wanted: 'off' })).toBe(false);
  expect(shouldShowVideoLoader({ state: 'connected' }, { ...video, restriction: 'pressure' })).toBe(false);
  expect(shouldShowVideoLoader({ state: 'connected' }, { ...video, rejected: true })).toBe(false);
  expect(shouldShowVideoLoader({ state: 'connected' }, { ...video, applied: 'hd', playbackIssue: 'error' })).toBe(false);
  expect(shouldShowVideoLoader({ state: 'connected' }, { ...video, applied: 'hd', active: true })).toBe(false);
});

it('distinguishes media failure from room status and waiting for traffic, decode and playback', () => {
  expect(mediaConnectionStatus({ state: 'failed', iceState: 'failed' })).toBe('ICE 连接失败');
  expect(mediaConnectionStatus({ state: 'connecting', iceState: 'checking' })).toBe('正在检查媒体连接');
  expect(mediaConnectionStatus({ state: 'connected', iceState: 'connected' })).toBe('媒体已连接');
  const stats = new ConnectionStats().sample(connectedReport(1000, 0, 0));
  const video = { wanted: 'hd', applied: 'hd', active: false } as const;
  expect(receivedVideoStatus(video, null)).toBe('尚未收到视频');
  expect(receivedVideoStatus(video, stats)).toBe('已收到视频数据，尚未解码');
  expect(receivedVideoStatus({ ...video, active: true, playbackIssue: 'blocked' }, stats)).toBe('浏览器阻止播放');
  expect(receivedVideoStatus({ ...video, wanted: 'off', applied: 'off' }, null)).toBe('未订阅画面');
  expect(receivedVideoStatus({ ...video, applied: 'off', restriction: 'pressure' }, null)).toBe('已暂停 · 优先保护现有画面');
  expect(receivedVideoStatus({ ...video, applied: 'off', pending: true }, null)).toBe('正在请求画面');
  expect(receivedVideoStatus({ ...video, applied: 'off', rejected: true }, null)).toBe('共享端未能应用画质');
});
