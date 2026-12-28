import { panic } from "better-result";
import * as v from "valibot";

import { BULK_RECORD_WRITES } from "@/api/handlers/case-law/ingestion/bulk-load/record-writes";
import type { StatedSatellites } from "@/api/handlers/case-law/ingestion/bulk-load/stored-content";
import { BULK_NAME } from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import type { SafeId } from "@/api/lib/branded-types";
import {
  zstdCompressAsync,
  zstdDecompressToStringBounded,
} from "@/api/lib/compression";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";

/**
 * What a replacement wrote over, saved before it writes: one object per
 * chunk, one line per decision. A restore reads nothing else of the run, so
 * the objects of the transform it loaded may expire first.
 *
 * A chunk tried again saves again under its new observation order, so an
 * object is never overwritten. The newest one that names a decision holds
 * what the run replaced: a chunk is compared, saved and committed in one hold
 * of the maintenance lane, so a later try finds what it would save already
 * replaced or still as it was, and a decision that changed after it was read
 * is refused at the gate.
 */

const PRIOR_SAVE_VERSION = 1;

export const PRIOR_SAVE_MIME_TYPE = "application/zstd";

/**
 * How long after its record a save may still be sent, so that an erasure
 * normally finds it within `SAVED_STATE_SETTLE_MS`.
 */
export const PRIOR_SAVE_SEND_WITHIN_MS = 10 * 60 * 1000;

/**
 * The most one save decodes to. Canonical rows hold their documents in object
 * storage, so a chunk's states are a few kilobytes each.
 */
const PRIOR_SAVE_MAX_BYTES = 512 * 1024 * 1024;

const UUID = v.pipe(v.string(), v.uuid());

const PRIOR_SAVE_LINE = v.strictObject({
  version: v.literal(PRIOR_SAVE_VERSION),
  decisionId: v.pipe(UUID, v.transform(brandPersistedCaseLawDecisionId)),
  sourceDocumentId: v.string(),
  /** What the record states beside the row, which its content hash covers. */
  writes: v.looseObject({
    identifierRows: BULK_RECORD_WRITES.entries.identifierRows,
    judges: BULK_RECORD_WRITES.entries.judges,
  }),
  /** The content hash and parser version the replacement left. */
  written: v.strictObject({ hash: v.string(), parserVersion: v.number() }),
  /** The decision's state before, as Postgres printed it. */
  state: v.string(),
});

/**
 * What an erasure leaves in place of a decision's line, so a restore can tell
 * a decision that was erased since from a save that is incomplete.
 */
const ERASED_SAVE_LINE = v.strictObject({
  version: v.literal(PRIOR_SAVE_VERSION),
  decisionId: v.pipe(UUID, v.transform(brandPersistedCaseLawDecisionId)),
  erased: v.literal(true),
});

const SAVE_LINE_OWNER = v.looseObject({
  decisionId: UUID,
  erased: v.optional(v.literal(true)),
});

/** One replaced decision: what it was, and what the replacement made of it. */
export type PriorDecision = {
  decisionId: SafeId<"caseLawDecision">;
  sourceDocumentId: string;
  writes: StatedSatellites;
  written: { hash: string; parserVersion: number };
  state: string;
};

type PriorPart = {
  /** Where saved states are kept, ending in a slash: the deployment's setting. */
  priorRowsPrefix: string;
  runId: string;
  part: string;
};

type PriorChunk = {
  shardId: string;
  fromRecord: number;
  toRecord: number;
  /** The observation order the replacement writes under. */
  order: bigint;
};

/** Apart from the run's shards, which expire by rules of their own. */
export const priorPartPrefix = ({
  priorRowsPrefix,
  runId,
  part,
}: PriorPart): string =>
  `${priorRowsPrefix}${v.parse(BULK_NAME, runId)}/${v.parse(BULK_NAME, part)}/`;

export const priorSaveKey = (
  part: PriorPart,
  { shardId, fromRecord, toRecord, order }: PriorChunk,
): string =>
  `${priorPartPrefix(part)}${v.parse(BULK_NAME, shardId)}/${fromRecord}-${toRecord}-${order}.jsonl.zst`;

const linesOf = async (bytes: Uint8Array): Promise<string[]> =>
  (await zstdDecompressToStringBounded(bytes, PRIOR_SAVE_MAX_BYTES))
    .split("\n")
    .filter((line) => line !== "");

const SAVE_NAME = /^(?<shardId>[^/]+)\/\d+-\d+-(?<order>\d+)\.jsonl\.zst$/u;

/** The shard and observation order a save's key names, or null for another key. */
export const parsePriorSaveKey = (
  prefix: string,
  key: string,
): { key: string; shardId: string; order: bigint } | null => {
  const groups = key.startsWith(prefix)
    ? SAVE_NAME.exec(key.slice(prefix.length))?.groups
    : undefined;
  const shardId = groups?.["shardId"];
  const order = groups?.["order"];
  return shardId === undefined || order === undefined
    ? null
    : { key, shardId, order: BigInt(order) };
};

export const encodePriorSave = async (
  decisions: readonly PriorDecision[],
): Promise<Uint8Array> => {
  const lines = new TextEncoder().encode(
    decisions
      .map(
        ({ decisionId, sourceDocumentId, writes, written, state }) =>
          `${JSON.stringify({
            version: PRIOR_SAVE_VERSION,
            decisionId,
            sourceDocumentId,
            writes: {
              identifierRows: writes.identifierRows,
              ...(writes.judges !== undefined && { judges: writes.judges }),
            },
            written,
            state,
          } satisfies v.InferInput<typeof PRIOR_SAVE_LINE>)}\n`,
      )
      .join(""),
  );
  return lines.byteLength > PRIOR_SAVE_MAX_BYTES
    ? panic(
        `A chunk's prior states take ${lines.byteLength} bytes, over the ${PRIOR_SAVE_MAX_BYTES} a restore reads`,
      )
    : await zstdCompressAsync(lines);
};

/** A save as a restore reads it. */
export type PriorSave = {
  decisions: PriorDecision[];
  /** Decisions whose saved state an erasure removed since. */
  erased: SafeId<"caseLawDecision">[];
};

export const decodePriorSave = async (
  bytes: Uint8Array,
): Promise<PriorSave> => {
  const save: PriorSave = { decisions: [], erased: [] };
  for (const text of await linesOf(bytes)) {
    const line = v.parse(
      v.union([PRIOR_SAVE_LINE, ERASED_SAVE_LINE]),
      JSON.parse(text),
    );
    if ("erased" in line) {
      save.erased.push(line.decisionId);
      continue;
    }
    const { version: _version, writes, ...decision } = line;
    save.decisions.push({
      ...decision,
      writes: {
        identifierRows: writes.identifierRows,
        ...(writes.judges !== undefined && { judges: writes.judges }),
      },
    });
  }
  return save;
};

/**
 * The save without this decision's state, or null when it holds none. Every
 * other line is kept as the load wrote it.
 */
export const eraseFromPriorSave = async (
  bytes: Uint8Array,
  decisionId: SafeId<"caseLawDecision">,
): Promise<Uint8Array | null> => {
  const lines = await linesOf(bytes);
  const holds = (line: string): boolean => {
    const owner = v.parse(SAVE_LINE_OWNER, JSON.parse(line));
    return owner.decisionId === decisionId && owner.erased !== true;
  };
  const erased = JSON.stringify({
    version: PRIOR_SAVE_VERSION,
    decisionId,
    erased: true,
  } satisfies v.InferInput<typeof ERASED_SAVE_LINE>);
  const rewritten = lines.map((line) => (holds(line) ? erased : line));
  return rewritten.every((line, index) => line === lines[index])
    ? null
    : await zstdCompressAsync(
        new TextEncoder().encode(`${rewritten.join("\n")}\n`),
      );
};
