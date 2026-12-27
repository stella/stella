import { Buffer } from "node:buffer";

import { sha256Hex } from "@stll/sha256/bun";

import { caseLawIndexedPassageText } from "@/api/lib/corpus-index/chunking";
import type { CorpusDocumentPayload } from "@/api/lib/corpus-index/core";
import { caseLawIndexText } from "@/api/lib/legal-search/case-law-index-text";

type ServedPassage = {
  chunk_id?: string;
  text: string;
  text_sha256?: string;
};

type TextObservation = {
  documentId: string;
  generation: "case_law_v11" | "case_law_v13";
  payload: CorpusDocumentPayload;
  passages: readonly ServedPassage[];
};

/** Rebuild independently of the applied revision's metadata fingerprint. */
export const compareCaseLawIndexText = ({
  documentId,
  generation,
  payload,
  passages,
}: TextObservation) => {
  const expected = caseLawIndexText(payload).chunks;
  const byId = new Map(passages.map((p) => [p.chunk_id, p]));
  const missingDigest = passages.filter(
    (p) => p.text_sha256 === undefined,
  ).length;
  const duplicate = passages.length - byId.size;
  let missing = 0;
  let changed = 0;
  let wrongDigest = 0;
  for (const chunk of expected) {
    const actual = byId.get(`${documentId}:${chunk.seq}`);
    if (!actual) {
      missing++;
      continue;
    }
    const text = caseLawIndexedPassageText(chunk.text);
    if (text !== actual.text) {
      changed++;
    }
    if (
      (generation === "case_law_v13" || actual.text_sha256 !== undefined) &&
      actual.text_sha256 !== sha256Hex(text)
    ) {
      wrongDigest++;
    }
  }
  const extra = byId.size + missing - expected.length;
  return {
    current: missing + duplicate + extra + changed + wrongDigest === 0,
    missing,
    duplicate,
    extra,
    changed,
    wrongDigest,
    missingDigest,
  };
};

const SAMPLE_LIMITS = {
  copies: 1000,
  passages: 32,
  bytes: 2_000_000,
  milliseconds: 3000,
} as const;

type Sample = Omit<TextObservation, "generation">;
type SampleRead =
  { status: "capped" | "failed" } | { status: "read"; observation: Sample };

type SampleGroup = {
  source: string;
  language: string;
  generation: TextObservation["generation"];
  /** The reader enforces byte and passage limits before materializing a copy. */
  copies: number;
  read: (
    ordinal: number,
    limits: typeof SAMPLE_LIMITS,
    signal: AbortSignal,
  ) => Promise<SampleRead>;
};

/** One group per source, language and generation in stable order. No scheduler. */
export async function* sampleCaseLawIndexText(
  groups: readonly SampleGroup[],
  utcDay: number,
) {
  const count = Math.min(groups.length, SAMPLE_LIMITS.copies);
  for (let i = 0; i < count; i++) {
    const slot = utcDay * count + i;
    const group = groups[slot % groups.length];
    if (!group || !group.copies) {
      continue;
    }
    const { source, language, generation } = group;
    const ordinal = Math.floor(slot / groups.length) % group.copies;
    const key = { source, language, generation, ordinal };
    const signal = AbortSignal.timeout(SAMPLE_LIMITS.milliseconds);
    const result = await group.read(ordinal, SAMPLE_LIMITS, signal);
    if (result.status !== "read") {
      yield { ...key, status: result.status };
      continue;
    }
    const { observation } = result;
    if (
      signal.aborted ||
      observation.passages.length > SAMPLE_LIMITS.passages ||
      Buffer.byteLength(JSON.stringify(observation)) > SAMPLE_LIMITS.bytes
    ) {
      yield { ...key, status: "capped" } as const;
      continue;
    }
    const drift = compareCaseLawIndexText({ ...observation, generation });
    yield { ...key, status: "measured", ...drift } as const;
  }
}
