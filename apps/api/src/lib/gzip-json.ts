const utf8Decoder = new TextDecoder();

/** Serialize JSON as deterministic, maximum-compression gzip bytes. */
export const encodeGzipJson = (value: unknown): Uint8Array<ArrayBuffer> =>
  Bun.gzipSync(Buffer.from(`${JSON.stringify(value, null, 2)}\n`), {
    level: 9,
  });

/**
 * Serialize JSON without whitespace as gzip bytes at the default level: for
 * values written often, where the encoding time counts as well as the size.
 */
export const encodeCompactGzipJson = (
  value: unknown,
): Uint8Array<ArrayBuffer> => Bun.gzipSync(Buffer.from(JSON.stringify(value)));

/**
 * The same bytes over a plain `ArrayBuffer`, which gunzip takes: a view when
 * they already are (a driver's `Buffer` usually is), a copy otherwise.
 */
const overArrayBuffer = (bytes: Uint8Array): Uint8Array<ArrayBuffer> =>
  bytes.buffer instanceof ArrayBuffer
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes);

/** Parse gzip-compressed JSON bytes. */
export const decodeGzipJson = (compressed: Uint8Array): unknown =>
  JSON.parse(utf8Decoder.decode(Bun.gunzipSync(overArrayBuffer(compressed))));

/** Read and parse a gzip-compressed JSON file. */
export const readGzipJson = async (file: string | URL): Promise<unknown> =>
  decodeGzipJson(await Bun.file(file).bytes());
