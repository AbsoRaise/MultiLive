import type { ControlRange } from '@multi-live/protocol';

export type Point = { x: number; y: number };
export type RemoteInput = { type: 'heartbeat' } | ({ type: 'move' } & Point) |
  ({ type: 'button'; button: number; down: boolean } & Point) | ({ type: 'wheel'; delta: number } & Point) |
  { type: 'key'; code: string; down: boolean };
export type ControlTarget = ControlRange & { to: string; toConnectionId: string };
export type InputChannel = Pick<RTCDataChannel, 'readyState' | 'bufferedAmount'> & { send(data: string): void };

const MAX_BUFFERED_BYTES = 8192;
const REQUEST_MS = 30_000;
const GRANT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const KEY_CODE = /^(?:Key[A-Z]|Digit[0-9]|Space|Enter|Backspace|Tab|Delete|Insert|Home|End|Page(?:Up|Down)|Arrow(?:Left|Right|Up|Down)|(?:Shift|Control)(?:Left|Right)|Minus|Equal|Bracket(?:Left|Right)|Backslash|Semicolon|Quote|Backquote|Comma|Period|Slash)$/;

export function isControlKey(code: string) { return KEY_CODE.test(code); }

export function scrollSteps(delta: number, deltaMode: number) {
  if (!Number.isFinite(delta) || delta === 0) return 0;
  const units = delta / (deltaMode === 0 ? 100 : 1);
  return -Math.sign(delta) * 120 * Math.min(10, Math.max(1, Math.round(Math.abs(units))));
}

export function controlPoint(box: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>, videoWidth: number,
  videoHeight: number, clientX: number, clientY: number): Point | null {
  if (!videoWidth || !videoHeight || !box.width || !box.height) return null;
  const scale = Math.min(box.width / videoWidth, box.height / videoHeight);
  const width = videoWidth * scale;
  const height = videoHeight * scale;
  const x = (clientX - box.left - (box.width - width) / 2) / width;
  const y = (clientY - box.top - (box.height - height) / 2) / height;
  return Number.isFinite(x) && x >= 0 && x <= 1 && Number.isFinite(y) && y >= 0 && y <= 1 ? { x, y } : null;
}

/** Viewer-side input gating; only the host's grant on this exact data channel enables sending. */
export class ControlViewer {
  private grant?: string;
  private sequence = 0;
  private stopped = false;
  private signaledApproval = false;

  constructor(readonly target: ControlTarget, readonly channel: InputChannel, private readonly requestedAt: number) {}

  get active() { return !this.stopped && Boolean(this.grant); }
  get approved() { return !this.stopped && this.signaledApproval; }

  approve() { if (!this.stopped) this.signaledApproval = true; }

  expired(now: number) { return !this.active && now - this.requestedAt >= REQUEST_MS; }

  receive(channel: InputChannel, data: unknown) {
    if (this.stopped || this.grant || this.channel !== channel || channel.readyState !== 'open' ||
        typeof data !== 'string' || data.length > 512 || this.expired(performance.now())) return false;
    try {
      const message = JSON.parse(data);
      if (message?.type !== 'grant' || message.requestId !== this.target.requestId ||
          typeof message.grant !== 'string' || !GRANT_ID.test(message.grant)) return false;
      this.grant = message.grant;
      return true;
    } catch { return false; }
  }

  send(event: RemoteInput) {
    if (!this.active || this.channel.readyState !== 'open' || this.channel.bufferedAmount >= MAX_BUFFERED_BYTES) return false;
    try {
      this.channel.send(JSON.stringify({ ...event, grant: this.grant, seq: ++this.sequence }));
      return true;
    } catch { return false; }
  }

  stop() {
    this.stopped = true;
    this.grant = undefined;
  }
}
