/**
 * Hermes, the app's JavaScript engine, has no `CompressionStream`, and a Word
 * file is a zip archive written through one. This adds it where the engine
 * has none. It writes valid DEFLATE that stores the bytes as they are: a
 * dictated note is small, so its size is not worth a compression library.
 */
import { panic } from "better-result";

/** The most one stored block holds: its length has two bytes. */
const BLOCK_SIZE = 65_535;
/** An empty stored block marked as the last one. */
const LAST_BLOCK = new Uint8Array([1, 0, 0, 0xff, 0xff]);
/** No name, no time, an unknown system. */
const GZIP_HEADER = new Uint8Array([31, 139, 8, 0, 0, 0, 0, 0, 0, 255]);

/** The CRC-32 of `bytes`, continuing from `previous`. */
// oxlint-disable no-bitwise -- a cyclic redundancy check is defined over bits
const crc32 = (bytes: Uint8Array, previous: number): number => {
  let crc = ~previous;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xed_b8_83_20 & -(crc & 1));
    }
  }
  return ~crc >>> 0;
};
// oxlint-enable no-bitwise

const storedBlock = (content: Uint8Array): Uint8Array<ArrayBuffer> => {
  const block = new Uint8Array(5 + content.byteLength);
  const lengths = new DataView(block.buffer);
  lengths.setUint16(1, content.byteLength, true);
  lengths.setUint16(3, BLOCK_SIZE - content.byteLength, true);
  block.set(content, 5);
  return block;
};

const bytesOf = (source: BufferSource): Uint8Array =>
  ArrayBuffer.isView(source)
    ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
    : new Uint8Array(source);

export class StoredCompressionStream implements CompressionStream {
  readonly readable: ReadableStream<Uint8Array<ArrayBuffer>>;
  readonly writable: WritableStream<BufferSource>;

  constructor(format: CompressionFormat) {
    if (format !== "gzip" && format !== "deflate-raw") {
      panic(`Unsupported compression format: ${format}`);
    }
    const isGzip = format === "gzip";
    let crc = 0;
    let size = 0;
    const { readable, writable } = new TransformStream<
      BufferSource,
      Uint8Array<ArrayBuffer>
    >({
      start: (controller) => {
        if (isGzip) {
          controller.enqueue(GZIP_HEADER.slice());
        }
      },
      transform: (chunk, controller) => {
        const bytes = bytesOf(chunk);
        for (let at = 0; at < bytes.byteLength; at += BLOCK_SIZE) {
          controller.enqueue(storedBlock(bytes.subarray(at, at + BLOCK_SIZE)));
        }
        if (isGzip) {
          crc = crc32(bytes, crc);
          size += bytes.byteLength;
        }
      },
      flush: (controller) => {
        controller.enqueue(LAST_BLOCK.slice());
        if (isGzip) {
          const trailer = new Uint8Array(8);
          const view = new DataView(trailer.buffer);
          view.setUint32(0, crc, true);
          view.setUint32(4, size, true);
          controller.enqueue(trailer);
        }
      },
    });
    this.readable = readable;
    this.writable = writable;
  }
}

if (!("CompressionStream" in globalThis)) {
  Object.defineProperty(globalThis, "CompressionStream", {
    configurable: true,
    value: StoredCompressionStream,
    writable: true,
  });
}
