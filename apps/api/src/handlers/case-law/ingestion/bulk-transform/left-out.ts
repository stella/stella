import { panic } from "better-result";
import { isDeepStrictEqual } from "node:util";
import * as v from "valibot";

import { sha256Hex } from "@stll/sha256/bun";

import {
  BULK_CLUSTER_ID,
  BULK_EVIDENCE,
  BULK_EVIDENCE_VERSION,
  BULK_LEFT_OUT_LEDGER,
  type BULK_LEFT_OUT_ROW,
  BULK_PART_CLAIM,
  BULK_REASONS,
  BULK_TRANSFORM_CONTRACT_VERSION,
  type BulkPartClaim,
  bulkShardDigest,
  bulkShardId,
  type BulkShardManifest,
  evidenceRoot,
  matchesBulkClaim,
  sameBulkInput,
} from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import {
  bulkRawMemberFrame,
  type BulkShardFileSource,
  readBulkPartClaim,
  readBulkShard,
} from "@/api/handlers/case-law/ingestion/bulk-transform/shard-reader";
import { encodeBulkPartClaim } from "@/api/handlers/case-law/ingestion/bulk-transform/shard-writer";

type LeftOut = v.InferOutput<typeof BULK_LEFT_OUT_ROW>;

const histogram = (rows: readonly LeftOut[]) => {
  const reasons = [...new Set(Object.values(BULK_REASONS).flat())].toSorted();
  const courts = new Map<string, Map<string, number>>();
  for (const { court, reason } of rows) {
    const key = court.type === "known" ? court.id : `unknown:${court.cause}`;
    const counts = courts.get(key) ?? new Map<string, number>();
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
    courts.set(key, counts);
  }
  return [...courts.keys()].toSorted().map((court) => ({
    court,
    counts: Object.fromEntries(
      reasons.map((reason) => [reason, courts.get(court)?.get(reason) ?? 0]),
    ),
  }));
};

/** Where a left-out record's raw is kept: an unnamed one by its bytes alone. */
const rawKey = (
  root: string,
  sourceDocumentId: string | null,
  sha256: string,
): string => `${root}raw/${sourceDocumentId ?? "unnamed"}/${sha256}.zst`;

type SealPartOptions = {
  claim: BulkPartClaim;
  nonce: string;
  /**
   * The ID each cluster row of the pinned extract states, streamed
   * independently of planner output: null where a row states none.
   */
  extractIds: AsyncIterable<string | null> | Iterable<string | null>;
  shards: AsyncIterable<BulkShardFileSource> | Iterable<BulkShardFileSource>;
  /** Persist immutable bytes and return their storage version. */
  store: (key: string, bytes: Uint8Array) => Promise<string>;
  read: (key: string, versionId: string) => Promise<Uint8Array | null>;
  /** The previous done claim or shard manifest when replaying a historical part. */
  replayOf?: Uint8Array;
};

/**
 * Seal one part only after accounting for each publisher ID exactly once, and
 * for the records no canonical ID names by their number: equal bytes may
 * occur twice. What is returned as done has passed the loader's own readers.
 * Keep IDs and exception lines in memory, never the full part's packs.
 */
export const sealBulkPart = async ({
  claim: given,
  nonce,
  extractIds,
  shards,
  store,
  read,
  replayOf,
}: SealPartOptions): Promise<BulkPartClaim> => {
  // Copied before the first wait: what is checked here is what is stored.
  const claim = v.parse(BULK_PART_CLAIM, given);
  const parent = replayOf && new Uint8Array(replayOf);
  if (claim.state !== "running" || nonce === claim.nonce) {
    return panic("Only a running transform can seal a part");
  }
  const { input, runId } = claim;
  const root = evidenceRoot(claim);
  const persist = async (key: string, bytes: Uint8Array) => {
    const sha256 = sha256Hex(bytes);
    const versionId = v.parse(BULK_EVIDENCE_VERSION, await store(key, bytes));
    const stored = await read(key, versionId);
    if (!stored || sha256Hex(stored) !== sha256) {
      return panic(`Evidence read-back failed for ${key}`);
    }
    return { key, versionId, sha256 };
  };
  if (parent) {
    const previous = v.parse(
      BULK_EVIDENCE,
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(parent)),
    );
    if (!sameBulkInput(previous.input, input) || previous.runId === runId) {
      return panic("Replay requires the original pinned input and a new run");
    }
  }
  const remaining = new Set<string>();
  let unnamed = 0;
  for await (const id of extractIds) {
    if (!v.is(BULK_CLUSTER_ID, id)) {
      unnamed += 1;
      continue;
    }
    if (remaining.has(id)) {
      return panic(`Duplicate extract ID ${id}`);
    }
    remaining.add(id);
  }
  const extractCount = remaining.size + unnamed;
  const rows: LeftOut[] = [];
  const manifests: BulkShardManifest[] = [];
  for await (const source of shards) {
    const { manifest, decisions, quarantined, members } =
      await readBulkShard(source);
    if (
      !matchesBulkClaim(manifest, claim) ||
      (manifests.length > 0 &&
        manifests.at(0)?.sourceKey !== manifest.sourceKey) ||
      manifest.shardId !== bulkShardId(input.part, manifests.length)
    ) {
      return panic("Expected consecutive shards for the pinned part");
    }
    manifests.push(manifest);
    for (const record of [...decisions, ...quarantined]) {
      if (record.sourceKey !== manifest.sourceKey) {
        return panic("Unexpected source in shard");
      }
      if (record.sourceDocumentId === null) {
        unnamed -= 1;
      } else if (!remaining.delete(record.sourceDocumentId)) {
        return panic(`Duplicate or extra output ID ${record.sourceDocumentId}`);
      }
    }
    for (const { raw, ...record } of quarantined) {
      const base = { ...record, shardId: manifest.shardId };
      const { frame, contentHash } = await bulkRawMemberFrame(
        members,
        raw.member,
      );
      const pin = await persist(
        rawKey(root, record.sourceDocumentId, raw.member.sha256),
        frame,
      );
      rows.push({
        ...base,
        raw: {
          ...pin,
          contentHash,
          decodedBytes: raw.member.decodedBytes,
          contentType: raw.contentType,
        },
      });
    }
  }
  if (remaining.size) {
    return panic(`Missing ${remaining.size} extract IDs`);
  }
  if (unnamed !== 0) {
    return panic(`Extract and output differ by ${unnamed} unnamed records`);
  }
  const shardsSha256 = bulkShardDigest(manifests);
  const ledger = {
    sourceKey: manifests.at(0)?.sourceKey ?? panic("Missing shard source"),
    contractVersion: BULK_TRANSFORM_CONTRACT_VERSION,
    input,
    runId,
    shardsSha256,
    replayOf: parent ? await persist(`${root}parent.json`, parent) : null,
    extractCount,
    accepted: extractCount - rows.length,
    leftOut: rows.length,
    histogram: histogram(rows),
    rows,
  } satisfies v.InferOutput<typeof BULK_LEFT_OUT_LEDGER>;
  const bytes = new TextEncoder().encode(JSON.stringify(ledger));
  parseLedger({ claim, shardsSha256, bytes });
  const pin = await persist(`${root}ledger.json`, bytes);
  return readBulkPartClaim(
    encodeBulkPartClaim({
      ...claim,
      seq: claim.seq + 1,
      nonce,
      state: "done",
      ledger: { ...pin, shardsSha256 },
    }),
  );
};

/** The ledger these bytes hold, reconciled with the part they name. */
const parseLedger = ({
  claim,
  shardsSha256,
  bytes,
}: {
  claim: BulkPartClaim;
  shardsSha256: string;
  bytes: Uint8Array;
}) => {
  const ledger = v.parse(
    BULK_LEFT_OUT_LEDGER,
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
  );
  const root = evidenceRoot(claim);
  const named = ledger.rows.flatMap(({ sourceDocumentId }) =>
    sourceDocumentId === null ? [] : [sourceDocumentId],
  );
  if (
    !sameBulkInput(ledger.input, claim.input) ||
    ledger.runId !== claim.runId ||
    ledger.shardsSha256 !== shardsSha256 ||
    (ledger.replayOf && ledger.replayOf.key !== `${root}parent.json`) ||
    ledger.leftOut !== ledger.rows.length ||
    ledger.accepted + ledger.leftOut !== ledger.extractCount ||
    new Set(named).size !== named.length ||
    !isDeepStrictEqual(ledger.histogram, histogram(ledger.rows))
  ) {
    return panic("Ledger does not reconcile with the part");
  }
  for (const { raw, sourceDocumentId, sourceKey } of ledger.rows) {
    if (
      sourceKey !== ledger.sourceKey ||
      raw.key !== rawKey(root, sourceDocumentId, raw.sha256)
    ) {
      return panic("Unexpected source or raw address in ledger");
    }
  }
  return ledger;
};

/** Check persisted evidence without reading any expiring transform file. */
export const readBulkLedger = (claim: BulkPartClaim, bytes: Uint8Array) => {
  const pin = v.parse(BULK_PART_CLAIM, claim).ledger;
  if (!pin || sha256Hex(bytes) !== pin.sha256) {
    return panic("Ledger bytes differ from the completed claim");
  }
  return parseLedger({ claim, shardsSha256: pin.shardsSha256, bytes });
};

/**
 * The decisions a part does not store because their payload could not be
 * proven, by the planner or by a later read-back, for a person to read before
 * the part loads. One line each, in the ledger's order: `[id, message,
 * SHA-256 of the raw]` as JSON. A record refused at any other stage is not
 * among them.
 */
export const bulkLeftOutDecisions = ({
  rows,
}: Pick<v.InferOutput<typeof BULK_LEFT_OUT_LEDGER>, "rows">): string[] =>
  rows.flatMap(({ stage, sourceDocumentId, message, raw }) =>
    stage === "payload"
      ? [`${JSON.stringify([sourceDocumentId, message, raw.sha256])}\n`]
      : [],
  );
