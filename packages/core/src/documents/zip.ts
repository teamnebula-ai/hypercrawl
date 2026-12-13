/**
 * Minimal, bounded ZIP reader (and a tiny writer for fixtures) for OOXML documents.
 *
 * Reads the central directory, then inflates only the entries asked for. Every
 * inflate is capped with zlib's `maxOutputLength`, against both a per-entry and a
 * whole-archive budget, so a zip bomb fails fast instead of exhausting memory. The
 * sizes declared in the headers are never trusted for allocation.
 */
import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";

export interface ZipLimits {
  /** Most central-directory entries accepted. */
  maxEntries: number;
  /** Most bytes one entry may inflate to. */
  maxEntryBytes: number;
  /** Most bytes all inflated entries together may reach. */
  maxTotalBytes: number;
}

export const DEFAULT_ZIP_LIMITS: ZipLimits = {
  maxEntries: 10_000,
  maxEntryBytes: 32 * 1024 * 1024,
  maxTotalBytes: 96 * 1024 * 1024,
};

export class ZipError extends Error {}

interface Entry {
  name: string;
  method: number;
  compressedSize: number;
  localOffset: number;
}

export interface ZipArchive {
  /** Entry names in central-directory order. */
  names: string[];
  has(name: string): boolean;
  /** Inflated bytes of one entry, or null when absent. Throws ZipError past a cap. */
  read(name: string): Buffer | null;
  /** UTF-8 text of one entry, or null when absent. */
  text(name: string): string | null;
}

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;

/** True when the bytes start with a local-file-header signature. */
export function looksLikeZip(buf: Uint8Array): boolean {
  return buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
}

export function openZip(input: Uint8Array, limits: Partial<ZipLimits> = {}): ZipArchive {
  const lim = { ...DEFAULT_ZIP_LIMITS, ...limits };
  const buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  // End-of-central-directory: within the last 22 + 65535 (comment) bytes.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) { eocd = i; break; }
  }
  if (eocd < 0) throw new ZipError("not a zip archive (no end of central directory)");
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff) throw new ZipError("zip64 archives are not supported");
  if (count > lim.maxEntries) throw new ZipError(`zip has ${count} entries (cap ${lim.maxEntries})`);
  if (cdOffset + cdSize > buf.length) throw new ZipError("truncated zip central directory");

  const entries = new Map<string, Entry>();
  let p = cdOffset;
  for (let n = 0; n < count; n++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CEN_SIG) throw new ZipError("corrupt zip central directory");
    const method = buf.readUInt16LE(p + 10);
    const compressedSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    if (!entries.has(name)) entries.set(name, { name, method, compressedSize, localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }

  let inflatedTotal = 0;
  const read = (name: string): Buffer | null => {
    const e = entries.get(name);
    if (!e) return null;
    const lo = e.localOffset;
    if (lo + 30 > buf.length || buf.readUInt32LE(lo) !== LOC_SIG) throw new ZipError(`corrupt local header for ${name}`);
    const start = lo + 30 + buf.readUInt16LE(lo + 26) + buf.readUInt16LE(lo + 28);
    const end = start + e.compressedSize;
    if (end > buf.length) throw new ZipError(`truncated zip entry ${name}`);
    const raw = buf.subarray(start, end);
    const budget = Math.min(lim.maxEntryBytes, lim.maxTotalBytes - inflatedTotal);
    let out: Buffer;
    if (e.method === 0) {
      if (raw.length > budget) throw new ZipError(`zip entry ${name} exceeds the size cap`);
      out = Buffer.from(raw);
    } else if (e.method === 8) {
      try {
        out = inflateRawSync(raw, { maxOutputLength: Math.max(1, budget) });
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === "ERR_BUFFER_TOO_LARGE" || /maxOutputLength|too large/i.test(String((err as Error).message))) {
          throw new ZipError(`zip entry ${name} exceeds the size cap`);
        }
        throw new ZipError(`zip entry ${name} could not be inflated`);
      }
    } else {
      throw new ZipError(`zip entry ${name} uses unsupported method ${e.method}`);
    }
    inflatedTotal += out.length;
    return out;
  };
  return {
    names: [...entries.keys()],
    has: (name) => entries.has(name),
    read,
    text: (name) => read(name)?.toString("utf8") ?? null,
  };
}

/** Build a zip (deflated entries). Used to generate fixtures; not a general writer. */
export function writeZip(files: Array<{ name: string; data: string | Uint8Array }>, opts: { store?: boolean } = {}): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const data = typeof f.data === "string" ? Buffer.from(f.data, "utf8") : Buffer.from(f.data);
    const body = opts.store ? data : deflateRawSync(data);
    const method = opts.store ? 0 : 8;
    const name = Buffer.from(f.name, "utf8");
    const crc = crc32(data);
    const loc = Buffer.alloc(30);
    loc.writeUInt32LE(LOC_SIG, 0);
    loc.writeUInt16LE(20, 4);
    loc.writeUInt16LE(0x0800, 6);
    loc.writeUInt16LE(method, 8);
    loc.writeUInt32LE(crc, 14);
    loc.writeUInt32LE(body.length, 18);
    loc.writeUInt32LE(data.length, 22);
    loc.writeUInt16LE(name.length, 26);
    locals.push(loc, name, body);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(CEN_SIG, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(method, 10);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(body.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, name);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}
