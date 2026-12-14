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

  it('requires sustained fresh pressure before degrading existing HD to a thumbnail', () => {
    const gate = new PressureGate();
    const share = flow('game', { focused: true });
    const quality = () => allocateQuality([share], gate.level, 9).get(share.id)?.quality;
    for (let i = 0; i < 6; i++) gate.sample('bad');
    expect(quality()).toBe('hd-low');
    share.current = 'hd-low';
    for (let i = 0; i < 3; i++) gate.sample('bad');
    expect(quality()).toBe('hd-low');
    for (let i = 0; i < 4; i++) gate.sample('good');
    expect(quality()).toBe('hd');

    gate.sample('bad');
    gate.sample('bad');
    for (let i = 0; i < 5; i++) gate.sample('bad');
    expect(quality()).toBe('hd-low');
    gate.sample('unknown');
    for (let i = 0; i < 5; i++) gate.sample('bad');
    expect(quality()).toBe('hd-low');
    gate.sample('bad');
    expect(quality()).toBe('preview-low');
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

  it('reserves the requested tier for the focused share before allocating other thumbnails', () => {
    const flows = [
      flow('older-thumbnail', { order: 1, wanted: 'hd', current: 'preview' }),
      flow('focused', { order: 8, wanted: 'hd', current: 'hd', focused: true }),
      flow('thumbnail', { order: 9, wanted: 'preview', current: 'preview' }),
    ];
    const decisions = allocateQuality(flows, 0, 4.5);
    expect(decisions.get('focused')).toEqual({ quality: 'hd', reason: undefined });
    expect(decisions.get('older-thumbnail')?.quality).toBe('preview-low');
    expect(decisions.get('thumbnail')?.quality).toBe('preview-low');
  });

  it('still lowers the focused share when its own requested bitrate exceeds the budget', () => {
    const decisions = allocateQuality([
      flow('focused', { wanted: 'ultra', current: 'ultra', focused: true }),
      flow('thumbnail', { wanted: 'preview', current: 'preview' }),
    ], 0, 2.7);
    expect(decisions.get('focused')).toEqual({ quality: 'hd-low', reason: 'budget' });
  });

  it('keeps current HD ahead of new HD when no share is focused', () => {
    const decisions = allocateQuality([
      flow('first', { order: 1, wanted: 'hd', current: 'preview' }),
      flow('second', { order: 8, wanted: 'hd', current: 'hd' }),
    ], 0, 4.5);
    expect(decisions.get('second')?.quality).toBe('hd');
    expect(decisions.get('first')?.quality).toBe('preview');
  });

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
