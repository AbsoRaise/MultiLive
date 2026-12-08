import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import type { LocalAccess } from '@multi-live/protocol';
import type { ManagedHostRoom } from './remote-share.ts';

export class MissingLinkedTokenError extends Error {}

export type LocalOperator = {
  isPrivate: (request: IncomingMessage) => boolean;
  signalOrigin: () => string;
  exchange: (token: string) => LocalAccess | undefined;
  verify: (token: string | undefined) => boolean;
  runHost: (room: ManagedHostRoom) => Promise<void>;
  allowAdminFallback: boolean;
};

export function localOperator(runHost: LocalOperator['runHost'], publicOrigin: () => string | undefined, allowAdminFallback = false) {
  let origin: URL | undefined;
  let port: number | undefined;
  let bootstrap: { token: string; expires: number } | undefined;
  let accessToken: string | undefined;
  let server: Server | undefined;

  const config: LocalOperator = {
    isPrivate: (request) => port !== undefined && request.socket.localPort === port && request.headers.host === origin?.host,
    signalOrigin: () => origin!.origin,
    exchange(token) {
      const guestOrigin = publicOrigin();
      if (!guestOrigin || !bootstrap || Date.now() >= bootstrap.expires || !equal(token, bootstrap.token)) return;
      bootstrap = undefined;
      accessToken = randomBytes(32).toString('base64url');
      return { accessToken, publicOrigin: guestOrigin };
    },
    verify: (token) => !!(token && accessToken && equal(token, accessToken)),
    runHost,
    allowAdminFallback,
  };

  return {
    config,
    async listen(roomServer: Server) {
      const listener = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (request, response) => {
        roomServer.emit('request', request, response);
      });
      listener.on('upgrade', (request, socket, head) => roomServer.emit('upgrade', request, socket, head));
      server = listener;
      await new Promise<void>((resolve, reject) => {
        listener.once('error', reject);
        listener.listen(0, '127.0.0.1', resolve);
      });
      const address = listener.address();
      if (!address || typeof address === 'string') throw new Error('无法取得本机房间页面端口。');
      port = address.port;
      origin = new URL(`http://127.0.0.1:${port}`);
    },
    entryURL() {
      const url = new URL('/', config.signalOrigin());
      bootstrap = { token: randomBytes(32).toString('base64url'), expires: Date.now() + 120_000 };
      url.hash = `local=${bootstrap.token}`;
      return url.href;
    },
    async close() {
      if (!server) return;
      const listener = server;
      server = undefined;
      bootstrap = undefined;
      accessToken = undefined;
      await new Promise<void>((resolve) => {
        listener.close(() => resolve());
        listener.closeAllConnections();
      });
    },
  };
}

function equal(provided: string, expected: string) {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
