export const danmakuRanges = {
  fontSize: { min: 12, max: 28, step: 1, unit: 'px', label: '弹幕字号' },
  speed: { min: 50, max: 200, step: 10, unit: '%', label: '弹幕速度' },
  opacity: { min: 20, max: 100, step: 5, unit: '%', label: '弹幕不透明度' },
} as const;

type RangeKey = keyof typeof danmakuRanges;
export type DanmakuPreferences = Record<RangeKey, number> & { enabled: boolean };

export const defaultDanmakuPreferences: DanmakuPreferences = {
  enabled: true,
  fontSize: 16,
  speed: 100,
  opacity: 90,
};

const storageKey = 'multi-live/danmaku-preferences';

export function readDanmakuPreferences(): DanmakuPreferences {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? 'null') as Partial<DanmakuPreferences> | null;
    function value(key: RangeKey) {
      const current = saved?.[key];
      const { min, max } = danmakuRanges[key];
      return typeof current === 'number' && Number.isFinite(current) && current >= min && current <= max
        ? current : defaultDanmakuPreferences[key];
    }
    return {
      enabled: typeof saved?.enabled === 'boolean' ? saved.enabled : defaultDanmakuPreferences.enabled,
      fontSize: value('fontSize'),
      speed: value('speed'),
      opacity: value('opacity'),
    };
  } catch { return defaultDanmakuPreferences; }
}

export function saveDanmakuPreferences(preferences: DanmakuPreferences) {
  try { localStorage.setItem(storageKey, JSON.stringify(preferences)); }
  catch { /* The current room still uses the chosen preferences. */ }
}
