import { readFile, stat } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { createPinggyIdentity } from './pinggy-identity.ts';

it('creates separate temporary OpenSSH identities and removes both key files on disposal', async () => {
  const signal = new AbortController().signal;
  const first = await createPinggyIdentity(signal);
  try {
    const second = await createPinggyIdentity(signal);
    try {
      expect(second.path).not.toBe(first.path);
      const firstPublic = await readFile(`${first.path}.pub`, 'utf8');
      const secondPublic = await readFile(`${second.path}.pub`, 'utf8');
      expect(firstPublic).toMatch(/^ssh-ed25519 [A-Za-z0-9+/=]+\s*$/);
      expect(secondPublic).not.toBe(firstPublic);
      const privateFile = await stat(first.path);
      expect(privateFile.isFile()).toBe(true);
      if (process.platform !== 'win32') expect(privateFile.mode & 0o077).toBe(0);
    } finally { await second.dispose(); }
    await expect(stat(second.path)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { await first.dispose(); }
  await first.dispose();
  await expect(stat(first.path)).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(stat(`${first.path}.pub`)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('rejects cancellation before preparing any identity', async () => {
  const signal = AbortSignal.abort(new Error('cancelled'));
  await expect(createPinggyIdentity(signal)).rejects.toBe(signal.reason);
});
