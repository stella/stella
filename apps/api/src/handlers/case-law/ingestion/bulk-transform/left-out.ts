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
  type BulkShardManifest,
  evidenceRoot,
  matchesBulkClaim,
  sameBulkInput,
} from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import {
  bulkRawMemberFrame,
  type BulkShardFileSource,
  readBulkShard,
} from "@/api/handlers/case-law/ingestion/bulk-transform/shard-reader";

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

type SealPartOptions = {
  claim: BulkPartClaim;
  nonce: string;
  /** IDs streamed from the pinned extract, independently of planner output. */
  extractIds: AsyncIterable<string> | Iterable<string>;
  shards: AsyncIterable<BulkShardFileSource> | Iterable<BulkShardFileSource>;
  /** Persist immutable bytes and return their storage version. */
  store: (key: string, bytes: Uint8Array) => Promise<string>;
  read: (key: string, versionId: string) => Promise<Uint8Array | null>;
  /** The previous done claim or shard manifest when replaying a historical part. */
  replayOf?: Uint8Array;
};

/** Seal one part only after accounting for each publisher ID exactly once.
 * Keep IDs and exception lines in memory, never the full part's packs.
 */
export const sealBulkPart = async ({
  claim,
  nonce,
  extractIds,
  shards,
  store,
  read,
  replayOf,
}: SealPartOptions): Promise<BulkPartClaim> => {
  v.parse(BULK_PART_CLAIM, claim);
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
  if (replayOf) {
    const previous = v.parse(
      BULK_EVIDENCE,
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(replayOf)),
    );
    if (!sameBulkInput(previous.input, input) || previous.runId === runId) {
      return panic("Replay requires the original pinned input and a new run");
    }
  }
  const remaining = new Set<string>();
  for await (const id of extractIds) {
    v.parse(BULK_CLUSTER_ID, id);
    if (remaining.has(id)) {
      return panic(`Duplicate extract ID ${id}`);
    }
    remaining.add(id);
  }
  const extractCount = remaining.size;
  const rows: LeftOut[] = [];
  const manifests: BulkShardManifest[] = [];
  for await (const source of shards) {
    const { manifest, decisions, quarantined, members } =
      await readBulkShard(source);
    if (
      !matchesBulkClaim(manifest, claim) ||
      (manifests.length > 0 &&
        manifests.at(0)?.sourceKey !== manifest.sourceKey) ||
      manifest.shardId !==
        `${input.part}-${String(manifests.length).padStart(5, "0")}`
    ) {
      return panic("Expected consecutive shards for the pinned part");
    }
    manifests.push(manifest);
    for (const record of [...decisions, ...quarantined]) {
      if (record.sourceKey !== manifest.sourceKey) {
        return panic("Unexpected source in shard");
      }
      if (!remaining.delete(record.sourceDocumentId)) {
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
        `${root}raw/${record.sourceDocumentId}/${raw.member.sha256}.zst`,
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
  const shardsSha256 = bulkShardDigest(manifests);
  const ledger = {
    sourceKey: manifests.at(0)?.sourceKey ?? panic("Missing shard source"),
    contractVersion: BULK_TRANSFORM_CONTRACT_VERSION,
    input,
    runId,
    shardsSha256,
    replayOf: replayOf ? await persist(`${root}parent.json`, replayOf) : null,
    extractCount,
    accepted: extractCount - rows.length,
    leftOut: rows.length,
    histogram: histogram(rows),
    rows,
  } satisfies v.InferOutput<typeof BULK_LEFT_OUT_LEDGER>;
  const pin = await persist(
    `${root}ledger.json`,
    new TextEncoder().encode(JSON.stringify(ledger)),
  );
  return v.parse(BULK_PART_CLAIM, {
    ...claim,
    seq: claim.seq + 1,
    nonce,
    state: "done",
    ledger: { ...pin, shardsSha256 },
  });
};

/** Check persisted evidence without reading any expiring transform file. */
export const readBulkLedger = (claim: BulkPartClaim, bytes: Uint8Array) => {
  const pin = v.parse(BULK_PART_CLAIM, claim).ledger;
  if (!pin || sha256Hex(bytes) !== pin.sha256) {
    return panic("Ledger bytes differ from the completed claim");
  }
  const ledger = v.parse(
    BULK_LEFT_OUT_LEDGER,
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
  );
  const root = evidenceRoot(claim);
  if (
    !sameBulkInput(ledger.input, claim.input) ||
    ledger.runId !== claim.runId ||
    ledger.shardsSha256 !== pin.shardsSha256 ||
    (ledger.replayOf && ledger.replayOf.key !== `${root}parent.json`) ||
    ledger.leftOut !== ledger.rows.length ||
    ledger.accepted + ledger.leftOut !== ledger.extractCount ||
    new Set(ledger.rows.map((row) => row.sourceDocumentId)).size !==
      ledger.leftOut ||
    !isDeepStrictEqual(ledger.histogram, histogram(ledger.rows))
  ) {
    return panic("Ledger does not reconcile with the part");
  }
  for (const { raw, sourceDocumentId, sourceKey } of ledger.rows) {
    if (
      sourceKey !== ledger.sourceKey ||
      raw.key !== `${root}raw/${sourceDocumentId}/${raw.sha256}.zst`
    ) {
      return panic("Unexpected source or raw address in ledger");
    }
  }
  return ledger;
};
