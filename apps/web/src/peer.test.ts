import { describe, expect, it } from 'vitest';
import { encodingFor } from './peer';
describe('outbound screen profiles', () => {
  it('keeps a 1080p source at 1080p in HD and scales previews down while retaining the frame rate cap', () => {
    const dimensions = { width: 1920, height: 1080 };
    expect(encodingFor('preview', dimensions)).toEqual({ scaleResolutionDownBy: 6, maxFramerate: 30, maxBitrate: 450_000 });
    expect(encodingFor('hd', dimensions)).toEqual({ scaleResolutionDownBy: 1, maxFramerate: 30, maxBitrate: 4_000_000 });
    expect(encodingFor('ultra', dimensions)).toEqual({ scaleResolutionDownBy: 1, maxFramerate: 30, maxBitrate: 6_000_000 });
  });

  it('fits portrait sources without distortion or upscaling and limits very large HD sources', () => {
    expect(encodingFor('preview', { width: 360, height: 640 }).scaleResolutionDownBy).toBeCloseTo(640 / 180);
    expect(encodingFor('preview', { width: 200, height: 120 }).scaleResolutionDownBy).toBe(1);
    expect(encodingFor('hd', { width: 3840, height: 2160 }).scaleResolutionDownBy).toBe(2);
  });
});
