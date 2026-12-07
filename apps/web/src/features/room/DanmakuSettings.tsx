import { Modal } from '../../components/ui';
import { danmakuRanges, defaultDanmakuPreferences } from './danmaku-preferences';
import type { DanmakuPreferences } from './danmaku-preferences';

const rangeKeys = ['fontSize', 'speed', 'opacity'] as const;

export function DanmakuSettings({ preferences, onChange, onClose }: {
  preferences: DanmakuPreferences;
  onChange: (preferences: DanmakuPreferences) => void;
  onClose: () => void;
}) {
  return <Modal title="弹幕设置" icon="sliders" onClose={onClose}>
    <div className="danmaku-settings">
      <label className="danmaku-toggle">
        <input type="checkbox" checked={preferences.enabled} onChange={(event) => onChange({ ...preferences, enabled: event.currentTarget.checked })}/>
        显示弹幕
      </label>
      {rangeKeys.map((key) => {
        const { label, min, max, step, unit } = danmakuRanges[key];
        const value = preferences[key];
        return <label className="danmaku-setting" key={key}>
          <span>{label}</span><span aria-hidden="true">{value}{unit}</span>
          <input type="range" min={min} max={max} step={step} value={value} aria-label={label} aria-valuetext={`${value}${unit}`}
            onChange={(event) => onChange({ ...preferences, [key]: event.currentTarget.valueAsNumber })}/>
        </label>;
      })}
      <p>速度从下一条弹幕生效。</p>
    </div>
    <div className="modal-actions">
      <button type="button" className="button" onClick={() => onChange(defaultDanmakuPreferences)}>恢复默认</button>
      <button type="button" className="button primary" onClick={onClose}>完成</button>
    </div>
  </Modal>;
}
