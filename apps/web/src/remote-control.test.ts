import { describe, expect, it } from 'vitest';
import { controlPoint, ControlViewer, isControlKey, scrollSteps } from './remote-control';

const request = { to: 'host', toConnectionId: 'connection', shareId: 'share', sourceId: 'display', requestId: 'request' };
const grant = '4fa12963-496e-42f2-b845-7345124bf4f7';

function fixture() {
  const sent: unknown[] = [];
  const dc = { readyState: 'open' as RTCDataChannelState, bufferedAmount: 0, send: (value: string) => sent.push(JSON.parse(value)) };
  const viewer = new ControlViewer(request, dc, 0);
  return { viewer, sent, dc };
}

describe('viewer remote control', () => {
  it('ignores black bars and maps the actual drawing area', () => {
    const box = { left: 10, top: 20, width: 200, height: 200 };
    expect(controlPoint(box, 200, 100, 10, 30)).toBeNull();
    expect(controlPoint(box, 200, 100, 110, 120)).toEqual({ x: .5, y: .5 });
    expect(controlPoint(box, 0, 100, 110, 120)).toBeNull();
  });

  it('only sends authenticated, sequenced input after the matching channel grant', () => {
    const { viewer, dc, sent } = fixture();
    expect(viewer.send({ type: 'move', x: 0, y: 1 })).toBe(false);
    const packet = JSON.stringify({ type: 'grant', ...request, grant });
    expect(viewer.receive({ ...dc }, packet)).toBe(false);
    expect(viewer.receive(dc, JSON.stringify({ type: 'grant', requestId: 'other', grant }))).toBe(false);
    expect(viewer.receive(dc, packet)).toBe(true);
    expect(viewer.receive(dc, packet)).toBe(false);
    expect(viewer.send({ type: 'move', x: 0, y: 1 })).toBe(true);
    expect(viewer.send({ type: 'heartbeat' })).toBe(true);
    expect(sent).toEqual([{ type: 'move', x: 0, y: 1, grant, seq: 1 }, { type: 'heartbeat', grant, seq: 2 }]);
    viewer.stop();
    expect(viewer.send({ type: 'heartbeat' })).toBe(false);
  });

  it('reports an expired or congested session without replaying packets', () => {
    const { viewer, dc, sent } = fixture();
    expect(viewer.expired(30_001)).toBe(true);
    viewer.receive(dc, JSON.stringify({ type: 'grant', requestId: request.requestId, grant }));
    dc.bufferedAmount = 24_001;
    expect(viewer.send({ type: 'heartbeat' })).toBe(false);
    expect(sent).toHaveLength(0);
  });

  it('supports common keys and bounds Windows wheel steps', () => {
    expect(isControlKey('KeyA')).toBe(true);
    expect(isControlKey('AltLeft')).toBe(false);
    expect(isControlKey('F10')).toBe(false);
    expect(scrollSteps(1, 1)).toBe(-120);
    expect(scrollSteps(-4000, 0)).toBe(1200);
  });
});
