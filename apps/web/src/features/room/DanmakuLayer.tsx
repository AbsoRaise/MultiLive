import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { ChatMessage } from '@multi-live/protocol';
import type { DanmakuPreferences } from './danmaku-preferences';

const defaultScrollMs = 12_000;
const laneGapMs = 180;

type Flight = { id: string; text: string; lane: number; delay: number; duration: number; expiresAt: number };

export function DanmakuLayer({ chat, preferences }: { chat: readonly ChatMessage[]; preferences: DanmakuPreferences }) {
  const { fontSize, speed, opacity } = preferences;
  const duration = Math.round(defaultScrollMs * 100 / speed);
  const [flights, setFlights] = useState<Flight[]>([]);
  const previousChat = useRef(chat);
  const laneFreeAt = useRef([0, 0, 0]);

  useEffect(() => {
    if (previousChat.current === chat) return;
    const known = new Set(previousChat.current.map(({ id }) => id));
    previousChat.current = chat;
    const now = performance.now();
    const lanes = laneFreeAt.current;
    const next: Flight[] = [];
    for (const { id, text } of chat) {
      if (known.has(id)) continue;
      const lane = lanes.indexOf(Math.min(...lanes));
      const delay = Math.max(0, lanes[lane] - now);
      // Bound the wait during busy chat. The sidebar keeps the full chat.
      if (delay > duration + laneGapMs) break;
      const end = now + delay + duration;
      lanes[lane] = end + laneGapMs;
      next.push({ id, text, lane, delay, duration, expiresAt: end + 1_000 });
    }
    if (next.length) setFlights((current) => [...current, ...next]);
  }, [chat, duration]);

  useEffect(() => {
    if (!flights.length) return;
    // Clear entries even if CSS animations are disabled or cancelled.
    const nextExpiry = Math.min(...flights.map(({ expiresAt }) => expiresAt));
    const timeout = window.setTimeout(() => {
      const now = performance.now();
      setFlights((current) => current.filter(({ expiresAt }) => expiresAt > now));
    }, Math.ceil(Math.max(0, nextExpiry - performance.now())));
    return () => window.clearTimeout(timeout);
  }, [flights]);

  return <div className="danmaku-layer" aria-hidden="true" style={{ fontSize, '--danmaku-opacity': opacity / 100 } as CSSProperties}>
    {flights.map(({ id, text, lane, delay, duration }) => <div key={id} className="danmaku-flight"
      style={{ '--danmaku-lane': lane, animationDelay: `${delay}ms`, animationDuration: `${duration}ms` } as CSSProperties}
      onAnimationEnd={() => setFlights((current) => current.filter((item) => item.id !== id))}>
      <span className="danmaku-message" dir="auto">{text}</span>
    </div>)}
  </div>;
}
