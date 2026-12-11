import { chmod, mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { createBody } from '@multi-live/protocol';

export type MediaSettings = Pick<ReturnType<typeof createBody.parse>, 'stunUrls' | 'turnUrls' | 'turnSecret'>;

export function parseMediaSettings(value: unknown): MediaSettings | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const parsed = createBody.safeParse({ ...value, name: 'MultiLive' });
  if (!parsed.success) return;
  const { stunUrls, turnUrls, turnSecret } = parsed.data;
  return { stunUrls, turnUrls, ...(turnUrls.length && turnSecret ? { turnSecret } : {}) };
}

function settingsFile() {
  const configured = process.platform === 'win32' ? process.env.LOCALAPPDATA : process.env.XDG_CONFIG_HOME;
  const base = configured && isAbsolute(configured) ? configured
    : join(homedir(), ...(process.platform === 'win32' ? ['AppData', 'Local'] : ['.config']));
  return join(base, 'MultiLive', 'media-settings.json');
}

export function localMediaSettings(file = settingsFile()) {
  return {
    parse: parseMediaSettings,
    async load(): Promise<MediaSettings> {
      const content = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return '{}';
        throw error;
      });
      const value = content.trim() ? JSON.parse(content) : undefined;
      const parsed = createBody.safeParse({ name: 'MultiLive', stunUrls: value?.stunUrls ?? [], turnUrls: value?.turnUrls ?? [], ...(value?.turnSecret && { turnSecret: value.turnSecret }) });
      const settings = parsed.success ? { stunUrls: parsed.data.stunUrls, turnUrls: parsed.data.turnUrls,
        ...(parsed.data.turnUrls.length && parsed.data.turnSecret ? { turnSecret: parsed.data.turnSecret } : {}) } : { stunUrls: [], turnUrls: [] };
      if (!settings) throw new Error('Invalid local media settings');
      return settings;
    },
    async save(settings: MediaSettings) {
      if (!settings.stunUrls.length && !settings.turnUrls.length) {
        await rm(file, { force: true });
        return;
      }
      const directory = dirname(file);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if (process.platform !== 'win32') await chmod(directory, 0o700);
      const staging = await mkdtemp(join(directory, '.media-settings-'));
      try {
        const temporary = join(staging, 'settings.json');
        await writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
        await rename(temporary, file);
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    },
  };
}
