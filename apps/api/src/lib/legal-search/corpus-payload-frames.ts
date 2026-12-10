import { zstdCompressAsync } from "@/api/lib/compression";
import type { CorpusPayload } from "@/api/lib/legal-search/corpus-content-hash";

/**
 * What a corpus payload is stored as, decided from the payload alone. Kept
 * apart from the storage clients so an offline planner derives the exact
 * stored bytes without loading any of them.
 */

/** The three payload kinds a corpus write stores, as stored bytes. */
export type CorpusPayloadFrames = {
  text: Uint8Array;
  sections: Uint8Array;
  ast: Uint8Array;
};

/**
 * The exact bytes of a document's three payloads.
 *
 * One definition for both writers: the standalone objects and the members of
 * a pack must be byte-identical, or a document read through one path would
 * not decode through the other — and the member digests recorded in a pack
 * would describe bytes no object ever held.
 */
export const corpusPayloadFrames = async ({
  text,
  sections,
  ast,
}: CorpusPayload): Promise<CorpusPayloadFrames> => ({
  text: await zstdCompressAsync(text ?? ""),
  sections: await zstdCompressAsync(JSON.stringify(sections ?? null)),
  ast: await zstdCompressAsync(JSON.stringify(ast ?? null)),
});

/**
 * The UTF-8 size a settling writer declares for the full text it stored, as
 * Postgres's `octet_length` measures the same text in the column.
 */
export const fulltextBytesOf = (text: string | null): number | null =>
  text === null ? null : Buffer.byteLength(text, "utf-8");
