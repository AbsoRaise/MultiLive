import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readConfig } from '#config';
import { buildServer } from '#server';
import { localMediaSettings } from './local-media-settings.ts';
import { localOperator } from './local-operator.ts';

it('restores saved media settings across launcher restarts, only on the authorized local entry', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'multilive-settings-'));
  const file = join(directory, 'media.json');
  const settings = { stunUrls: ['stun:stun.example.org:3478'], turnUrls: ['turn:turn.example.org:3478'], turnSecret: 'local-test-only-secret' };
  const empty = { stunUrls: [], turnUrls: [] };
  const path = '/api/local-media-settings';
  async function launch(run: (request: (body?: object, token?: string, entry?: string, origin?: string) => Promise<Response>, token: string, publicEntry: string) => Promise<void>) {
    const operator = localOperator(async () => {}, () => 'https://rooms.example.org');
    const { app } = await buildServer(readConfig({}, false), undefined, undefined, operator.config, localMediaSettings(file));
    try {
      const publicEntry = await app.listen({ host: '127.0.0.1', port: 0 });
      const address = app.server.address();
      if (!address || typeof address === 'string') throw new Error('Missing public listener address');
      const publicUrl = `http://127.0.0.1:${address.port}`;
      await operator.listen(app.server);
      const entry = new URL(operator.entryURL());
      const post = (route: string, body: object | undefined, token?: string, listener = entry.origin, origin = entry.origin) =>
        fetch(`${listener}${route}`, { method: body === undefined ? 'POST' : 'PUT', headers: { origin, ...(body && { 'content-type': 'application/json' }), ...(token && { authorization: `Bearer ${token}` }) }, ...(body && { body: JSON.stringify(body) }) });
      const response = await fetch(`${entry.origin}/api/local-access`, { method: 'POST', headers: { origin: entry.origin, 'content-type': 'application/json' }, body: JSON.stringify({ token: new URLSearchParams(entry.hash.slice(1)).get('local') }) });
      expect(response.status).toBe(200);
      await run((body, token, listener, origin) => post(path, body, token, listener, origin), (await response.json()).accessToken, publicUrl);
    } finally {
      await operator.close();
      const closing = app.close();
      app.server.closeAllConnections();
      await closing;
    }
  }
  try {
    await launch(async (request, token, publicEntry) => {
      expect((await request()).status).toBe(403);
      expect((await request(undefined, token, publicEntry)).status).toBe(404);
      expect((await request({ settings }, token, publicEntry)).status).toBe(404);
      expect((await request({}, token, undefined, 'https://other.example.org')).status).toBe(404);
      expect(await (await request(undefined, token)).json()).toEqual(empty);
      expect((await request({ settings: { stunUrls: settings.stunUrls, turnUrls: settings.turnUrls } }, token)).status).toBe(400);
      const saved = await request({ settings }, token);
      expect(saved.status).toBe(204);
      expect(saved.headers.get('cache-control')).toBe('no-store');
      expect(await saved.text()).toBe('');
      expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(settings);
      if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
    });
    await launch(async (request, token, publicEntry) => {
      expect((await request(undefined, token, publicEntry)).status).toBe(404);
      const restored = await request(undefined, token);
      expect(restored.headers.get('cache-control')).toBe('no-store');
      expect(await restored.json()).toEqual(settings);
      expect((await request({ settings: { ...empty, turnSecret: settings.turnSecret } }, token)).status).toBe(204);
    });
    await launch(async (request, token) => {
      expect(await (await request(undefined, token)).json()).toEqual(empty);
      await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
