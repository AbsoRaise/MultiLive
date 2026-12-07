import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { validateToolZip } from './share-zip.ts';

function fixture(name: string, attribute = 0, localName = name) {
  const raw = Buffer.from(name), localRaw = Buffer.from(localName);
  const local = Buffer.alloc(30 + localRaw.length);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(localRaw.length, 26);
  localRaw.copy(local, 30);
  const central = Buffer.alloc(46 + raw.length);
  central.writeUInt32LE(0x02014b50);
  central.writeUInt16LE(raw.length, 28);
  central.writeUInt32LE(attribute, 38);
  raw.copy(central, 46);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(local.length, 16);
  return Buffer.concat([local, central, end]);
}

async function validate(data: Buffer) {
  const temp = await mkdtemp(join(tmpdir(), 'multilive-zip-'));
  const archive = join(temp, 'fixture.zip');
  try {
    await writeFile(archive, data);
    await validateToolZip(archive, new AbortController().signal);
  } finally { await rm(temp, { recursive: true, force: true }); }
}

it('accepts a regular relative ZIP entry', async () => {
  await expect(validate(fixture('bin/tool.exe', 0x81a40000))).resolves.toBeUndefined();
});

it.each(['../outside', '/absolute', 'C:relative', 'bin\\..\\outside', 'bin/file:stream', 'bin/NUL.txt', 'bin/name.'])(
  'rejects the unsafe ZIP path %s', async (path) => {
    await expect(validate(fixture(path))).rejects.toThrow('路径');
  },
);

it('rejects a symlink and a mismatch between the local and central path', async () => {
  await expect(validate(fixture('bin/link', 0xa1ff0000))).rejects.toThrow('不支持的条目');
  await expect(validate(fixture('bin/tool.exe', 0, 'bin/evil.exe'))).rejects.toThrow('不一致');
});
