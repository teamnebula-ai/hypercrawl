/**
 * Minimal, bounded reader for OLE2 / Compound File Binary ([MS-CFB]) containers,
 * the wrapper of legacy .doc, .xls and .ppt files.
 *
 * Reads the header, the FAT (through the DIFAT), the directory and the mini stream,
 * and returns the root storage's streams. Every sector chain is walked with a step
 * limit and a visited set, so a cyclic or truncated FAT fails fast with CfbError
 * instead of looping; stream sizes are capped and never trusted for allocation
 * beyond the file's own length.
 */

export class CfbError extends Error {}

export interface CfbArchive {
  /** Names of the streams directly under the root storage. */
  names: string[];
  has(name: string): boolean;
  /** Bytes of a root stream (name compared case-insensitively), or null. */
  read(name: string): Buffer | null;
}

const MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const ENDOFCHAIN = 0xfffffffe;
const FREESECT = 0xffffffff;
const NOSTREAM = 0xffffffff;
const MAX_REGULAR = 0xfffffffa;

/** True when the bytes start with the compound-file signature. */
export function looksLikeCfb(buf: Uint8Array): boolean {
  return buf.length >= 512 && MAGIC.every((b, i) => buf[i] === b);
}

interface DirEntry { name: string; type: number; left: number; right: number; child: number; start: number; size: number }

export function openCfb(input: Uint8Array, opts: { maxStreamBytes?: number } = {}): CfbArchive {
  const buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (!looksLikeCfb(buf)) throw new CfbError("not a compound file");
  const maxStream = opts.maxStreamBytes ?? 64 * 1024 * 1024;
  const shift = buf.readUInt16LE(0x1e);
  const miniShift = buf.readUInt16LE(0x20);
  if (shift !== 9 && shift !== 12) throw new CfbError(`unsupported sector size 2^${shift}`);
  if (miniShift !== 6) throw new CfbError(`unsupported mini sector size 2^${miniShift}`);
  const ss = 1 << shift;
  const nSectors = Math.floor((buf.length - ss) / ss) + (buf.length % ss ? 1 : 0);
  const sectorAt = (sid: number): number => {
    if (sid > MAX_REGULAR || sid >= nSectors) throw new CfbError(`sector ${sid} is outside the file (corrupt chain)`);
    return (sid + 1) * ss;
  };
  const numFat = buf.readUInt32LE(0x2c);
  const firstDir = buf.readUInt32LE(0x30);
  const cutoff = buf.readUInt32LE(0x38);
  const firstMiniFat = buf.readUInt32LE(0x3c);
  const numMiniFat = buf.readUInt32LE(0x40);
  let difatSid = buf.readUInt32LE(0x44);
  const numDifat = buf.readUInt32LE(0x48);
  if (numFat > nSectors || numDifat > nSectors || numMiniFat > nSectors) throw new CfbError("corrupt compound file header");

  // FAT sector ids: 109 in the header, then DIFAT sectors (last slot = next DIFAT).
  const fatSids: number[] = [];
  for (let i = 0; i < 109 && fatSids.length < numFat; i++) fatSids.push(buf.readUInt32LE(0x4c + i * 4));
  const seenDifat = new Set<number>();
  for (let n = 0; n < numDifat && fatSids.length < numFat; n++) {
    if (difatSid === ENDOFCHAIN || difatSid === FREESECT) break;
    if (seenDifat.has(difatSid)) throw new CfbError("cyclic DIFAT chain (corrupt)");
    seenDifat.add(difatSid);
    const at = sectorAt(difatSid);
    for (let i = 0; i < ss / 4 - 1 && fatSids.length < numFat; i++) fatSids.push(buf.readUInt32LE(at + i * 4));
    difatSid = buf.readUInt32LE(at + ss - 4);
  }
  const fat = new Uint32Array(fatSids.length * (ss / 4));
  fatSids.forEach((sid, k) => {
    const at = sectorAt(sid);
    for (let i = 0; i < ss / 4; i++) fat[k * (ss / 4) + i] = buf.readUInt32LE(at + i * 4);
  });

  /** Sector ids of a chain, bounded by the table size; throws on a cycle. */
  const chain = (start: number, table: Uint32Array, what: string): number[] => {
    const out: number[] = [];
    const seen = new Set<number>();
    let sid = start;
    while (sid !== ENDOFCHAIN) {
      if (sid === FREESECT || sid > MAX_REGULAR || sid >= table.length) {
        if (out.length === 0 && (sid === FREESECT || sid === ENDOFCHAIN)) break;
        throw new CfbError(`broken ${what} sector chain (corrupt)`);
      }
      if (seen.has(sid)) throw new CfbError(`cyclic ${what} sector chain (corrupt)`);
      seen.add(sid);
      out.push(sid);
      sid = table[sid]!;
    }
    return out;
  };
  const readChain = (start: number, size: number): Buffer => {
    const sids = chain(start, fat, "FAT");
    if (sids.length * ss < size) throw new CfbError("stream is shorter than its declared size (corrupt chain)");
    const parts = sids.slice(0, Math.ceil(size / ss)).map((sid) => buf.subarray(sectorAt(sid), Math.min(buf.length, sectorAt(sid) + ss)));
    return Buffer.concat(parts).subarray(0, size);
  };

  // Directory: 128-byte entries along the directory chain.
  const dirSids = chain(firstDir, fat, "directory");
  const dir: DirEntry[] = [];
  for (const sid of dirSids) {
    const at = sectorAt(sid);
    for (let o = at; o + 128 <= at + ss && o + 128 <= buf.length; o += 128) {
      const nameLen = Math.min(64, buf.readUInt16LE(o + 64));
      const name = buf.toString("utf16le", o, o + Math.max(0, nameLen - 2));
      const sizeLo = buf.readUInt32LE(o + 120);
      const sizeHi = shift === 12 ? buf.readUInt32LE(o + 124) : 0;
      dir.push({
        name,
        type: buf[o + 66]!,
        left: buf.readUInt32LE(o + 68),
        right: buf.readUInt32LE(o + 72),
        child: buf.readUInt32LE(o + 76),
        start: buf.readUInt32LE(o + 116),
        size: sizeHi ? Number.MAX_SAFE_INTEGER : sizeLo,
      });
    }
  }
  const root = dir[0];
  if (!root || root.type !== 5) throw new CfbError("compound file has no root entry");

  // Root children: an in-order walk of the red-black tree under root.child.
  const streams = new Map<string, DirEntry>();
  const names: string[] = [];
  const visited = new Set<number>();
  const walk = (id: number, depth: number): void => {
    if (id === NOSTREAM || id >= dir.length) return;
    if (visited.has(id) || depth > 64) throw new CfbError("cyclic directory tree (corrupt)");
    visited.add(id);
    const e = dir[id]!;
    walk(e.left, depth + 1);
    if (e.type === 2) {
      const key = e.name.toLowerCase();
      if (!streams.has(key)) { streams.set(key, e); names.push(e.name); }
    }
    walk(e.right, depth + 1);
  };
  walk(root.child, 0);

  let mini: { stream: Buffer; fat: Uint32Array } | null = null;
  const miniStream = (): { stream: Buffer; fat: Uint32Array } => {
    if (mini) return mini;
    const miniFatBytes = numMiniFat > 0 ? readChain(firstMiniFat, numMiniFat * ss) : Buffer.alloc(0);
    const mfat = new Uint32Array(miniFatBytes.length / 4);
    for (let i = 0; i < mfat.length; i++) mfat[i] = miniFatBytes.readUInt32LE(i * 4);
    const rootSize = Math.min(root.size, buf.length);
    mini = { stream: root.start === ENDOFCHAIN ? Buffer.alloc(0) : readChain(root.start, rootSize), fat: mfat };
    return mini;
  };

  const read = (name: string): Buffer | null => {
    const e = streams.get(name.toLowerCase());
    if (!e) return null;
    if (e.size > maxStream) throw new CfbError(`stream ${e.name} exceeds the size cap`);
    if (e.size === 0) return Buffer.alloc(0);
    if (e.size >= cutoff) {
      if (e.size > buf.length) throw new CfbError(`stream ${e.name} is larger than the file (corrupt)`);
      return readChain(e.start, e.size);
    }
    const m = miniStream();
    const sids = chain(e.start, m.fat, "mini FAT");
    if (sids.length * 64 < e.size) throw new CfbError(`mini stream ${e.name} is shorter than its size (corrupt chain)`);
    const parts = sids.map((sid) => {
      if ((sid + 1) * 64 > m.stream.length) throw new CfbError(`mini sector ${sid} is outside the mini stream (corrupt)`);
      return m.stream.subarray(sid * 64, sid * 64 + 64);
    });
    return Buffer.concat(parts).subarray(0, e.size);
  };

  return { names, has: (n) => streams.has(n.toLowerCase()), read };
}

/**
 * Title and author from a `\x05SummaryInformation` property set ([MS-OLEPS]):
 * PIDSI_TITLE = 2, PIDSI_AUTHOR = 4, as VT_LPSTR (code page) or VT_LPWSTR.
 */
export function summaryInfo(stream: Buffer | null): { title?: string; author?: string } {
  if (!stream || stream.length < 48) return {};
  try {
    const nSets = stream.readUInt32LE(24);
    if (nSets < 1) return {};
    const setOff = stream.readUInt32LE(44);
    if (setOff + 8 > stream.length) return {};
    const count = Math.min(stream.readUInt32LE(setOff + 4), 256);
    const props = new Map<number, number>();
    for (let i = 0; i < count; i++) {
      const p = setOff + 8 + i * 8;
      if (p + 8 > stream.length) break;
      props.set(stream.readUInt32LE(p), setOff + stream.readUInt32LE(p + 4));
    }
    let codepage = 1252;
    const cpAt = props.get(1);
    if (cpAt !== undefined && cpAt + 6 <= stream.length && stream.readUInt16LE(cpAt) === 2) codepage = stream.readUInt16LE(cpAt + 4);
    const str = (pid: number): string | undefined => {
      const at = props.get(pid);
      if (at === undefined || at + 8 > stream.length) return undefined;
      const type = stream.readUInt16LE(at);
      const len = stream.readUInt32LE(at + 4);
      if (type === 0x1e) {
        const raw = stream.subarray(at + 8, Math.min(stream.length, at + 8 + len));
        const text = codepage === 65001 ? raw.toString("utf8") : codepage === 1200 ? raw.toString("utf16le") : raw.toString("latin1");
        return text.replace(/\0+$/, "").trim() || undefined;
      }
      if (type === 0x1f) {
        return stream.toString("utf16le", at + 8, Math.min(stream.length, at + 8 + len * 2)).replace(/\0+$/, "").trim() || undefined;
      }
      return undefined;
    };
    const title = str(2);
    const author = str(4);
    return { ...(title ? { title } : {}), ...(author ? { author } : {}) };
  } catch {
    return {};
  }
}
