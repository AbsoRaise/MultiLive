import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);

export type OpenSshTools = { ssh: string; keygen: string };

export async function resolveOpenSsh(usable?: (tools: OpenSshTools) => Promise<boolean>) {
  const windows = process.platform === 'win32';
  const suffix = windows ? '.exe' : '';
  const root = process.env.SystemRoot;
  const system = windows && root && isAbsolute(root) ? [join(root, 'System32', 'OpenSSH')] : [];
  const preferred = process.env.MULTILIVE_OPENSSH_DIR;
  const search = (process.env.PATH ?? '').split(delimiter).map((entry) => entry.replace(/^"(.*)"$/, '$1'));
  for (const folder of new Set((preferred ? [preferred] : [...system, ...search]).filter((entry) => isAbsolute(entry)))) {
    const ssh = join(folder, `ssh${suffix}`);
    const keygen = join(folder, `ssh-keygen${suffix}`);
    try {
      const files = await Promise.all([stat(ssh), stat(keygen)]);
      if (!files.every((file) => file.isFile())) continue;
      if (!windows) await Promise.all([access(ssh, constants.X_OK), access(keygen, constants.X_OK)]);
      const pair = { ssh, keygen };
      if (!usable || await usable(pair)) return pair;
    } catch { /* Try the next directory that may contain both tools. */ }
  }
  throw new Error('找不到配套的 ssh 和 ssh-keygen，请安装完整的 OpenSSH 客户端并确认其在 PATH 中。');
}

export async function createPinggyIdentity(signal: AbortSignal) {
  signal.throwIfAborted();
  const { ssh, keygen } = await resolveOpenSsh();
  signal.throwIfAborted();
  let directory: string;
  try {
    directory = await mkdtemp(join(tmpdir(), 'multi-live-pinggy-'));
  } catch {
    signal.throwIfAborted();
    throw new Error('无法创建 Pinggy 临时密钥目录，请检查系统临时目录权限。');
  }
  const path = join(directory, 'identity');
  let deletion: Promise<void> | undefined;
  const dispose = () => deletion ??= rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  try {
    signal.throwIfAborted();
    // Empty comment prevents transmitting a system-generated user@host label.
    await execute(keygen, ['-q', '-t', 'ed25519', '-N', '', '-C', '', '-f', path], {
      signal, timeout: 8_000, windowsHide: true,
    });
    signal.throwIfAborted();
    return { ssh, path, dispose };
  } catch (error) {
    await dispose().catch(() => undefined);
    signal.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error('找不到 ssh-keygen，请安装完整的 OpenSSH 客户端并确认其在 PATH 中。');
    }
    throw new Error('无法创建 Pinggy 临时密钥，请检查 OpenSSH 客户端和系统临时目录权限。');
  }
}
