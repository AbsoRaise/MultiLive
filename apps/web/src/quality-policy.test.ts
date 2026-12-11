import { describe, expect, it } from 'vitest';
import { allocateQuality, PressureGate, summarizeHealth } from './quality-policy';
import type { Flow } from './quality-policy';

const flow = (id: string, settings: Partial<Flow> = {}): Flow => ({ id, tier: 'standard', order: 0, wanted: 'hd', current: 'hd', ...settings });

describe('pressure smoothing', () => {
  it('ignores one-off problems and needs sustained, measured recovery', () => {
    const gate = new PressureGate();
    gate.sample('bad');
    gate.sample('unknown');
    gate.sample('bad');
    expect(gate.level).toBe(0);
    for (let i = 0; i < 5; i++) gate.sample('bad');
    expect(gate.level).toBe(3);
    for (let i = 0; i < 8; i++) gate.sample('unknown');
    expect(gate.level).toBe(3);
    expect(gate.probe).toBe(true);
    for (let i = 0; i < 4; i++) gate.sample('good');
    expect(gate.level).toBe(2);
    expect(gate.probe).toBe(false);
    expect(gate.recovering).toBe(true);
    for (let i = 0; i < 16; i++) gate.sample('good');
    expect(gate.level).toBe(0);
    expect(gate.recovering).toBe(false);
  });

  it('does not treat idle or incomplete observations as measured good', () => {
    expect(summarizeHealth([])).toBe('unknown');
    expect(summarizeHealth([{ health: 'good', bps: 80 }, { health: 'unknown', bps: 10 }])).toBe('unknown');
    expect(summarizeHealth([{ health: 'good', bps: 80 }, { health: 'unknown', bps: 0 }])).toBe('good');
  });
});

describe('quality allocation', () => {
  const standard = [flow('active'), flow('new', { current: 'preview' })];
  const overflow = [flow('early', { tier: 'overflow', order: 5, wanted: 'preview', current: 'preview' }),
    flow('late', { tier: 'overflow', order: 6, wanted: 'preview', current: 'preview' })];

  it('limits new HD, then pauses the newest overflow before lowering existing HD', () => {
    const levelOne = allocateQuality([...standard, ...overflow], 1, 12);
    expect(levelOne.get('active')?.quality).toBe('hd');
    expect(levelOne.get('new')).toEqual({ quality: 'preview-low', reason: 'pressure' });
    expect(levelOne.get('late')?.quality).toBe('preview-low');
    const levelTwo = allocateQuality([...standard, ...overflow], 2, 12);
    expect(levelTwo.get('active')?.quality).toBe('hd');
    expect(levelTwo.get('early')?.quality).toBe('preview-low');
    expect(levelTwo.get('late')?.quality).toBe('off');
    expect(allocateQuality(standard, 3, 12).get('active')?.quality).toBe('hd-low');
    expect(allocateQuality([flow('ultra', { wanted: 'ultra' })], 0, 9).get('ultra')?.quality).toBe('ultra');
    expect(allocateQuality(standard, 4, 12).get('active')?.quality).toBe('preview-low');
  });

  it('preserves an ultra request when bandwidth allows it and reports budget downgrades', () => {
    expect(allocateQuality([flow('ultra', { wanted: 'ultra' })], 0, 9).get('ultra')).toEqual({ quality: 'ultra', reason: undefined });
    expect(allocateQuality([flow('ultra', { wanted: 'ultra' })], 0, 4.5).get('ultra')).toEqual({ quality: 'hd', reason: 'budget' });
  });

  it('reserves bandwidth for standard previews and probes only one paused overflow', () => {
    expect(allocateQuality(standard.map((item) => ({ ...item, current: 'off' })), 0, .9).get('new')).toEqual({ quality: 'preview', reason: 'budget' });
    const paused = overflow.map((item) => ({ ...item, current: 'off' as const }));
    const probe = allocateQuality(paused, 2, 12, { probe: true, pauseAllOverflow: true });
    expect(probe.get('early')?.quality).toBe('preview-low');
    expect(probe.get('late')?.quality).toBe('off');
  });

  it('defers new standard viewers under sustained pressure but permits a single recovery probe', () => {
    const waiting = [flow('first', { current: 'off' }), flow('second', { current: 'off', order: 1 })];
    expect(allocateQuality(waiting, 2, 12).get('first')?.quality).toBe('off');
    const probe = allocateQuality(waiting, 2, 12, { probe: true });
    expect(probe.get('first')?.quality).toBe('preview-low');
    expect(probe.get('second')?.quality).toBe('off');
    waiting[0].current = 'preview-low';
    expect(allocateQuality(waiting, 2, 12, { probe: true }).get('first')?.quality).toBe('preview-low');
  });
});
