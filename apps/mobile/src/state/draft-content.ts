import * as v from "valibot";

// Existing single-message files hold exact UTF-8. A leading 0xff is not a
// UTF-8 byte, even when the previous message itself looks like JSON.
const MULTIPLE_DRAFTS = 0xff;
const stored = v.pipe(
  v.string(),
  v.parseJson(),
  v.object({
    text: v.string(),
    pending: v.array(v.string()),
  }),
);
export type DraftContent = string | v.InferOutput<typeof stored>;

export const encodeDraftContent = (content: DraftContent) => {
  const encoder = new TextEncoder();
  if (typeof content === "string") {
    return encoder.encode(content);
  }
  const bytes = encoder.encode(JSON.stringify(content));
  const result = new Uint8Array(bytes.length + 1);
  result[0] = MULTIPLE_DRAFTS;
  result.set(bytes, 1);
  return result;
};

export const decodeDraftContent = (bytes: Uint8Array): DraftContent => {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  if (bytes.at(0) !== MULTIPLE_DRAFTS) {
    return decoder.decode(bytes);
  }
  return v.parse(stored, decoder.decode(bytes.subarray(1)));
};
