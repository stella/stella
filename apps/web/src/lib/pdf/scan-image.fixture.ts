import { panic } from "better-result";
import { inflateSync } from "node:zlib";

// Inspect the editor's emitted Flate stream directly. Rendering would hide
// extra channels, bit depth and data retained underneath transparent pixels.
export const scanImage = (bytes: Uint8Array) => {
  const data = Buffer.from(bytes).toString("latin1");
  const stream = /<<([^<>]*\/Subtype\s*\/Image[^<>]*)>>\s*stream\r?\n/u.exec(
    data,
  );
  const fields = stream?.[1];
  if (!stream || !fields || !/\/Filter\s*\/FlateDecode/u.test(fields)) {
    return panic("Expected a compressed scan image");
  }
  const start = stream.index + stream[0].length;
  const length = Number(/\/Length\s+(\d+)/u.exec(fields)?.[1]);
  return {
    bitsPerComponent: Number(/\/BitsPerComponent\s+(\d+)/u.exec(fields)?.[1]),
    colorSpace: /\/ColorSpace\s*\/(\w+)/u.exec(fields)?.[1],
    height: Number(/\/Height\s+(\d+)/u.exec(fields)?.[1]),
    width: Number(/\/Width\s+(\d+)/u.exec(fields)?.[1]),
    pixels: inflateSync(bytes.subarray(start, start + length)),
  };
};
