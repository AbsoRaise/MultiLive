import { expect, it } from 'vitest';
import { ConnectionStats, mediaConnectionStatus, receivedVideoStatus } from './connection-diagnostics';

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
