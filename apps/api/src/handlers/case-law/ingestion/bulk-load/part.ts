import { Result } from "better-result";
import * as v from "valibot";

import { sha256Hex } from "@stll/sha256/bun";

import type { BulkShardVersions } from "@/api/db/schema";
import { BulkLoadRefusedError } from "@/api/handlers/case-law/ingestion/bulk-load/refusal";
import type {
  BulkPartClaim,
  BulkShardManifest,
} from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import {
  BULK_EVIDENCE_VERSION,
  BULK_NAME,
  BULK_PART_SHARDS_MAX,
  BULK_SHARD_FILES,
  BULK_SHARD_MANIFEST,
  BULK_SHARD_ORDINAL_DIGITS,
  bulkPartRefusal,
  bulkShardDigest,
  bulkShardId,
} from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import {
  bulkLeftOutDecisions,
  readBulkLedger,
} from "@/api/handlers/case-law/ingestion/bulk-transform/left-out";
import {
  readBulkPartClaim,
  readBulkShard,
} from "@/api/handlers/case-law/ingestion/bulk-transform/shard-reader";

/**
 * The objects of the offline transform's output, as the loader reads them:
 * S3 in a deployment, a map in tests. Keys are whole object keys.
 */
export type BulkPartObjects = {
  /** The object's bytes, or null when no object has the key. */
  read: (
    key: string,
    versionId?: string,
  ) => Promise<{ bytes: Uint8Array; versionId: string | null } | null>;
  headVersion?: (key: string) => Promise<string | null>;
  /** Every key under the prefix, in any order. */
  list: (
    prefix: string,
  ) => Promise<Result<readonly string[], BulkLoadRefusedError>>;
};

/**
 * Where the transform writes: `<outputPrefix>claims/<extract>/<part>.json`
 * for a part's claim, `<outputPrefix><runId>/shards/<shardId>/<file>` for a
 * shard's files. The prefix is empty or ends with a slash.
 */
const OUTPUT_PREFIX = v.pipe(
  v.string(),
  v.check(
    (prefix) => prefix === "" || prefix.endsWith("/"),
    "The transform output prefix is empty or ends with a slash",
  ),
);

export const bulkPartClaimKey = (
  outputPrefix: string,
  extract: string,
  part: string,
): string => `${outputPrefix}claims/${extract}/${part}.json`;

const shardsPrefix = (outputPrefix: string, runId: string): string =>
  `${outputPrefix}${runId}/shards/`;

export const bulkShardFileKey = (
  outputPrefix: string,
  runId: string,
  shardId: string,
  name: string,
): string => `${shardsPrefix(outputPrefix, runId)}${shardId}/${name}`;

/** One shard the part's claim admitted, with the manifest bytes' digest. */
export type AdmittedBulkShard = {
  shardId: string;
  manifest: BulkShardManifest;
  /** SHA-256 of the manifest's bytes as admitted: a shard read later must match. */
  manifestSha256: string;
  manifestVersionId: string | null;
  versions?: BulkShardVersions;
};

type FinalizationInventory = ReadonlyMap<
  string,
  {
    versions?: BulkShardVersions;
    manifest: unknown;
    manifestSha256: string;
  }
>;

/** A part the loader may load: its claim, every shard of it, and their totals. */
export type AdmittedBulkPart = {
  extract: string;
  part: string;
  claim: BulkPartClaim;
  /** In ordinal order. */
  shards: readonly AdmittedBulkShard[];
  /** The source key every shard names. */
  sourceKey: string;
  decisions: number;
  quarantined: number;
};

const refused = (message: string) =>
  Result.err(
    new BulkLoadRefusedError({
      message,
      refusal: { type: "part-unloadable" },
    }),
  );

const parseManifest = (bytes: Uint8Array) =>
  Result.try({
    try: () =>
      v.parse(
        BULK_SHARD_MANIFEST,
        JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
      ),
    catch: (cause: unknown) => cause,
  });

const readManifest = async ({
  objects,
  key,
  pins,
  listed,
}: {
  objects: BulkPartObjects;
  key: string;
  pins: BulkShardVersions | undefined;
  listed: boolean;
}) => {
  if (!pins && !listed) {
    return null;
  }
  const file = await objects.read(key, pins?.manifest);
  if (file && pins && file.versionId !== pins.manifest) {
    return undefined;
  }
  return file;
};

/**
 * Read one extract part of the transform's output and decide whether it may
 * be loaded: its claim must be `done`, and every shard under the claim's run
 * named for the part must have been written by that run from the claimed
 * input (`bulkPartRefusal`, the contract's own decision). Shards make
 * themselves complete one by one, so their ordinals must also run from zero
 * with no gap: the claim is done only after the last one. A part that lost
 * its last shards has no gap, so the shards' records must also add up to the
 * clusters of the extract part the claim pins. Reads only the claim, its
 * ledger and the shard manifests.
 */
export const readBulkLoadPart = async ({
  objects,
  outputPrefix,
  extract,
  part,
  leftOutSha256,
  readExtractManifest,
  readFinalization,
}: {
  objects: BulkPartObjects;
  outputPrefix: string;
  extract: string;
  part: string;
  /**
   * The SHA-256 of the list of left-out decisions somebody has read
   * (`bulkLeftOutDecisions`), or null when none is stated. A part that
   * leaves out any needs its own; one that leaves out none takes none.
   */
  leftOutSha256: string | null;
  /** Apply may recover verified manifests that its own tagging made eligible for expiry. */
  readFinalization?: (runId: string) => Promise<FinalizationInventory>;
  /**
   * The extract part's manifest at the version the claim pins, or null when
   * that version is gone: the shards' records must add up to its clusters,
   * so a part missing its last shards is refused though nothing between them
   * is missing. Its bytes must match the claim's digest too.
   */
  readExtractManifest: (
    input: BulkPartClaim["input"],
  ) => Promise<Uint8Array | null>;
}): Promise<Result<AdmittedBulkPart, BulkLoadRefusedError>> => {
  if (!v.safeParse(OUTPUT_PREFIX, outputPrefix).success) {
    return refused(
      `The transform output prefix ${outputPrefix} must be empty or end with a slash`,
    );
  }
  // The part names shard ids and keys below: one plain key segment only.
  if (!v.safeParse(BULK_NAME, part).success) {
    return refused(`${part} is not a part name`);
  }
  const claimKey = bulkPartClaimKey(outputPrefix, extract, part);
  const claimFile = await objects.read(claimKey);
  if (claimFile === null) {
    return refused(`Part ${extract}/${part} has no claim at ${claimKey}`);
  }
  const claim = Result.try({
    try: () => readBulkPartClaim(claimFile.bytes),
    catch: (cause: unknown) => cause,
  });
  if (claim.isErr()) {
    return refused(
      `Part ${extract}/${part}'s claim at ${claimKey} is unreadable`,
    );
  }
  const prefix = shardsPrefix(outputPrefix, claim.value.runId);
  // Any ordinal of the part, so a shard numbered past the five digits is
  // refused rather than passed over.
  const partShard = new RegExp(`^${part}-[0-9]+$`, "u");
  const shardName = new RegExp(
    `^${part}-[0-9]{${BULK_SHARD_ORDINAL_DIGITS}}$`,
    "u",
  );
  // Only this part's shards are listed, not the whole run's.
  const finalization: FinalizationInventory =
    (await readFinalization?.(claim.value.runId)) ?? new Map();
  const listing = await objects.list(`${prefix}${part}-`);
  if (listing.isErr()) {
    return Result.err(listing.error);
  }
  const listed = listing.value.flatMap((key) => {
    const relative = key.slice(prefix.length);
    const [shardId, file, ...rest] = relative.split("/");
    return key.startsWith(prefix) &&
      rest.length === 0 &&
      file === BULK_SHARD_FILES.MANIFEST &&
      shardId !== undefined &&
      partShard.test(shardId)
      ? [shardId]
      : [];
  });
  const shardIds = [...new Set([...listed, ...finalization.keys()])].toSorted();
  const misnamed = shardIds.find((shardId) => !shardName.test(shardId));
  if (misnamed !== undefined) {
    return refused(
      `Shard ${misnamed} of part ${extract}/${part} is not numbered with ${BULK_SHARD_ORDINAL_DIGITS} digits`,
    );
  }
  const listedShards = new Set(listed);
  const shards: AdmittedBulkShard[] = [];
  for (const shardId of shardIds) {
    const key = bulkShardFileKey(
      outputPrefix,
      claim.value.runId,
      shardId,
      BULK_SHARD_FILES.MANIFEST,
    );
    const pins = finalization.get(shardId)?.versions;
    const file = await readManifest({
      objects,
      key,
      pins,
      listed: listedShards.has(shardId),
    });
    if (file === undefined) {
      return refused(`Unexpected manifest version for ${shardId}`);
    }
    if (file === null) {
      const inventory = finalization.get(shardId);
      const manifest = v.safeParse(BULK_SHARD_MANIFEST, inventory?.manifest);
      if (
        inventory !== undefined &&
        manifest.success &&
        manifest.output.shardId === shardId
      ) {
        shards.push({
          shardId,
          ...(pins && { versions: pins }),
          manifest: manifest.output,
          manifestSha256: inventory.manifestSha256,
          manifestVersionId: pins?.manifest ?? null,
        });
        continue;
      }
      return refused(`Shard ${shardId}'s manifest went away while it was read`);
    }
    const manifest = parseManifest(file.bytes);
    if (manifest.isErr()) {
      return refused(`Shard ${shardId}'s manifest at ${key} is unreadable`);
    }
    if (manifest.value.shardId !== shardId) {
      return refused(
        `The manifest at ${key} names shard ${manifest.value.shardId}`,
      );
    }
    shards.push({
      shardId,
      ...(pins && { versions: pins }),
      manifest: manifest.value,
      manifestSha256: sha256Hex(file.bytes),
      manifestVersionId: file.versionId,
    });
  }
  const refusal = bulkPartRefusal({
    extract,
    part,
    claim: claim.value,
    manifests: shards.map(({ manifest }) => manifest),
  });
  if (refusal !== null) {
    return refused(`Part ${extract}/${part} is not loadable: ${refusal}`);
  }
  const gap = shards.findIndex(
    ({ shardId }, index) => shardId !== bulkShardId(part, index),
  );
  if (gap !== -1) {
    return refused(
      `Part ${extract}/${part} has no shard of ordinal ${gap}, though its claim is done`,
    );
  }
  const sourceKeys = new Set(shards.map(({ manifest }) => manifest.sourceKey));
  const [sourceKey, ...otherKeys] = sourceKeys;
  if (sourceKey === undefined || otherKeys.length > 0) {
    return refused(
      `Part ${extract}/${part}'s shards name ${sourceKeys.size} sources, not one`,
    );
  }
  const decisions = shards.reduce(
    (sum, { manifest }) => sum + manifest.decisions,
    0,
  );
  const quarantined = shards.reduce(
    (sum, { manifest }) => sum + manifest.quarantined,
    0,
  );
  const extractManifest = await readExtractManifest(claim.value.input);
  if (extractManifest === null) {
    return refused(
      `Part ${extract}/${part}'s extract manifest version ${claim.value.input.manifestVersionId} is gone`,
    );
  }
  const expected = extractPartClusters(claim.value, extractManifest);
  if (expected.isErr()) {
    return refused(`Part ${extract}/${part}: ${expected.error}`);
  }
  if (decisions + quarantined !== expected.value) {
    return refused(
      `Part ${extract}/${part}'s shards hold ${decisions + quarantined} records of the ${expected.value} clusters its extract part holds${missingOrdinalsNote(shards, expected.value)}`,
    );
  }
  return await admitLedger({
    objects,
    leftOutSha256,
    candidate: {
      extract,
      part,
      claim: claim.value,
      shards,
      sourceKey,
      decisions,
      quarantined,
    },
  });
};

/**
 * Why the list stated as read does not admit the part, or null. The message
 * never states the digest it expected: whoever loads has to take it from the
 * list itself.
 */
const leftOutRefusal = (
  decisions: readonly string[],
  stated: string | null,
): string | null => {
  if (decisions.length === 0) {
    return stated === null
      ? null
      : "it leaves out no decision, so it takes no list of them";
  }
  if (stated === null) {
    return `it leaves out ${decisions.length} decisions and no list of them is stated as read`;
  }
  return sha256Hex(decisions.join("")) === stated
    ? null
    : `the list stated as read is not that of the ${decisions.length} decisions it leaves out`;
};

const admitLedger = async ({
  objects,
  leftOutSha256,
  candidate,
}: {
  objects: BulkPartObjects;
  leftOutSha256: string | null;
  candidate: AdmittedBulkPart;
}) => {
  const { claim, sourceKey, decisions, quarantined, shards } = candidate;
  const pin = claim.ledger;
  const file = pin && (await objects.read(pin.key, pin.versionId));
  if (!file || file.versionId !== pin.versionId) {
    return refused("The pinned durable ledger is unavailable");
  }
  const ledger = Result.try(() => readBulkLedger(claim, file.bytes));
  if (
    ledger.isErr() ||
    ledger.value.sourceKey !== sourceKey ||
    ledger.value.accepted !== decisions ||
    ledger.value.leftOut !== quarantined ||
    ledger.value.shardsSha256 !==
      bulkShardDigest(shards.map(({ manifest }) => manifest))
  ) {
    return refused("The durable ledger does not cover these shards");
  }
  const refusal = leftOutRefusal(
    bulkLeftOutDecisions(ledger.value),
    leftOutSha256,
  );
  if (refusal !== null) {
    return refused(
      `Part ${candidate.extract}/${candidate.part} is not loadable: ${refusal}`,
    );
  }
  return Result.ok(candidate);
};

/**
 * The part of the scope extract's manifest the loader reads: each phase's
 * shards and their row counts. The bytes are pinned by the claim's digest,
 * so a loose read of the fields used is a read of the pinned manifest.
 */
const EXTRACT_PART_MANIFEST = v.looseObject({
  phases: v.looseObject({
    clusters: v.looseObject({
      shards: v.array(
        v.looseObject({
          table: v.string(),
          rows: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
        }),
      ),
      quarantineShards: v.array(v.unknown()),
    }),
  }),
});

/**
 * How many clusters the claimed extract part holds: the rows of its cluster
 * shards, every one of which the transform turns into a decision or a
 * quarantined record. Read from the part manifest the claim pins by digest.
 */
const extractPartClusters = (
  claim: BulkPartClaim,
  bytes: Uint8Array,
): Result<number, string> => {
  if (sha256Hex(bytes) !== claim.input.manifestSha256) {
    return Result.err(
      "the extract part manifest given is not the one its claim pins",
    );
  }
  const manifest = Result.try(() =>
    v.parse(
      EXTRACT_PART_MANIFEST,
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
    ),
  );
  if (manifest.isErr()) {
    return Result.err("its extract part manifest is unreadable");
  }
  const { shards, quarantineShards } = manifest.value.phases.clusters;
  // A cluster the extract set aside never reaches the transform; none is
  // expected, and a manifest with one is not a count this check can use.
  if (
    quarantineShards.length > 0 ||
    shards.some(({ table }) => table !== "clusters")
  ) {
    return Result.err(
      "its extract part manifest holds cluster rows outside the cluster shards",
    );
  }
  return Result.ok(shards.reduce((sum, { rows }) => sum + rows, 0));
};

/**
 * The ordinals a part short of records lacks, read off its full first
 * shard: every shard but the last holds that many records.
 */
const missingOrdinalsNote = (
  shards: readonly AdmittedBulkShard[],
  expected: number,
): string => {
  const first = shards.at(0)?.manifest;
  const size = first === undefined ? 0 : first.decisions + first.quarantined;
  if (size === 0) {
    return "";
  }
  const firstMissing = shards.length;
  const lastMissing =
    Math.min(BULK_PART_SHARDS_MAX, Math.ceil(expected / size)) - 1;
  if (lastMissing < firstMissing) {
    return "";
  }
  const ordinals =
    firstMissing === lastMissing
      ? String(firstMissing)
      : `${firstMissing}–${lastMissing}`;
  return `; missing shard ordinals ${ordinals}`;
};

export const validBulkVersion = (id: string | null | undefined): id is string =>
  v.is(BULK_EVIDENCE_VERSION, id);

// Resolve the entire part before writing its first decision. S3 needs only
// headers here. The verified GETs must return these same versions at open.
export const pinBulkShard = async ({
  objects,
  outputPrefix,
  runId,
  shard,
}: {
  objects: BulkPartObjects;
  outputPrefix: string;
  runId: string;
  shard: AdmittedBulkShard;
}) => {
  const version = async (name: string) => {
    const key = bulkShardFileKey(outputPrefix, runId, shard.shardId, name);
    return objects.headVersion
      ? await objects.headVersion(key)
      : (await objects.read(key))?.versionId;
  };
  const manifest = shard.manifestVersionId;
  const decisions = await version(BULK_SHARD_FILES.DECISIONS);
  const members = await version(BULK_SHARD_FILES.MEMBERS);
  const quarantine = await version(BULK_SHARD_FILES.QUARANTINE);
  if (
    !validBulkVersion(manifest) ||
    !validBulkVersion(decisions) ||
    !validBulkVersion(members) ||
    !validBulkVersion(quarantine)
  ) {
    return refused(`Shard ${shard.shardId}: missing-version`);
  }
  return Result.ok({ manifest, decisions, members, quarantine });
};

/** A shard's records, every file checked against the manifest the part admitted. */
export type LoadedBulkShard = Awaited<ReturnType<typeof readBulkShard>> & {
  versions: BulkShardVersions;
};

/**
 * Read one admitted shard whole (`readBulkShard`: every file checked against
 * its manifest, every member against its digest). The manifest is read again
 * and must be the bytes the part admitted, so a shard written again since
 * admission is refused rather than loaded under the old admission.
 */
export const readAdmittedBulkShard = async ({
  objects,
  outputPrefix,
  runId,
  shard,
}: {
  objects: BulkPartObjects;
  outputPrefix: string;
  runId: string;
  shard: AdmittedBulkShard;
}): Promise<Result<LoadedBulkShard, BulkLoadRefusedError>> => {
  const keyOf = (name: string) =>
    bulkShardFileKey(outputPrefix, runId, shard.shardId, name);
  const manifestFile = await objects.read(
    keyOf(BULK_SHARD_FILES.MANIFEST),
    shard.versions?.manifest,
  );
  if (
    manifestFile === null ||
    (shard.versions && manifestFile.versionId !== shard.versions.manifest) ||
    sha256Hex(manifestFile.bytes) !== shard.manifestSha256
  ) {
    return refused(
      `Shard ${shard.shardId}'s manifest changed since its part was admitted`,
    );
  }
  const versions = new Map<string, string | null>();
  const read = await Result.tryPromise({
    try: async () =>
      await readBulkShard(async (name) => {
        if (name === BULK_SHARD_FILES.MANIFEST) {
          return manifestFile.bytes;
        }
        const pinned =
          shard.versions &&
          new Map<string, string>([
            [BULK_SHARD_FILES.DECISIONS, shard.versions.decisions],
            [BULK_SHARD_FILES.QUARANTINE, shard.versions.quarantine],
            [BULK_SHARD_FILES.MEMBERS, shard.versions.members],
          ]).get(name);
        const object = await objects.read(keyOf(name), pinned);
        if (pinned && object?.versionId !== pinned) {
          return await Promise.reject(
            new BulkLoadRefusedError({
              message: `Unexpected version for ${name}`,
              refusal: { type: "ledger-mismatch" },
            }),
          );
        }
        versions.set(name, object?.versionId ?? null);
        return (
          object?.bytes ??
          Promise.reject(new Error(`Shard ${shard.shardId} has no ${name}`))
        );
      }),
    catch: (cause: unknown) => cause,
  });
  if (read.isErr()) {
    return refused(
      `Shard ${shard.shardId} does not match its manifest: ${read.error instanceof Error ? read.error.message : "unreadable"}`,
    );
  }
  const decisions = versions.get(BULK_SHARD_FILES.DECISIONS);
  const members = versions.get(BULK_SHARD_FILES.MEMBERS);
  const quarantine = versions.get(BULK_SHARD_FILES.QUARANTINE);
  const manifest = manifestFile.versionId;
  if (
    !validBulkVersion(manifest) ||
    !validBulkVersion(decisions) ||
    !validBulkVersion(members) ||
    !validBulkVersion(quarantine)
  ) {
    return refused(`Shard ${shard.shardId}: missing-version`);
  }
  return Result.ok({
    ...read.value,
    versions: { manifest, decisions, members, quarantine },
  });
};
