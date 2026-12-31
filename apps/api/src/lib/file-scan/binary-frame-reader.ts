/**
 * Linear-time reader for 4-byte big-endian uint32 length-prefixed binary
 * frames. Collects incoming chunks in a queue and copies each frame ONCE when
 * all its bytes have arrived, avoiding quadratic concatenation on large frames.
 *
 * Shared by both the host (`openBinaryMessageWorker`) and worker processes.
 */

export type BinaryFrameReaderOptions = {
  readonly maxFrameBytes: number;
  readonly onFrame: (frame: Uint8Array) => void;
};

export type BinaryFrameReader = {
  /**
   * Appends a chunk and emits any complete frames synchronously.
   * Returns `"overflow"` if a frame header exceeds `maxFrameBytes`, otherwise
   * `"ok"`.
   */
  readonly push: (chunk: Uint8Array) => "ok" | "overflow";
};

const readHeaderUint32BE = (
  chunks: readonly Uint8Array[],
  headIndex: number,
  headOffset: number,
): number => {
  const first = chunks[headIndex];
  if (first !== undefined && first.byteLength - headOffset >= 4) {
    return new DataView(
      first.buffer,
      first.byteOffset + headOffset,
      4,
    ).getUint32(0, false);
  }
  const header = new Uint8Array(4);
  let copied = 0;
  let idx = headIndex;
  let offset = headOffset;
  while (copied < 4) {
    const chunk = chunks[idx];
    if (chunk === undefined) {
      break;
    }
    const take = Math.min(4 - copied, chunk.byteLength - offset);
    header.set(chunk.subarray(offset, offset + take), copied);
    copied += take;
    offset += take;
    if (offset >= chunk.byteLength) {
      idx += 1;
      offset = 0;
    }
  }
  return new DataView(header.buffer).getUint32(0, false);
};

export const createBinaryFrameReader = ({
  maxFrameBytes,
  onFrame,
}: BinaryFrameReaderOptions): BinaryFrameReader => {
  const chunks: Uint8Array[] = [];
  let headIndex = 0;
  let headOffset = 0;
  let bufferedBytes = 0;

  const consumeBytes = (count: number, target: Uint8Array | null): number => {
    let remaining = count;
    let writeOffset = 0;
    let consumed = 0;
    while (remaining > 0) {
      const chunk = chunks[headIndex];
      if (chunk === undefined) {
        break;
      }
      const available = chunk.byteLength - headOffset;
      const take = Math.min(remaining, available);
      if (target !== null) {
        target.set(chunk.subarray(headOffset, headOffset + take), writeOffset);
        writeOffset += take;
      }
      headOffset += take;
      consumed += take;
      remaining -= take;
      if (headOffset >= chunk.byteLength) {
        headIndex += 1;
        headOffset = 0;
      }
    }
    if (headIndex > 0 && (headIndex >= chunks.length || headIndex >= 32)) {
      chunks.splice(0, headIndex);
      headIndex = 0;
    }
    return consumed;
  };

  return {
    push: (chunk: Uint8Array): "ok" | "overflow" => {
      if (chunk.byteLength === 0) {
        return "ok";
      }
      chunks.push(chunk);
      bufferedBytes += chunk.byteLength;

      while (bufferedBytes >= 4) {
        const frameLen = readHeaderUint32BE(chunks, headIndex, headOffset);
        if (frameLen > maxFrameBytes) {
          return "overflow";
        }
        if (bufferedBytes < 4 + frameLen) {
          break;
        }
        bufferedBytes -= consumeBytes(4, null);
        const frame = new Uint8Array(frameLen);
        bufferedBytes -= consumeBytes(frameLen, frame);
        onFrame(frame);
      }
      return "ok";
    },
  };
};
