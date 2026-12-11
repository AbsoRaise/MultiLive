import type { ShareTier } from '@multi-live/protocol';

export type WatchQuality = 'off' | 'preview' | 'hd' | 'ultra';

export function wantedQuality(tier: ShareTier, standardCount: number, preference?: WatchQuality, fullscreen = false): WatchQuality {
  if (tier === 'overflow' && (!preference || preference === 'off')) return 'off';
  if (fullscreen) return 'ultra';
  return preference === 'ultra' || preference === 'hd' || preference === 'preview' ? preference
    : standardCount === 1 ? 'hd' : 'preview';
}
