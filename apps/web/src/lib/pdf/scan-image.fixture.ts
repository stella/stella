import { panic } from "better-result";
import { inflateSync } from "node:zlib";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";

const imageInteger = (token: string | undefined) =>
  parseIntegerToken(token, { sign: "unsigned" }).unwrap(
    "The editor must emit unsigned integers for scan image dimensions, bit depth and length",
  );

// Inspect the editor's emitted Flate stream directly. Rendering would hide
// extra channels, bit depth and data retained underneath transparent pixels.
export const scanImage = (bytes: Uint8Array) => {
  const data = new TextDecoder("latin1", { fatal: true }).decode(bytes);
  const stream = /<<([^<>]*\/Subtype\s*\/Image[^<>]*)>>\s*stream\r?\n/u.exec(
    data,
  );
  const fields = stream?.[1];
  if (!stream || !fields || !/\/Filter\s*\/FlateDecode/u.test(fields)) {
    return panic("Expected a compressed scan image");
  }
  const start = stream.index + stream[0].length;
  const length = imageInteger(/\/Length\s+(\d+)/u.exec(fields)?.[1]);
  return {
    bitsPerComponent: imageInteger(
      /\/BitsPerComponent\s+(\d+)/u.exec(fields)?.[1],
    ),
    colorSpace: /\/ColorSpace\s*\/(\w+)/u.exec(fields)?.[1],
    height: imageInteger(/\/Height\s+(\d+)/u.exec(fields)?.[1]),
    width: imageInteger(/\/Width\s+(\d+)/u.exec(fields)?.[1]),
    pixels: inflateSync(bytes.subarray(start, start + length)),
  };
};
