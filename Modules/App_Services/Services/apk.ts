// Reads what an APK says about itself: package, version, oldest Android and
// signing certificate. Only the few parts of the file that hold them are read.
import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';

/** Bytes [start, end) of the file. */
export type ReadBytes = (start: number, end: number) => Promise<Buffer>;
export interface ApkInfo {
  packageName: string;
  versionName: string;
  build: number;
  minSdk: number;
  debuggable: boolean;
  /** null: not signed the way current Android needs (signature scheme v2 or newer). */
  certSha256: string | null;
  /** Processor types it has code for (lib/<abi>/…). */
  abis: string[];
}
export class NotAnApk extends Error {}
function need(ok: unknown, why: string): asserts ok {
  if (!ok) throw new NotAnApk(why);
}

export async function readApk(size: number, read: ReadBytes): Promise<ApkInfo> {
  try {
    // A ZIP file ends with a record that says where its list of files is.
    const tailStart = Math.max(0, size - 65_557);
    const tail = await read(tailStart, size);
    let end = tail.length - 22;
    while (end >= 0 && tail.readUInt32LE(end) !== 0x06054b50) end--;
    need(end >= 0, 'no ZIP directory');
    const listSize = tail.readUInt32LE(end + 12);
    const listStart = tail.readUInt32LE(end + 16);
    need(listSize > 0 && listSize < 16 * 1024 * 1024 && listStart + listSize <= size, 'bad ZIP directory');
    const list = await read(listStart, listStart + listSize);

    const abis = new Set<string>();
    let manifest: { method: number; packed: number; at: number } | null = null;
    for (let p = 0; p + 46 <= list.length && list.readUInt32LE(p) === 0x02014b50; ) {
      const nameLength = list.readUInt16LE(p + 28);
      const name = list.toString('utf8', p + 46, p + 46 + nameLength);
      if (name === 'AndroidManifest.xml') manifest = { method: list.readUInt16LE(p + 10), packed: list.readUInt32LE(p + 20), at: list.readUInt32LE(p + 42) };
      const abi = /^lib\/([^/]+)\/[^/]+\.so$/.exec(name);
      if (abi) abis.add(abi[1]!);
      p += 46 + nameLength + list.readUInt16LE(p + 30) + list.readUInt16LE(p + 32);
    }
    need(manifest && manifest.packed < 4 * 1024 * 1024, 'no AndroidManifest.xml');
    const head = await read(manifest.at, manifest.at + 30);
    need(head.readUInt32LE(0) === 0x04034b50, 'bad ZIP entry');
    const dataAt = manifest.at + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
    const packed = await read(dataAt, dataAt + manifest.packed);
    const xml = manifest.method === 0 ? packed : inflateRawSync(packed, { maxOutputLength: 16 * 1024 * 1024 });
    return { ...readManifest(xml), certSha256: await readCertificate(listStart, read), abis: [...abis] };
  } catch (e) {
    if (e instanceof NotAnApk) throw e;
    // Reading outside the buffers, or data that does not unpack.
    if (e instanceof RangeError || (e as { code?: string }).code?.startsWith('Z_')) throw new NotAnApk((e as Error).message);
    throw e;
  }
}

const ATTRIBUTES: Record<number, string> = { 0x0101021b: 'versionCode', 0x0101021c: 'versionName', 0x0101020c: 'minSdkVersion', 0x0101000f: 'debuggable' };

/** Android's binary XML: a list of texts, then the elements with numbers pointing into that list. */
function readManifest(b: Buffer) {
  need(b.length > 8 && b.readUInt16LE(0) === 0x0003, 'bad manifest');
  let texts: string[] = [];
  let ids: number[] = [];
  const found: Record<string, string | number> = {};
  for (let p = b.readUInt16LE(2); p + 8 <= b.length; ) {
    const type = b.readUInt16LE(p);
    const headerSize = b.readUInt16LE(p + 2);
    const size = b.readUInt32LE(p + 4);
    need(size >= 8 && p + size <= b.length, 'bad manifest');
    if (type === 0x0001) texts = readTexts(b.subarray(p, p + size));
    else if (type === 0x0180) ids = Array.from({ length: (size - headerSize) / 4 }, (_, i) => b.readUInt32LE(p + headerSize + i * 4));
    else if (type === 0x0102) {
      const element = p + headerSize;
      const tag = texts[b.readUInt32LE(element + 4)];
      const attributeSize = b.readUInt16LE(element + 10);
      const count = b.readUInt16LE(element + 12);
      for (let i = 0, a = element + b.readUInt16LE(element + 8); i < count; i++, a += attributeSize) {
        const nameIndex = b.readUInt32LE(a + 4);
        const name = ATTRIBUTES[ids[nameIndex] ?? 0] ?? texts[nameIndex];
        const value = b[a + 15] === 0x03 ? (texts[b.readUInt32LE(a + 16)] ?? '') : b.readInt32LE(a + 16);
        if (tag === 'manifest' || tag === 'uses-sdk' || tag === 'application') found[`${tag}.${name}`] ??= value;
      }
    }
    p += size;
  }
  const packageName = found['manifest.package'];
  const build = found['manifest.versionCode'];
  need(typeof packageName === 'string' && typeof build === 'number' && build > 0, 'no package or version in the manifest');
  const minSdk = found['uses-sdk.minSdkVersion'];
  return {
    packageName,
    build,
    versionName: String(found['manifest.versionName'] ?? build).slice(0, 100),
    minSdk: typeof minSdk === 'number' ? minSdk : 1,
    debuggable: !!found['application.debuggable'],
  };
}

function readTexts(b: Buffer) {
  const count = b.readUInt32LE(8);
  const utf8 = (b.readUInt32LE(16) & 0x100) !== 0;
  const start = b.readUInt32LE(20);
  const headerSize = b.readUInt16LE(2);
  need(headerSize + count * 4 <= b.length, 'bad manifest texts');
  return Array.from({ length: count }, (_, i) => {
    let p = start + b.readUInt32LE(headerSize + i * 4);
    if (utf8) {
      p += b[p]! & 0x80 ? 2 : 1; // Length in characters: not needed.
      let bytes = b[p++]!;
      if (bytes & 0x80) bytes = ((bytes & 0x7f) << 8) | b[p++]!;
      return b.toString('utf8', p, p + bytes);
    }
    let chars = b.readUInt16LE(p);
    p += 2;
    if (chars & 0x8000) {
      chars = ((chars & 0x7fff) << 16) | b.readUInt16LE(p);
      p += 2;
    }
    return b.toString('utf16le', p, p + chars * 2);
  });
}

/** The first certificate in the APK Signing Block, which sits right before the ZIP directory. */
async function readCertificate(listStart: number, read: ReadBytes): Promise<string | null> {
  if (listStart < 32) return null;
  const foot = await read(listStart - 24, listStart);
  if (foot.toString('latin1', 8) !== 'APK Sig Block 42') return null;
  const size = Number(foot.readBigUInt64LE(0));
  need(size >= 24 && size <= 16 * 1024 * 1024 && size + 8 <= listStart, 'bad signature');
  const block = await read(listStart - size, listStart - 24);
  const part = (b: Buffer) => b.subarray(4, 4 + b.readUInt32LE(0));
  const after = (b: Buffer) => b.subarray(4 + b.readUInt32LE(0));
  const signers = new Map<number, Buffer>();
  for (let p = 0; p + 12 <= block.length; ) {
    const length = Number(block.readBigUInt64LE(p));
    need(length >= 4 && p + 8 + length <= block.length, 'bad signature');
    signers.set(block.readUInt32LE(p + 8), block.subarray(p + 12, p + 8 + length));
    p += 8 + length;
  }
  const scheme = signers.get(0x7109871a) ?? signers.get(0xf05368c0);
  if (!scheme) return null;
  // signers → first signer → signed data → (digests, certificates) → first certificate.
  const signedData = part(part(part(scheme)));
  const certificate = part(part(after(signedData)));
  return certificate.length ? createHash('sha256').update(certificate).digest('hex') : null;
}
