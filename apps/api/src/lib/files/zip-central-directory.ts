/**
 * The entries a ZIP archive's central directory lists, read from the end
 * record back: the one place the repository walks that directory itself.
 * Names stay bytes, so a caller compares them as the archive stores them.
 */

const EOCD_SIGNATURE = 0x06_05_4b_50;
const CENTRAL_SIGNATURE = 0x02_01_4b_50;
const EOCD_BYTES = 22;
const CENTRAL_HEADER_BYTES = 46;
/** The end record is 22 bytes plus a comment of at most 64 KiB. */
const EOCD_MAX_DISTANCE = EOCD_BYTES + 0xff_ff;

export type ZipCentralEntry = {
  readonly name: Uint8Array;
  /** 0 stored, 8 deflated; anything else is a method the caller refuses. */
  readonly method: number;
  readonly compressedSize: number;
  readonly localOffset: number;
};

/** Every listed entry in order, or `null` for bytes that are no archive. */
export const readZipCentralDirectory = (
  bytes: Uint8Array,
): ZipCentralEntry[] | null => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const lowest = Math.max(0, bytes.length - EOCD_MAX_DISTANCE);
  let eocd = -1;
  for (let at = bytes.length - EOCD_BYTES; at >= lowest; at -= 1) {
    // The signature can also sit inside the archive comment. The end record
    // is the one whose own comment reaches exactly to the last byte.
    if (
      view.getUint32(at, true) === EOCD_SIGNATURE &&
      at + EOCD_BYTES + view.getUint16(at + 20, true) === bytes.length
    ) {
      eocd = at;
      break;
    }
  }
  if (eocd === -1) {
    return null;
  }
  const entryCount = view.getUint16(eocd + 10, true);
  const directoryStart = view.getUint32(eocd + 16, true);
  // Every entry lies inside the directory the end record declares, which
  // itself ends before that record.
  const directoryEnd = directoryStart + view.getUint32(eocd + 12, true);
  if (directoryEnd > eocd) {
    return null;
  }
  let cursor = directoryStart;
  const entries: ZipCentralEntry[] = [];
  for (let index = 0; index < entryCount; index += 1) {
    if (
      cursor + CENTRAL_HEADER_BYTES > directoryEnd ||
      view.getUint32(cursor, true) !== CENTRAL_SIGNATURE
    ) {
      return null;
    }
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    if (
      cursor + CENTRAL_HEADER_BYTES + nameLength + extraLength + commentLength >
      directoryEnd
    ) {
      return null;
    }
    entries.push({
      name: bytes.subarray(
        cursor + CENTRAL_HEADER_BYTES,
        cursor + CENTRAL_HEADER_BYTES + nameLength,
      ),
      method: view.getUint16(cursor + 10, true),
      compressedSize: view.getUint32(cursor + 20, true),
      localOffset: view.getUint32(cursor + 42, true),
    });
    cursor += CENTRAL_HEADER_BYTES + nameLength + extraLength + commentLength;
  }
  return entries;
};

const sameBytes = (left: Uint8Array, right: Uint8Array) =>
  left.length === right.length &&
  left.every((byte, index) => byte === right[index]);

/** Whether the archive's directory lists an entry stored under `name`. */
export const zipListsEntry = (bytes: Uint8Array, name: string): boolean => {
  const wanted = new TextEncoder().encode(name);
  return (
    readZipCentralDirectory(bytes)?.some((entry) =>
      sameBytes(entry.name, wanted),
    ) ?? false
  );
};
