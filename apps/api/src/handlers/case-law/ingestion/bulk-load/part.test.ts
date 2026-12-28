import { beforeAll, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import { assertProperty, propertyTestTimeout } from "@stll/property-testing";
import { sha256Hex } from "@stll/sha256/bun";

import {
  clusterRow,
  courtListenerRecord,
  courtRow,
  opinionRow,
} from "@/api/handlers/case-law/ingestion/adapters/courtlistener/test-records";
import type { BulkPartObjects } from "@/api/handlers/case-law/ingestion/bulk-load/part";
import {
  bulkPartClaimKey,
  bulkShardFileKey,
  readAdmittedBulkShard,
  readBulkLoadPart,
} from "@/api/handlers/case-law/ingestion/bulk-load/part";
import {
  leftOutDecision,
  mapObjects,
  pinnedExtractManifest,
  planRecordedClusters,
  quarantinedCluster,
  TEST_EXTRACT,
  TEST_OUTPUT_PREFIX,
  TEST_PART,
  TEST_PART_INPUT,
  TEST_RUN,
  testExtractManifest,
  writeTestPart,
} from "@/api/handlers/case-law/ingestion/bulk-load/test-transform-output";
import { BULK_SHARD_FILES } from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import { planCourtListenerBulkDecision } from "@/api/handlers/case-law/ingestion/bulk-transform/courtlistener";
import { readBulkLedger } from "@/api/handlers/case-law/ingestion/bulk-transform/left-out";
import type { PlannedBulkDecision } from "@/api/handlers/case-law/ingestion/bulk-transform/plan-bulk-decision";
import { readBulkPartClaim } from "@/api/handlers/case-law/ingestion/bulk-transform/shard-reader";
import { encodeBulkPartClaim } from "@/api/handlers/case-law/ingestion/bulk-transform/shard-writer";
import { toSafeId } from "@/api/lib/branded-types";

const SOURCE_ID = toSafeId<"caseLawSource">(
  "0190c6a4-0000-7000-8000-0000000008a1",
);

let planned: PlannedBulkDecision[];
let shards: PlannedBulkDecision[][];

beforeAll(async () => {
  planned = await planRecordedClusters(SOURCE_ID);
  // Three shards, the last with a quarantined cluster beside its decisions.
  shards = [
    planned.slice(0, 3),
    planned.slice(3, 5),
    [...planned.slice(5), quarantinedCluster("9001234")],
  ];
});

/** The shards' records, which a test part's extract holds as clusters. */
const RECORDS = () => shards.flat().length;

const readPart = async (
  store: BulkPartObjects,
  extractManifest = testExtractManifest(RECORDS()),
  leftOutSha256: string | null = null,
) =>
  await readBulkLoadPart({
    objects: store,
    outputPrefix: TEST_OUTPUT_PREFIX,
    extract: TEST_EXTRACT,
    part: TEST_PART,
    leftOutSha256,
    readExtractManifest: pinnedExtractManifest(extractManifest),
  });

const refusalOf = async (
  store: BulkPartObjects,
  extractManifest?: Uint8Array,
) => {
  const read = await readPart(store, extractManifest);
  return read.isErr() ? read.error.message : "admitted";
};

const without = (
  objects: ReadonlyMap<string, Uint8Array>,
  key: string,
): BulkPartObjects =>
  mapObjects(new Map([...objects].filter(([held]) => held !== key)));

test("a part whose claim is done admits every shard of its run, in ordinal order, with their totals", async () => {
  const { store } = await writeTestPart({ shards });
  const listed: string[] = [];
  const part = (
    await readPart({
      read: store.read,
      list: async (prefix) => {
        listed.push(prefix);
        return await store.list(prefix);
      },
    })
  ).unwrap("the part is loadable");

  // One listing, of this part's shards only, not of the whole run.
  expect(listed).toHaveLength(1);
  expect(listed[0]?.endsWith(`/${TEST_PART}-`)).toBe(true);
  expect(part.shards.map(({ shardId }) => shardId)).toEqual([
    `${TEST_PART}-00000`,
    `${TEST_PART}-00001`,
    `${TEST_PART}-00002`,
  ]);
  expect(part.sourceKey).toBe("us-courtlistener");
  const admitted = planned.filter(({ type }) => type === "admitted").length;
  expect(admitted).toBeGreaterThan(0);
  expect(part.decisions).toBe(admitted);
  expect(part.quarantined).toBe(planned.length - admitted + 1);
});

test("a part is refused while its claim is not done, or names another part", async () => {
  const refusals = {
    running: await refusalOf(
      (await writeTestPart({ shards, claim: { state: "running" } })).store,
    ),
    released: await refusalOf(
      (await writeTestPart({ shards, claim: { state: "released" } })).store,
    ),
    missing: await refusalOf(
      (await writeTestPart({ shards, claim: null })).store,
    ),
    otherPart: await refusalOf(
      (
        await writeTestPart({
          shards,
          claim: { input: { ...TEST_PART_INPUT, part: "federal-2" } },
        })
      ).store,
    ),
  };
  expect(refusals).toEqual({
    running: expect.stringContaining("claim is running, not done"),
    released: expect.stringContaining("claim is released, not done"),
    missing: expect.stringContaining("has no claim"),
    otherPart: expect.stringContaining("another extract or part"),
  });
});

test("a shard of another run or another pinned input refuses its part", async () => {
  // The shards sit under the claim's run directory but name another run.
  const otherRun = await writeTestPart({
    shards,
    claim: { runId: TEST_RUN },
    runId: "run-federal-1-retry",
  });
  const moved = new Map(
    [...otherRun.objects].map(([key, bytes]) => [
      key.replace("run-federal-1-retry/", () => `${TEST_RUN}/`),
      bytes,
    ]),
  );
  expect(await refusalOf(mapObjects(moved))).toContain(
    `was not written by run ${TEST_RUN}`,
  );

  const otherInput = await writeTestPart({
    shards,
    claim: { input: { ...TEST_PART_INPUT, manifestSha256: "e".repeat(64) } },
  });
  expect(await refusalOf(otherInput.store)).toContain("from the claimed input");
});

test("a part that lost its last shard is refused with the ordinals it lacks, though no ordinal between its shards is missing", async () => {
  const { objects, store } = await writeTestPart({ shards });
  expect(await refusalOf(store)).toBe("admitted");
  // Every file of the last shard gone: ordinals 0 and 1 still run unbroken.
  const lastShard = `${TEST_PART}-00002`;
  const dropped = mapObjects(
    new Map([...objects].filter(([key]) => !key.includes(`/${lastShard}/`))),
  );
  expect(await refusalOf(dropped)).toBe(
    `Part ${TEST_EXTRACT}/${TEST_PART}'s shards hold 5 records of the ${RECORDS()} clusters its extract part holds; missing shard ordinals 2`,
  );
});

test("a large extract record deficit is reported as one range", async () => {
  const extractClusters = 3_000_000;
  const short = await writeTestPart({ shards, extractClusters });
  expect(await refusalOf(short.store, short.extractManifest)).toBe(
    `Part ${TEST_EXTRACT}/${TEST_PART}'s shards hold ${RECORDS()} records of the ${extractClusters} clusters its extract part holds; missing shard ordinals 3–99999`,
  );
});

test("the record count is read only from the extract part manifest the claim pins, and must match it exactly", async () => {
  const { store } = await writeTestPart({ shards });
  // Another manifest than the pinned one, though it counts the same.
  const unpinned = new TextEncoder().encode(
    `${new TextDecoder().decode(testExtractManifest(RECORDS()))} `,
  );
  expect(await refusalOf(store, unpinned)).toContain(
    "not the one its claim pins",
  );
  // The pinned version is gone from the extract store.
  const gone = await readBulkLoadPart({
    objects: store,
    outputPrefix: TEST_OUTPUT_PREFIX,
    extract: TEST_EXTRACT,
    part: TEST_PART,
    leftOutSha256: null,
    readExtractManifest: async ({ manifestVersionId }) =>
      await pinnedExtractManifest(testExtractManifest(RECORDS()))({
        ...TEST_PART_INPUT,
        manifestVersionId: `${manifestVersionId}-older`,
      }),
  });
  expect(gone.isErr() ? gone.error.message : "admitted").toBe(
    `Part ${TEST_EXTRACT}/${TEST_PART}'s extract manifest version ${TEST_PART_INPUT.manifestVersionId} is gone`,
  );

  // The extract holds one cluster more than the shards account for.
  const short = await writeTestPart({
    shards,
    extractClusters: RECORDS() + 1,
  });
  expect(await refusalOf(short.store, short.extractManifest)).toContain(
    `hold ${RECORDS()} records of the ${RECORDS() + 1} clusters`,
  );
  // ...or one fewer: shards with records the extract never held.
  const over = await writeTestPart({
    shards,
    extractClusters: RECORDS() - 1,
  });
  expect(await refusalOf(over.store, over.extractManifest)).toBe(
    `Part ${TEST_EXTRACT}/${TEST_PART}'s shards hold ${RECORDS()} records of the ${RECORDS() - 1} clusters its extract part holds`,
  );
});

test("a part missing a shard between others is refused though its claim is done", async () => {
  const { objects } = await writeTestPart({ shards });
  const missingMiddle = without(
    objects,
    bulkShardFileKey(
      TEST_OUTPUT_PREFIX,
      TEST_RUN,
      `${TEST_PART}-00001`,
      BULK_SHARD_FILES.MANIFEST,
    ),
  );
  expect(await refusalOf(missingMiddle)).toContain("no shard of ordinal 1");
});

test("a shard numbered past the part's ordinal digits refuses the part rather than being passed over", async () => {
  const { objects } = await writeTestPart({ shards });
  const manifestOf = (ordinal: string) =>
    bulkShardFileKey(
      TEST_OUTPUT_PREFIX,
      TEST_RUN,
      `${TEST_PART}-${ordinal}`,
      BULK_SHARD_FILES.MANIFEST,
    );
  const last = objects.get(manifestOf("00002")) ?? expect.unreachable();
  // Another part whose name extends this one's is not this part's shard.
  const beside = new Map([
    ...objects,
    [
      bulkShardFileKey(
        TEST_OUTPUT_PREFIX,
        TEST_RUN,
        `${TEST_PART}-b-00000`,
        BULK_SHARD_FILES.MANIFEST,
      ),
      last,
    ],
  ]);
  expect(await refusalOf(mapObjects(beside))).toBe("admitted");
  const misnumbered = new Map([...beside, [manifestOf("100000"), last]]);
  expect(await refusalOf(mapObjects(misnumbered))).toContain(
    `${TEST_PART}-100000 of part ${TEST_EXTRACT}/${TEST_PART} is not numbered with 5 digits`,
  );
});

test("a shard is read only as the manifest its part admitted", async () => {
  const { objects, store } = await writeTestPart({ shards });
  const part = (await readPart(store)).unwrap("the part is loadable");
  const shard = part.shards.at(2) ?? expect.unreachable();
  const read = async (held: BulkPartObjects) => {
    const loaded = await readAdmittedBulkShard({
      objects: held,
      outputPrefix: TEST_OUTPUT_PREFIX,
      runId: part.claim.runId,
      shard,
    });
    return loaded.isErr() ? loaded.error.message : loaded.value;
  };

  const whole = await read(store);
  expect(whole).toMatchObject({
    decisions: expect.any(Array),
    quarantined: [expect.objectContaining({ sourceDocumentId: "9001234" })],
  });

  // Written again after admission: another manifest, refused.
  const manifestKey = bulkShardFileKey(
    TEST_OUTPUT_PREFIX,
    TEST_RUN,
    shard.shardId,
    BULK_SHARD_FILES.MANIFEST,
  );
  const rewritten = new Map(objects);
  rewritten.set(
    manifestKey,
    new TextEncoder().encode(
      new TextDecoder()
        .decode(objects.get(manifestKey))
        .replace('"test"', () => '"retest"'),
    ),
  );
  expect(rewritten.get(manifestKey)).not.toEqual(objects.get(manifestKey));
  expect(await read(mapObjects(rewritten))).toContain(
    "changed since its part was admitted",
  );

  // A member byte flipped: the shard does not match its manifest.
  const membersKey = bulkShardFileKey(
    TEST_OUTPUT_PREFIX,
    TEST_RUN,
    shard.shardId,
    BULK_SHARD_FILES.MEMBERS,
  );
  const corrupt = new Map(objects);
  const members = new Uint8Array(objects.get(membersKey) ?? []);
  members[0] = members[0] === 0 ? 1 : 0;
  corrupt.set(membersKey, members);
  expect(await read(mapObjects(corrupt))).toContain(
    "does not match its manifest",
  );

  // A file gone: refused, not read as empty.
  expect(await read(without(objects, membersKey))).toContain(
    "does not match its manifest",
  );
});

test("the ledger binds shard contents even when counts agree", async () => {
  const { objects, store } = await writeTestPart({ shards });
  const swapped = await writeTestPart({
    shards: shards.map((records, index) =>
      index === 2
        ? [...records.slice(0, -1), quarantinedCluster("9001235")]
        : records,
    ),
  });
  const manifest = bulkShardFileKey(
    TEST_OUTPUT_PREFIX,
    TEST_RUN,
    `${TEST_PART}-00002`,
    BULK_SHARD_FILES.MANIFEST,
  );
  objects.set(manifest, swapped.objects.get(manifest) ?? expect.unreachable());
  expect(await refusalOf(store)).toContain("durable ledger");
});

test("a part that leaves out planned decisions is admitted only with the digest of exactly their list", async () => {
  const admitted = planned.filter(({ type }) => type === "admitted");
  const first = admitted.at(0) ?? expect.unreachable();
  const second = admitted.at(1) ?? expect.unreachable();
  const rest = admitted.slice(2);
  const written = async (leftOut: readonly PlannedBulkDecision[]) => {
    const { objects, store, extractManifest } = await writeTestPart({
      // A record no plan admitted stands beside them in the same ledger.
      shards: [
        [...rest, quarantinedCluster("9001234")],
        leftOut.map(leftOutDecision),
      ],
    });
    // Read as an operator reads it: from the ledger's own JSON.
    const [, ledger] =
      [...objects].find(([key]) => key.endsWith("/ledger.json")) ??
      expect.unreachable();
    const { rows } = v.parse(
      v.looseObject({
        rows: v.array(
          v.looseObject({
            sourceDocumentId: v.string(),
            stage: v.string(),
            message: v.string(),
            raw: v.looseObject({ sha256: v.string() }),
          }),
        ),
      }),
      JSON.parse(new TextDecoder().decode(ledger)),
    );
    const list = rows
      .filter(({ stage }) => stage === "payload")
      .map(
        ({ sourceDocumentId, message, raw }) =>
          `["${sourceDocumentId}","${message}","${raw.sha256}"]\n`,
      );
    return {
      list,
      read: async (stated: string | null) => {
        const part = await readPart(store, extractManifest, stated);
        return part.isErr() ? part.error : part.value;
      },
    };
  };

  const both = await written([first, second]);
  expect(both.list).toHaveLength(2);
  const digest = sha256Hex(both.list.join(""));
  expect(await both.read(digest)).toMatchObject({
    decisions: rest.length,
    quarantined: 3,
  });

  const one = await written([first]);
  const refusals = {
    unstated: await both.read(null),
    anotherList: await both.read(sha256Hex(one.list.join(""))),
    anotherOrder: await both.read(sha256Hex(both.list.toReversed().join(""))),
    noDigest: await both.read("yes"),
  };
  for (const refusal of Object.values(refusals)) {
    expect(refusal).toMatchObject({ refusal: { type: "part-unloadable" } });
    // The digest wanted is for the reader of the list to find, not to copy.
    expect(JSON.stringify(refusal)).not.toContain(digest);
  }
  expect(refusals.unstated).toMatchObject({
    message: expect.stringContaining(
      "leaves out 2 decisions and no list of them is stated as read",
    ),
  });
  expect(refusals.anotherList).toMatchObject({
    message: expect.stringContaining("is not that of the 2 decisions"),
  });

  // Nothing planned is left out: the quarantined record needs no list.
  const none = await written([]);
  expect(await none.read(null)).toMatchObject({ quarantined: 1 });
  expect(await none.read(sha256Hex(""))).toMatchObject({
    message: expect.stringContaining("leaves out no decision"),
  });
});

test.each(["missing", "changed", "version", "part", "run"])(
  "admission refuses a mismatched pinned ledger (%s)",
  async (mode) => {
    const { objects, store } = await writeTestPart({ shards });
    const key = bulkPartClaimKey(TEST_OUTPUT_PREFIX, TEST_EXTRACT, TEST_PART);
    const claim = readBulkPartClaim(objects.get(key) ?? expect.unreachable());
    const pin = claim.ledger ?? expect.unreachable();
    const original = objects.get(pin.key) ?? expect.unreachable();
    const ledger = readBulkLedger(claim, original);
    if (mode === "missing") {
      objects.delete(pin.key);
    }
    if (mode === "changed") {
      objects.set(pin.key, new Uint8Array([...original, 32]));
    }
    if (mode === "part" || mode === "run") {
      if (mode === "part") {
        ledger.input.part = "other";
      } else {
        ledger.runId = "other";
      }
      const bytes = new TextEncoder().encode(JSON.stringify(ledger));
      objects.set(pin.key, bytes);
      objects.set(
        key,
        encodeBulkPartClaim({
          ...claim,
          ledger: { ...pin, sha256: sha256Hex(bytes) },
        }),
      );
    }
    const versions: (string | undefined)[] = [];
    expect(
      await refusalOf({
        ...store,
        read: async (name, version) => {
          if (name === pin.key) {
            versions.push(version);
            if (mode === "version") {
              return { bytes: original, versionId: "other" };
            }
          }
          return await store.read(name, version);
        },
      }),
    ).toContain("durable ledger");
    expect(versions).toEqual([pin.versionId]);
  },
);

/** A whole record named by its place in the part. */
const numberedRecord = (index: number) => {
  const id = String(9_000_000_001 + index);
  return courtListenerRecord({
    cluster: clusterRow({ id }),
    opinions: [opinionRow({ cluster_id: id })],
    citations: [],
  });
};

/** Ways a publisher record arrives broken, some of them without its name. */
const BREAKS = {
  whole: (record) => record,
  empty: () => ({}),
  absent: () => null,
  text: () => "not a record",
  noCluster: (record) => ({ ...record, cluster: null }),
  blankId: (record) => ({ ...record, cluster: { ...record.cluster, id: "" } }),
  paddedId: (record) => ({
    ...record,
    cluster: { ...record.cluster, id: `0${record.cluster.id}` },
  }),
  endlessId: (record) => ({
    ...record,
    cluster: { ...record.cluster, id: "9223372036854775808" },
  }),
  numericId: (record) => ({ ...record, cluster: { ...record.cluster, id: 7 } }),
  noDocket: (record) => ({ ...record, docket: null }),
  noCourt: (record) => ({ ...record, court: null }),
  otherCourt: (record) => ({ ...record, court: courtRow({ id: "ca9" }) }),
  noOpinions: (record) => ({ ...record, opinions: [] }),
  otherVersion: (record) => ({ ...record, version: 0 }),
  extraKey: (record) => ({ ...record, unexpected: "x" }),
} as const satisfies Record<
  string,
  (record: ReturnType<typeof numberedRecord>) => unknown
>;

/** The id a cluster row states, as an extract streams it: no planner is asked. */
const statedId = (record: unknown): string | null => {
  const stated = v.safeParse(
    v.object({ cluster: v.object({ id: v.string() }) }),
    record,
  );
  return stated.success ? stated.output.cluster.id : null;
};

test(
  "every input record ends either written or left out, in a part the loader admits",
  async () => {
    const outcomes = { written: 0, named: 0, unnamed: 0 };
    await assertProperty(
      "every input record ends either written or left out, in a part the loader admits",
      fc.asyncProperty(
        fc.array(
          fc.array(
            fc.oneof(
              {
                weight: 5,
                arbitrary: fc.constantFrom(...Object.values(BREAKS)),
              },
              {
                weight: 1,
                arbitrary: fc.jsonValue().map((value) => () => value),
              },
            ),
            { maxLength: 4 },
          ),
          { minLength: 1, maxLength: 3 },
        ),
        async (drawn) => {
          let index = 0;
          const input = drawn.map((breaks) =>
            breaks.map((broken) => broken(numberedRecord(index++))),
          );
          const { objects, store, extractManifest } = await writeTestPart({
            shards: await Promise.all(
              input.map(
                async (records) =>
                  await Promise.all(
                    records.map(
                      async (record) =>
                        await planCourtListenerBulkDecision({
                          sourceId: SOURCE_ID,
                          record,
                        }),
                    ),
                  ),
              ),
            ),
            extractIds: input.flat().map(statedId),
          });
          const part = (await readPart(store, extractManifest)).unwrap(
            "the loader admits what the sealer called done",
          );
          const pin = part.claim.ledger ?? expect.unreachable();
          const ledger = readBulkLedger(
            part.claim,
            objects.get(pin.key) ?? expect.unreachable(),
          );
          const loaded = await Promise.all(
            part.shards.map(async (shard) =>
              (
                await readAdmittedBulkShard({
                  objects: store,
                  outputPrefix: TEST_OUTPUT_PREFIX,
                  runId: part.claim.runId,
                  shard,
                })
              ).unwrap("the loader reads every admitted shard"),
            ),
          );
          const written = loaded.flatMap(({ decisions }) =>
            decisions.map(({ sourceDocumentId }) => sourceDocumentId),
          );
          // Written records are known by their id, left-out ones by their bytes;
          // what is not written must be left out, as often as it occurs.
          const rest = input
            .flat()
            .filter((record) => !written.includes(statedId(record) ?? ""));
          expect(written.length + rest.length).toBe(input.flat().length);
          expect(
            ledger.rows.map(({ raw }) => raw.contentHash).toSorted(),
          ).toEqual(
            rest
              .map((record) =>
                sha256Hex(new TextEncoder().encode(JSON.stringify(record))),
              )
              .toSorted(),
          );
          // The shards' quarantine lines and the ledger are one set.
          expect(
            loaded.flatMap(({ manifest, quarantined }) =>
              quarantined.map(({ raw }) => [
                manifest.shardId,
                raw.member.sha256,
              ]),
            ),
          ).toEqual(
            ledger.rows.map(({ shardId, raw }) => [shardId, raw.sha256]),
          );
          outcomes.written += written.length;
          for (const { sourceDocumentId } of ledger.rows) {
            outcomes[sourceDocumentId === null ? "unnamed" : "named"] += 1;
          }
        },
      ),
      { numRuns: 60 },
    );
    // The generator reached every outcome.
    expect(Math.min(...Object.values(outcomes))).toBeGreaterThan(0);
  },
  propertyTestTimeout(60_000),
);
