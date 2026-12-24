import { panic, Result } from "better-result";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { sha256Hex } from "@stll/sha256/bun";

import { recordedClusters } from "@/api/handlers/case-law/ingestion/adapters/courtlistener/test-records";
import type { BulkPartObjects } from "@/api/handlers/case-law/ingestion/bulk-load/part";
import {
  bulkPartClaimKey,
  bulkShardFileKey,
} from "@/api/handlers/case-law/ingestion/bulk-load/part";
import {
  BULK_TRANSFORM_CONTRACT_VERSION,
  type BulkPartClaim,
  bulkShardId,
  evidenceRoot,
} from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import { planCourtListenerBulkDecision } from "@/api/handlers/case-law/ingestion/bulk-transform/courtlistener";
import {
  bulkLeftOutDecisions,
  readBulkLedger,
  sealBulkPart,
} from "@/api/handlers/case-law/ingestion/bulk-transform/left-out";
import type { PlannedBulkDecision } from "@/api/handlers/case-law/ingestion/bulk-transform/plan-bulk-decision";
import { readBulkPartClaim } from "@/api/handlers/case-law/ingestion/bulk-transform/shard-reader";
import {
  encodeBulkPartClaim,
  openBulkShard,
} from "@/api/handlers/case-law/ingestion/bulk-transform/shard-writer";
import type { SafeId } from "@/api/lib/branded-types";

/** Where test output lives, as the transform's `--output-prefix` names it. */
export const TEST_OUTPUT_PREFIX = "operator-output/us-case-law/transform/";
export const TEST_EXTRACT = "us-courtlistener-2026-06-30";
export const TEST_PART = "federal-1";
export const TEST_RUN = "run-federal-1";

export const TEST_PART_INPUT = {
  kind: "scope-extract-part",
  extract: TEST_EXTRACT,
  part: TEST_PART,
  manifestVersionId: "manifest-version-7",
  manifestSha256: "c".repeat(64),
  receiptSha256: "d".repeat(64),
  edition: "edition-2026-06-30",
} as const;

const testClaim = (overrides: Partial<BulkPartClaim> = {}): BulkPartClaim => ({
  contractVersion: BULK_TRANSFORM_CONTRACT_VERSION,
  runId: TEST_RUN,
  input: TEST_PART_INPUT,
  holder: "transform-task-3",
  state: "done",
  leaseMs: 1_200_000,
  seq: 41,
  nonce: "nonce-41",
  ...overrides,
});

/** The recorded CourtListener clusters, planned as the transform plans them. */
export const planRecordedClusters = async (
  sourceId: SafeId<"caseLawSource">,
): Promise<PlannedBulkDecision[]> =>
  await Promise.all(
    recordedClusters().map(
      async (record) =>
        await planCourtListenerBulkDecision({ sourceId, record }),
    ),
  );

/** A quarantined record as the transform writes one for an unmappable cluster. */
export const quarantinedCluster = (clusterId: string): PlannedBulkDecision => ({
  type: "quarantined",
  record: {
    contractVersion: BULK_TRANSFORM_CONTRACT_VERSION,
    sourceKey: "us-courtlistener",
    sourceDocumentId: clusterId,
    stage: "map",
    reason: "no-usable-text",
    court: { type: "known", id: "scotus" },
    message: "The cluster holds no opinion with usable text",
    raw: {
      contentType: "application/json",
      member: {
        kind: "raw",
        bytes: new TextEncoder().encode(JSON.stringify({ clusterId })),
      },
    },
  },
});

/** A planned decision as the transform leaves it out when its payload cannot be proven. */
export const leftOutDecision = (
  planned: PlannedBulkDecision,
): PlannedBulkDecision => {
  const { sourceKey, sourceDocumentId, raw } = planned.record;
  return {
    type: "quarantined",
    record: {
      contractVersion: BULK_TRANSFORM_CONTRACT_VERSION,
      sourceKey,
      sourceDocumentId,
      stage: "payload",
      reason: "StoredCorpusValidationError",
      court: { type: "known", id: "scotus" },
      message: "reordered-text: two passages",
      raw,
    },
  };
};

/**
 * Write planned decisions as one part's shards into an in-memory object map,
 * at the keys the transform writes on S3, with the part's claim.
 */
export const writeTestPart = async ({
  shards,
  claim = {},
  runId = claim?.runId ?? TEST_RUN,
  extractClusters = shards.reduce((sum, planned) => sum + planned.length, 0),
  extractIds = shards.flat().map(({ record }) => record.sourceDocumentId),
}: {
  /** The planned decisions of each shard, in ordinal order. */
  shards: readonly (readonly PlannedBulkDecision[])[];
  /** How the part's claim differs from a done one, or null for no claim. */
  claim?: Partial<BulkPartClaim> | null;
  runId?: string;
  /** The clusters the extract part holds: by default, every planned record. */
  extractClusters?: number;
  /** The id each cluster row of the extract states: by default, the planned ones. */
  extractIds?: readonly (string | null)[];
}): Promise<{
  objects: Map<string, Uint8Array>;
  store: BulkPartObjects;
  /** The extract part's manifest, the version the shards and claim pin. */
  extractManifest: Uint8Array;
  /** Reads `extractManifest` at the version the test claim pins. */
  readExtractManifest: (
    input: BulkPartClaim["input"],
  ) => Promise<Uint8Array | null>;
}> => {
  const extractManifest = testExtractManifest(extractClusters);
  const input = {
    ...TEST_PART_INPUT,
    manifestSha256: sha256Hex(extractManifest),
  };
  const sources = [];
  const objects = new Map<string, Uint8Array>();
  const root = await mkdtemp(path.join(tmpdir(), "bulk-load-part-"));
  try {
    for (const [ordinal, planned] of shards.entries()) {
      const shardId = bulkShardId(TEST_PART, ordinal);
      const shard = openBulkShard({
        runId,
        shardId,
        sourceKey: "us-courtlistener",
        parserVersion: 0,
        sourceFingerprintVersion: 0,
        stellaSha: "test",
        input,
      });
      for (const decision of planned) {
        await shard.add(decision);
      }
      await shard.write(root);
      sources.push(
        async (name: string) => await readFile(path.join(root, shardId, name)),
      );
      for (const name of await readdir(path.join(root, shardId))) {
        objects.set(
          bulkShardFileKey(TEST_OUTPUT_PREFIX, runId, shardId, name),
          await readFile(path.join(root, shardId, name)),
        );
      }
    }
    if (claim !== null) {
      const held = testClaim({ input, ...claim });
      if (held.state === "done") {
        const done = await sealBulkPart({
          claim: testClaim({
            input,
            runId,
            state: "running",
            nonce: "running",
          }),
          nonce: held.nonce,
          shards: sources,
          extractIds,
          store: async (key, bytes) => {
            objects.set(key, bytes);
            return await Promise.resolve("original");
          },
          read: async (key, version) =>
            (await mapObjects(objects).read(key, version))?.bytes ?? null,
        });
        if (!done.ledger) {
          return panic("Expected sealed test part");
        }
        held.ledger = {
          ...done.ledger,
          key: `${evidenceRoot(held)}ledger.json`,
        };
      }
      objects.set(
        bulkPartClaimKey(TEST_OUTPUT_PREFIX, TEST_EXTRACT, TEST_PART),
        encodeBulkPartClaim(held),
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  return {
    objects,
    store: mapObjects(objects),
    extractManifest,
    readExtractManifest: pinnedExtractManifest(extractManifest),
  };
};

/** What an operator who read the left-out decisions of a written part states. */
export const leftOutListSha256 = ({
  objects,
}: {
  objects: ReadonlyMap<string, Uint8Array>;
}): string => {
  const claim = readBulkPartClaim(
    objects.get(
      bulkPartClaimKey(TEST_OUTPUT_PREFIX, TEST_EXTRACT, TEST_PART),
    ) ?? panic("The test part has no claim"),
  );
  const ledger =
    objects.get(claim.ledger?.key ?? panic("The test part is not sealed")) ??
    panic("The test part has no ledger");
  return sha256Hex(
    bulkLeftOutDecisions(readBulkLedger(claim, ledger)).join(""),
  );
};

/**
 * An extract store holding one version of a part's manifest, the version
 * the test claim pins: any other version reads as gone.
 */
export const pinnedExtractManifest =
  (bytes: Uint8Array) =>
  async (input: BulkPartClaim["input"]): Promise<Uint8Array | null> =>
    await Promise.resolve(
      input.manifestVersionId === TEST_PART_INPUT.manifestVersionId
        ? bytes
        : null,
    );

/**
 * An extract part's manifest as the scope extract writes one, holding the
 * given number of clusters over two cluster shards.
 */
export const testExtractManifest = (clusters: number): Uint8Array => {
  const first = Math.ceil(clusters / 2);
  return new TextEncoder().encode(
    JSON.stringify({
      extract: TEST_EXTRACT,
      part: TEST_PART,
      phases: {
        clusters: {
          rowsScanned: clusters,
          shards: [first, clusters - first].map((rows, index) => ({
            path: `clusters/${index}.jsonl.zst`,
            table: "clusters",
            rows,
            compressedBytes: 64 * (rows + 1),
          })),
          quarantineShards: [],
        },
      },
    }),
  );
};

/** The loader's view of an object map: what S3 would answer for it. */
export const mapObjects = (
  objects: ReadonlyMap<string, Uint8Array>,
): BulkPartObjects => ({
  read: async (key) => {
    const bytes = objects.get(key);
    return await Promise.resolve(
      bytes ? { bytes, versionId: "original" } : null,
    );
  },
  list: async (prefix) =>
    await Promise.resolve(
      Result.ok([...objects.keys()].filter((key) => key.startsWith(prefix))),
    ),
});
