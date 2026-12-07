import { open } from 'node:fs/promises';
import { TextDecoder } from 'node:util';

const utf8 = new TextDecoder('utf-8', { fatal: true });
const unsafeSegment = /[\x00-\x1f:<>"|?*]|[. ]$|^(?:CON|PRN|AUX|NUL|COM[0-9¹²³]|LPT[0-9¹²³]) *(?:\.|$)/i;

// Only the regular, single-volume ZIP layout used by the pinned releases is supported.
// This is a preflight; system bsdtar still applies its default extraction safeguards.
export async function validateToolZip(archive: string, signal: AbortSignal) {
  const file = await open(archive, 'r');
  async function read(size: number, offset: number) {
    signal.throwIfAborted();
    const buffer = Buffer.alloc(size);
    const { bytesRead } = await file.read(buffer, 0, size, offset);
    if (bytesRead !== size) throw new Error('ZIP 归档不完整');
    return buffer;
  }
  try {
    const { size } = await file.stat();
    if (size < 22) throw new Error('ZIP 归档不完整');
    const tail = await read(Math.min(size, 65_557), Math.max(0, size - 65_557));
    let end = tail.length - 22;
    while (end >= 0 && (tail.readUInt32LE(end) !== 0x06054b50 || end + 22 + tail.readUInt16LE(end + 20) !== tail.length)) end--;
    if (end < 0) throw new Error('找不到 ZIP 目录');
    const count = tail.readUInt16LE(end + 10);
    const length = tail.readUInt32LE(end + 12);
    const start = tail.readUInt32LE(end + 16);
    if (count === 0 || count > 40_000 || length > 16_000_000 || tail.readUInt32LE(end + 4) !== 0 ||
        tail.readUInt16LE(end + 8) !== count || start + length !== size - tail.length + end) throw new Error('不支持的 ZIP 目录布局');
    const directory = await read(length, start);
    let offset = 0, expanded = 0;
    const seen = new Set<string>();
    for (let i = 0; i < count; i++) {
      signal.throwIfAborted();
      if (offset + 46 > length || directory.readUInt32LE(offset) !== 0x02014b50) throw new Error('ZIP 目录条目无效');
      const flags = directory.readUInt16LE(offset + 8);
      const method = directory.readUInt16LE(offset + 10);
      const nameLen = directory.readUInt16LE(offset + 28);
      const extraLen = directory.readUInt16LE(offset + 30);
      const commentLen = directory.readUInt16LE(offset + 32);
      const attr = directory.readUInt32LE(offset + 38);
      const local = directory.readUInt32LE(offset + 42);
      const type = (attr >>> 16) & 0xf000;
      const next = offset + 46 + nameLen + extraLen + commentLen;
      expanded += directory.readUInt32LE(offset + 24);
      if (next > length || (flags & 1) || ![0, 8].includes(method) || ![0, 0x4000, 0x8000].includes(type) ||
          (attr & 0x400) || directory.readUInt16LE(offset + 34) !== 0 || expanded > 1_000_000_000 ||
          local + 30 + nameLen + directory.readUInt32LE(offset + 20) > start) throw new Error('ZIP 包含不支持的条目');
      const rawName = directory.subarray(offset + 46, offset + 46 + nameLen);
      const name = utf8.decode(rawName);
      const segments = name.replace(/\/$/, '').split('/');
      const key = segments.join('/').toLowerCase();
      if (name.includes('\\') || segments.some((s) => !s || unsafeSegment.test(s)) || seen.has(key)) throw new Error('ZIP 包含不安全或重复的路径');
      seen.add(key);
      // Check the local name too, so the reader cannot pick a different path.
      const header = await read(30 + nameLen, local);
      if (header.readUInt32LE(0) !== 0x04034b50 || header.readUInt16LE(26) !== nameLen || !header.subarray(30).equals(rawName)) {
        throw new Error('ZIP 本地条目与目录不一致');
      }
      offset = next;
    }
    if (offset !== length) throw new Error('ZIP 目录尾部无效');
  } finally { await file.close(); }
}
