import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

// Fixed DOS timestamp: 1980-01-01 00:00:00 UTC for byte-reproducible ZIPs.
const FIXED_DOS_TIME = 0x00_00;
const FIXED_DOS_DATE = 0x00_21;
// UTF-8 filename flag (bit 11).
const UTF8_FLAG = 0x08_00;
// UNIX version made by (3 << 8) | 20 (PKZIP 2.0).
const VERSION_MADE_BY = 0x03_14;
const VERSION_NEEDED = 20;
// Regular file (S_IFREG | 0644 = 0x81a4) in upper 16 bits of external attributes.
const EXTERNAL_FILE_ATTRS = 0x81_a4 * 65_536;

const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;

const EXCLUDED_EXTENSIONS = new Set([".map", ".ts", ".tsx"]);

const isExcludedPath = (relativePosixPath: string): boolean => {
  const segments = relativePosixPath.split("/");
  if (segments.some((segment) => segment.startsWith("."))) {
    return true;
  }
  const ext = path.extname(relativePosixPath).toLowerCase();
  return EXCLUDED_EXTENSIONS.has(ext);
};

const collectFiles = async (
  currentDir: string,
  prefix = "",
): Promise<string[]> => {
  const entries = await readdir(currentDir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) {
      continue;
    }
    const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      for (const child of await collectFiles(fullPath, relative)) {
        files.push(child);
      }
    } else if (entry.isFile() && !isExcludedPath(relative)) {
      files.push(relative);
    }
  }
  return files;
};

const compareByteOrder = (left: string, right: string): number => {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
};

type ZipRecord = {
  readonly nameBytes: Uint8Array;
  readonly method: number;
  readonly crc: number;
  readonly compressed: Uint8Array;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
};

/**
 * Builds a deterministic ZIP archive from `sourceDir`.
 *
 * Entries are sorted in byte order and stamped with a fixed DOS timestamp so
 * two builds of identical inputs produce identical bytes. Dotfiles, source
 * maps, and TypeScript sources are excluded.
 */
export const createDeterministicZip = async (
  sourceDir: string,
): Promise<Uint8Array> => {
  const encoder = new TextEncoder();
  const relativePaths = (await collectFiles(sourceDir)).toSorted(
    compareByteOrder,
  );

  const localParts: Uint8Array[] = [];
  const records: ZipRecord[] = [];
  let offset = 0;

  for (const relativePath of relativePaths) {
    const raw = new Uint8Array(
      await readFile(path.join(sourceDir, relativePath)),
    );
    const nameBytes = encoder.encode(relativePath);
    const crc = Bun.hash.crc32(raw);
    const deflated = Bun.deflateSync(raw, { level: 9 });
    const useDeflate = deflated.byteLength < raw.byteLength;
    const method = useDeflate ? METHOD_DEFLATE : METHOD_STORE;
    const compressed = useDeflate ? deflated : raw;

    const localHeader = new Uint8Array(30 + nameBytes.byteLength);
    const view = new DataView(localHeader.buffer);
    view.setUint32(0, 0x04_03_4b_50, true);
    view.setUint16(4, VERSION_NEEDED, true);
    view.setUint16(6, UTF8_FLAG, true);
    view.setUint16(8, method, true);
    view.setUint16(10, FIXED_DOS_TIME, true);
    view.setUint16(12, FIXED_DOS_DATE, true);
    view.setUint32(14, crc, true);
    view.setUint32(18, compressed.byteLength, true);
    view.setUint32(22, raw.byteLength, true);
    view.setUint16(26, nameBytes.byteLength, true);
    view.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    records.push({
      compressed,
      crc,
      localHeaderOffset: offset,
      method,
      nameBytes,
      uncompressedSize: raw.byteLength,
    });

    localParts.push(localHeader, compressed);
    offset += localHeader.byteLength + compressed.byteLength;
  }

  const centralParts: Uint8Array[] = [];
  let centralSize = 0;

  for (const record of records) {
    const header = new Uint8Array(46 + record.nameBytes.byteLength);
    const view = new DataView(header.buffer);
    view.setUint32(0, 0x02_01_4b_50, true);
    view.setUint16(4, VERSION_MADE_BY, true);
    view.setUint16(6, VERSION_NEEDED, true);
    view.setUint16(8, UTF8_FLAG, true);
    view.setUint16(10, record.method, true);
    view.setUint16(12, FIXED_DOS_TIME, true);
    view.setUint16(14, FIXED_DOS_DATE, true);
    view.setUint32(16, record.crc, true);
    view.setUint32(20, record.compressed.byteLength, true);
    view.setUint32(24, record.uncompressedSize, true);
    view.setUint16(28, record.nameBytes.byteLength, true);
    view.setUint16(30, 0, true);
    view.setUint16(32, 0, true);
    view.setUint16(34, 0, true);
    view.setUint16(36, 0, true);
    view.setUint32(38, EXTERNAL_FILE_ATTRS, true);
    view.setUint32(42, record.localHeaderOffset, true);
    header.set(record.nameBytes, 46);

    centralParts.push(header);
    centralSize += header.byteLength;
  }

  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06_05_4b_50, true);
  eocdView.setUint16(4, 0, true);
  eocdView.setUint16(6, 0, true);
  eocdView.setUint16(8, records.length, true);
  eocdView.setUint16(10, records.length, true);
  eocdView.setUint32(12, centralSize, true);
  eocdView.setUint32(16, offset, true);
  eocdView.setUint16(20, 0, true);

  const totalLength = offset + centralSize + eocd.byteLength;
  const archive = new Uint8Array(totalLength);
  let cursor = 0;
  for (const part of [...localParts, ...centralParts, eocd]) {
    archive.set(part, cursor);
    cursor += part.byteLength;
  }
  return archive;
};
