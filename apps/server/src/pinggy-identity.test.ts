import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createPinggyIdentity, resolveOpenSsh } from './pinggy-identity.ts';

it('skips an existing OpenSSH pair when the bootstrap probe cannot run it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multilive-ssh-pairs-'));
  try {
    const broken = join(root, 'broken'), working = join(root, 'working');
    const suffix = process.platform === 'win32' ? '.exe' : '';
    for (const dir of [broken, working]) {
      await mkdir(dir);
      for (const name of ['ssh', 'ssh-keygen']) await writeFile(join(dir, `${name}${suffix}`), 'fixture', { mode: 0o755 });
    }
    vi.stubEnv('SystemRoot', root);
    vi.stubEnv('MULTILIVE_OPENSSH_DIR', '');
    vi.stubEnv('PATH', [broken, working].join(delimiter));
    const probe = vi.fn(async ({ ssh }: { ssh: string }) => ssh === join(working, `ssh${suffix}`));
    await expect(resolveOpenSsh(probe)).resolves.toEqual({ ssh: join(working, `ssh${suffix}`), keygen: join(working, `ssh-keygen${suffix}`) });
    expect(probe).toHaveBeenCalledTimes(2);
    await expect(resolveOpenSsh(async () => false)).rejects.toThrow('找不到配套');
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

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
