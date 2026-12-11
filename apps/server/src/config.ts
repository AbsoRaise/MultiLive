import { createHmac } from 'node:crypto';
import type { IceServer } from '@multi-live/protocol';

const DEV_ORIGINS = ['http://localhost:5173', 'http://127.0.0.1:5173'];
const TURN_TTL_SECONDS = 3600;

function list(value: string | undefined): string[] {
  return value?.split(',').map((item) => item.trim()).filter(Boolean) ?? [];
}

function readOrigin(value: string): string {
  const url = URL.parse(value);
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:') ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('PUBLIC_ORIGINS must contain HTTP or HTTPS origins.');
  }
  return url.origin;
}

export function readConfig(env: NodeJS.ProcessEnv, development: boolean) {
  const host = env.HOST?.trim() || '127.0.0.1';
  // The preview runner sets PORT for Vite; the API has a separate dev port.
  const port = Number(env.API_PORT?.trim() || (!development && env.PORT?.trim()) || '3001');
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('API_PORT/PORT must be an integer from 1 to 65535.');
  }

  const origins = list(env.PUBLIC_ORIGINS).map(readOrigin);
  const allowedOrigins = new Set(origins.length > 0 ? origins : development ? DEV_ORIGINS : []);
  const stunUrls = list(env.STUN_URLS);
  const turnUrls = list(env.TURN_URLS);
  const turnSecret = env.TURN_SECRET;
  if (turnUrls.length > 0 && !turnSecret) {
    throw new Error('TURN_SECRET is required when TURN_URLS is configured.');
  }

  return {
    host,
    port,
    remoteControl: env.REMOTE_CONTROL === '1',
    allowsOrigin(origin: string, requestOrigin: string) {
      return allowedOrigins.has(origin) || (origins.length === 0 && origin === requestOrigin);
    },
    iceServers(memberId: string, roomStunUrls?: string[], roomTurnUrls?: string[], roomTurnSecret?: string): IceServer[] {
      const roomConfigured = (roomStunUrls?.length ?? 0) + (roomTurnUrls?.length ?? 0) > 0;
      const selectedStunUrls = roomConfigured ? roomStunUrls ?? [] : stunUrls;
      const selectedTurnUrls = roomConfigured ? roomTurnUrls ?? [] : turnUrls;
      const selectedTurnSecret = roomConfigured ? roomTurnSecret : turnSecret;
      const servers: IceServer[] = [];
      if (selectedStunUrls.length > 0) servers.push({ urls: selectedStunUrls });
      if (selectedTurnUrls.length > 0 && selectedTurnSecret) {
        const expiresAt = Math.floor(Date.now() / 1000) + TURN_TTL_SECONDS;
        const username = `${expiresAt}:${memberId}`;
        const credential = createHmac('sha1', selectedTurnSecret).update(username).digest('base64');
        servers.push({ urls: selectedTurnUrls, username, credential });
      }
      return servers;
    },
    hasTurnSecret: Boolean(turnSecret),
  };
}

export type ServerConfig = ReturnType<typeof readConfig>;
