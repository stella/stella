import { beforeAll, expect, test } from "bun:test";

import type { BulkPartObjects } from "@/api/handlers/case-law/ingestion/bulk-load/part";
import {
  bulkShardFileKey,
  readAdmittedBulkShard,
  readBulkLoadPart,
} from "@/api/handlers/case-law/ingestion/bulk-load/part";
import {
  mapObjects,
  planRecordedClusters,
  quarantinedCluster,
  TEST_EXTRACT,
  TEST_OUTPUT_PREFIX,
  TEST_PART,
  TEST_PART_INPUT,
  TEST_RUN,
  testClaim,
  writeTestPart,
} from "@/api/handlers/case-law/ingestion/bulk-load/test-transform-output";
import { BULK_SHARD_FILES } from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import type { PlannedBulkDecision } from "@/api/handlers/case-law/ingestion/bulk-transform/plan-bulk-decision";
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

const readPart = async (store: BulkPartObjects) =>
  await readBulkLoadPart({
    objects: store,
    outputPrefix: TEST_OUTPUT_PREFIX,
    extract: TEST_EXTRACT,
    part: TEST_PART,
  });

const refusalOf = async (store: BulkPartObjects) => {
  const read = await readPart(store);
  return read.isErr() ? read.error.message : "admitted";
};

const without = (
  objects: ReadonlyMap<string, Uint8Array>,
  key: string,
): BulkPartObjects =>
  mapObjects(new Map([...objects].filter(([held]) => held !== key)));

test("a part whose claim is done admits every shard of its run, in ordinal order, with their totals", async () => {
  const { store } = await writeTestPart({ shards });
  const part = (await readPart(store)).unwrap("the part is loadable");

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
      (await writeTestPart({ shards, claim: testClaim({ state: "running" }) }))
        .store,
    ),
    released: await refusalOf(
      (await writeTestPart({ shards, claim: testClaim({ state: "released" }) }))
        .store,
    ),
    missing: await refusalOf(
      (await writeTestPart({ shards, claim: null })).store,
    ),
    otherPart: await refusalOf(
      (
        await writeTestPart({
          shards,
          claim: testClaim({
            input: { ...TEST_PART_INPUT, part: "federal-2" },
          }),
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
    claim: testClaim(),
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
    claim: testClaim({
      input: { ...TEST_PART_INPUT, manifestSha256: "e".repeat(64) },
    }),
  });
  expect(await refusalOf(otherInput.store)).toContain("from the claimed input");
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
