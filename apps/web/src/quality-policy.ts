import type { Quality, QualityReason, ShareTier } from '@multi-live/protocol';

export type Health = 'good' | 'bad' | 'unknown';
export const SAMPLE_MS = 1500;
const BAD_SAMPLES = 2;
const GOOD_SAMPLES = 4;
const PROBE_SAMPLES = 6;

export class PressureGate {
  level = 0;
  probe = false;
  recovering = false;
  private bad = 0;
  private good = 0;
  private unknown = 0;
  private clearSamples = 0;

  sample(health: Health) {
    this.bad = health === 'bad' ? this.bad + 1 : 0;
    this.good = health === 'good' ? this.good + 1 : 0;
    this.unknown = health === 'unknown' ? this.unknown + 1 : 0;
    if (this.bad >= BAD_SAMPLES) {
      this.level = Math.min(4, this.level + 1);
      this.probe = false;
      this.recovering = true;
      this.clearSamples = 0;
      this.bad = 0;
    } else if (this.good >= GOOD_SAMPLES && this.level > 0) {
      this.level--;
      this.probe = false;
      this.good = 0;
    } else if (this.level >= 2 && this.unknown >= PROBE_SAMPLES) {
      // Without active egress, one small overflow stream can test the link again.
      this.probe = true;
    }
    if (this.level === 0 && health === 'good') this.clearSamples++;
    else this.clearSamples = 0;
    if (this.clearSamples >= GOOD_SAMPLES) this.recovering = false;
  }
}

export const qualityRank: Record<Quality, number> = { off: 0, 'preview-low': 1, preview: 2, 'hd-low': 3, hd: 4, ultra: 5 };
const budgetMbps: Record<Quality, number> = { off: 0, 'preview-low': .22, preview: .45, 'hd-low': 2.5, hd: 4, ultra: 6 };
export const DEFAULT_BUDGET = { inbound: 12, outbound: 9 };

export type Flow = { id: string; tier: ShareTier; order: number; wanted: Quality; current: Quality };
export type Decision = { quality: Quality; reason?: QualityReason };
const isHd = (quality: Quality) => qualityRank[quality] >= qualityRank['hd-low'];

export function allocateQuality(flows: Flow[], level: number, maxMbps: number, options: { probe?: boolean; pauseAllOverflow?: boolean } = {}) {
  const choices = new Map<string, Decision>();
  const overflow = flows.filter((item) => item.tier === 'overflow' && item.wanted !== 'off').sort((a, b) => b.order - a.order);
  const latest = overflow[0];
  const standard = flows.filter((f) => f.tier === 'standard' && f.wanted !== 'off').sort((a, b) => a.order - b.order);
  const probe = options.probe && flows.every((f) => qualityRank[f.current] <= qualityRank['preview-low']) ? standard[0] ?? overflow.at(-1) : undefined;
  const sorted = [...flows].sort((a, b) => {
    const priority = (f: Flow) => Number(f.tier === 'overflow') * 4 + Number(!isHd(f.current));
    return priority(a) - priority(b) || a.order - b.order;
  });
  let available = maxMbps;
  for (const f of sorted) {
    // Reserve transport for the remaining standard thumbnails before allowing upgrades.
    const reservation = sorted.filter((item) => item !== f && !choices.has(item.id) && item.tier === 'standard' && item.wanted !== 'off')
      .reduce((total, item) => total + budgetMbps[level > 0 || item.wanted === 'preview-low' ? 'preview-low' : 'preview'], 0);
    let quality = f.wanted;
    if (level > 0 && quality !== 'off') {
      if (f === probe) quality = 'preview-low';
      else if (f.tier === 'overflow' && (f.current === 'off' || (level >= 2 && (options.pauseAllOverflow || f === latest)))) quality = 'off';
      else if (level >= 2 && f.current === 'off') quality = 'off';
      else if (!isHd(quality) || !isHd(f.current) || level >= 4) quality = 'preview-low';
      else if (level >= 3) quality = 'hd-low';
    }
    let reason: QualityReason | undefined = quality !== f.wanted ? 'pressure' : undefined;
    if (budgetMbps[quality] > Math.max(0, available - reservation) + .0001) {
      const affordable = (['ultra', 'hd', 'hd-low', 'preview', 'preview-low', 'off'] as const).find((option) =>
        qualityRank[option] <= qualityRank[quality] && budgetMbps[option] <= Math.max(0, available - reservation) + .0001)!;
      quality = affordable;
      reason = 'budget';
    }
    available -= budgetMbps[quality];
    choices.set(f.id, { quality, reason });
  }
  return choices;
}

export function summarizeHealth(samples: { health: Health; bps: number }[]): Health {
  if (samples.some((sample) => sample.health === 'bad')) return 'bad';
  const active = samples.filter((sample) => sample.health !== 'unknown' || sample.bps > 0);
  return active.length > 0 && active.every((sample) => sample.health === 'good') ? 'good' : 'unknown';
}
