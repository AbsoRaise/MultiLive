import { describe, expect, it } from 'vitest';
import { wantedQuality } from './watch-quality';

describe('viewer quality preference', () => {
  it('starts a sole standard share in HD and defaults to smooth when there are several shares', () => {
    expect(wantedQuality('standard', 1)).toBe('hd');
    expect(wantedQuality('standard', 2)).toBe('preview');
  });

  it('keeps explicit preferences as the share count changes', () => {
    expect(wantedQuality('standard', 1, 'preview')).toBe('preview');
    expect(wantedQuality('standard', 4, 'hd')).toBe('hd');
    expect(wantedQuality('standard', 4, 'ultra')).toBe('ultra');
  });

  it('requests ultra during fullscreen, then restores the preference', () => {
    expect(wantedQuality('standard', 2, 'preview', true)).toBe('ultra');
    expect(wantedQuality('standard', 2, 'preview', false)).toBe('preview');
  });

  it('never auto-subscribes to overflow, even when reconciling fullscreen', () => {
    expect(wantedQuality('overflow', 1)).toBe('off');
    expect(wantedQuality('overflow', 1, 'off', true)).toBe('off');
    expect(wantedQuality('overflow', 5, 'preview', true)).toBe('ultra');
    expect(wantedQuality('standard', 1, 'off')).toBe('hd');
  });
});
