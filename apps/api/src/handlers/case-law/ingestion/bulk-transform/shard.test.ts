import { Result } from "better-result";
import { afterEach, expect, test } from "bun:test";
import * as fc from "fast-check";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import { assertProperty, propertyTestTimeout } from "@stll/property-testing";
import { sha256Hex } from "@stll/sha256/bun";

import {
  courtListenerRawHash,
  encodeCourtListenerRaw,
} from "@/api/handlers/case-law/ingestion/adapters/courtlistener/raw";
import { recordedClusters } from "@/api/handlers/case-law/ingestion/adapters/courtlistener/test-records";
import {
  BULK_DECISION_RECORD,
  BULK_EVIDENCE,
  BULK_PART_CLAIM,
  BULK_QUARANTINE_RECORD,
  BULK_SHARD_FILES,
  BULK_SHARD_MANIFEST,
  BULK_TRANSFORM_CONTRACT_VERSION,
  bulkPartRefusal,
  bulkShardDigest,
  bulkShardId,
  evidenceRoot,
} from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import { planCourtListenerBulkDecision } from "@/api/handlers/case-law/ingestion/bulk-transform/courtlistener";
import {
  readBulkLedger,
  sealBulkPart,
} from "@/api/handlers/case-law/ingestion/bulk-transform/left-out";
import {
  bulkPackMemberBytes,
  bulkRawMemberBytes,
  readBulkPartClaim,
  readBulkShard,
} from "@/api/handlers/case-law/ingestion/bulk-transform/shard-reader";
import {
  encodeBulkPartClaim,
  openBulkShard,
} from "@/api/handlers/case-law/ingestion/bulk-transform/shard-writer";
import { toSafeId } from "@/api/lib/branded-types";
import { zstdDecompressToString } from "@/api/lib/compression";
import { corpusContentHash } from "@/api/lib/legal-search/corpus-content-hash";

const SOURCE_ID = toSafeId<"caseLawSource">(
  "0190c6a4-0000-7000-8000-000000000001",
);
const SHARD_ID = "recorded-00000";

/** What a read that must fail threw; a read that succeeded fails the test. */
const refusal = async (read: Promise<unknown>): Promise<unknown> => {
  try {
    await read;
  } catch (error) {
    return error;
  }
  return expect.unreachable("the read was refused");
};

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true });
  }
});

const writeRecordedShard = async () => {
  const root = await mkdtemp(path.join(tmpdir(), "bulk-shard-"));
  roots.push(root);
  const records = recordedClusters();
  const shard = openBulkShard({
    runId: "test",
    shardId: SHARD_ID,
    sourceKey: "us-courtlistener",
    parserVersion: 0,
    sourceFingerprintVersion: 0,
    stellaSha: "test",
    input: { kind: "fixture", name: "recorded-clusters" },
  });
  for (const record of records) {
    await shard.add(
      await planCourtListenerBulkDecision({ sourceId: SOURCE_ID, record }),
    );
  }
  await shard.write(root);
  const source = async (name: string) =>
    await readFile(path.join(root, SHARD_ID, name));
  return { root, records, source };
};

test("a shard of recorded clusters reads back as the bytes the online writers store", async () => {
  const { records, source } = await writeRecordedShard();
  const { decisions, quarantined, members } = await readBulkShard(source);

  expect(decisions.length + quarantined.length).toBe(records.length);
  expect(decisions.length).toBeGreaterThan(0);
  const byHash = new Map(
    records.map((record) => [courtListenerRawHash(record), record]),
  );
  for (const decision of decisions) {
    const record = byHash.get(decision.row.sourceHash);
    expect(record).toBeDefined();
    // The raw envelope is the one the online import stores for the record.
    const raw = await bulkRawMemberBytes(members, decision.raw.member);
    expect(new TextDecoder().decode(raw)).toBe(
      encodeCourtListenerRaw(record ?? expect.unreachable()),
    );
    if (decision.payload.type === "inline") {
      expect(decision.payload.fulltextBytes).toBe(
        decision.payload.text === null
          ? null
          : Buffer.byteLength(decision.payload.text, "utf-8"),
      );
      continue;
    }
    // The members decode to the payload the content hash names.
    const [text, sections, ast] = decision.payload.members.map((member) =>
      zstdDecompressToString(bulkPackMemberBytes(members, member)),
    );
    expect(
      corpusContentHash({
        text: text ?? expect.unreachable(),
        sections: JSON.parse(sections ?? expect.unreachable()),
        ast: JSON.parse(ast ?? expect.unreachable()),
      }),
    ).toBe(decision.payload.contentHash);
    expect(decision.payload.fulltextBytes).toBe(
      Buffer.byteLength(text ?? "", "utf-8"),
    );
  }
});

test("a shard appears whole or not at all", async () => {
  const { root } = await writeRecordedShard();
  // Only the renamed shard is left: no build directory a reader could list.
  expect(await readdir(root)).toEqual([SHARD_ID]);
  expect((await readdir(path.join(root, SHARD_ID))).toSorted()).toEqual(
    Object.values(BULK_SHARD_FILES).toSorted(),
  );
});

test("the shard carries raw separately from its ordered canonical members", async () => {
  const { source } = await writeRecordedShard();
  const { decisions } = await readBulkShard(source);
  const decision = decisions.find(({ payload }) => payload.type === "corpus");
  if (decision?.payload.type !== "corpus") {
    expect.unreachable("the shard carries a canonical payload");
  }
  const { payload, raw } = decision;
  const { kind, sha256, offset, length } = raw.member;
  expect(payload.members.map((member) => member.kind)).toEqual([
    "text",
    "sections",
    "ast",
  ]);
  for (const members of [
    payload.members.toReversed(),
    [...payload.members, { kind, sha256, offset, length }],
  ]) {
    const parsed = v.safeParse(BULK_DECISION_RECORD, {
      ...decision,
      payload: { ...payload, members },
    });
    expect(parsed.success).toBe(false);
  }
});

test("a shard whose member bytes changed is refused before any line is used", async () => {
  const { root, source } = await writeRecordedShard();
  const file = path.join(root, SHARD_ID, BULK_SHARD_FILES.MEMBERS);
  const bytes = await readFile(file);
  bytes[0] = bytes[0] === 0 ? 1 : 0;
  await writeFile(file, bytes);
  expect(String(await refusal(readBulkShard(source)))).toContain(
    "does not match its manifest",
  );
});

test("an empty raw envelope travels and decodes as the empty bytes it is", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "bulk-shard-"));
  roots.push(root);
  const shard = openBulkShard({
    runId: "test",
    shardId: SHARD_ID,
    sourceKey: "us-courtlistener",
    parserVersion: 0,
    sourceFingerprintVersion: 0,
    stellaSha: "test",
    input: { kind: "fixture", name: "empty-envelope" },
  });
  await shard.add({
    type: "quarantined",
    record: {
      contractVersion: BULK_TRANSFORM_CONTRACT_VERSION,
      sourceKey: "us-courtlistener",
      sourceDocumentId: "1",
      stage: "observe",
      reason: "PlainTextError",
      court: { type: "unknown", cause: "missing-docket" },
      message: "an empty envelope",
      raw: {
        contentType: "text/plain",
        member: { kind: "raw", bytes: new Uint8Array(0) },
      },
    },
  });
  await shard.write(root);
  const { quarantined, members } = await readBulkShard(
    async (name) => await readFile(path.join(root, SHARD_ID, name)),
  );
  const raw = quarantined[0]?.raw ?? expect.unreachable();
  expect((await bulkRawMemberBytes(members, raw.member)).byteLength).toBe(0);
});

test("a refused record keeps the cluster id its refusal read, and states none where it read none", async () => {
  const recorded = recordedClusters()[0] ?? expect.unreachable();
  const named = await planCourtListenerBulkDecision({
    sourceId: SOURCE_ID,
    record: { ...recorded, version: 0 },
  });
  expect(
    JSON.parse(new TextDecoder().decode(named.record.raw.member.bytes)),
  ).toEqual({
    ...recorded,
    version: 0,
  });
  expect(named).toMatchObject({
    type: "quarantined",
    record: { stage: "map", sourceDocumentId: recorded.cluster.id },
  });
  const unnamed = await planCourtListenerBulkDecision({
    sourceId: SOURCE_ID,
    record: {},
  });
  expect(unnamed).toMatchObject({
    type: "quarantined",
    record: { stage: "map", sourceDocumentId: null },
  });
  expect(new TextDecoder().decode(unnamed.record.raw.member.bytes)).toBe("{}");
});

test("a decision naming an id its row does not store is refused", async () => {
  const planned = await planCourtListenerBulkDecision({
    sourceId: SOURCE_ID,
    record: recordedClusters()[0] ?? expect.unreachable(),
  });
  const admitted =
    planned.type === "admitted"
      ? planned
      : expect.unreachable("the recorded cluster is admitted");
  const root = await mkdtemp(path.join(tmpdir(), "bulk-shard-"));
  roots.push(root);
  const shard = openBulkShard({
    runId: "test",
    shardId: SHARD_ID,
    sourceKey: "us-courtlistener",
    parserVersion: 0,
    sourceFingerprintVersion: 0,
    stellaSha: "test",
    input: { kind: "fixture", name: "recorded-clusters" },
  });
  const mismatched = {
    ...admitted,
    record: {
      ...admitted.record,
      sourceDocumentId: `${admitted.record.row.sourceDocumentId}0`,
    },
  };
  expect(String(await refusal(shard.add(mismatched)))).toContain(
    "names the id its row stores",
  );
  // A refused line leaves no member bytes: the shard still takes the record.
  const misnamed = {
    ...heldRecord(admitted.record.raw),
    sourceDocumentId: "01",
  };
  expect(
    await refusal(shard.add({ type: "quarantined", record: misnamed })),
  ).toBeInstanceOf(v.ValiError);
  await shard.add(admitted);
  await shard.add({
    type: "quarantined",
    record: { ...misnamed, sourceDocumentId: "1" },
  });
  await shard.write(root);
  expect(
    await readBulkShard(
      async (name) => await readFile(path.join(root, SHARD_ID, name)),
    ),
  ).toMatchObject({
    decisions: [{ sourceDocumentId: admitted.record.sourceDocumentId }],
    quarantined: [{ sourceDocumentId: "1" }],
  });
});

test("a row whose docket keys are not its reference's is refused", async () => {
  const planned = await planCourtListenerBulkDecision({
    sourceId: SOURCE_ID,
    record: recordedClusters()[0] ?? expect.unreachable(),
  });
  const admitted =
    planned.type === "admitted"
      ? planned
      : expect.unreachable("the recorded cluster is admitted");
  const shard = openBulkShard({
    runId: "test",
    shardId: SHARD_ID,
    sourceKey: "us-courtlistener",
    parserVersion: 0,
    sourceFingerprintVersion: 0,
    stellaSha: "test",
    input: { kind: "fixture", name: "recorded-clusters" },
  });
  const staleKey = {
    ...admitted,
    record: {
      ...admitted.record,
      row: {
        ...admitted.record.row,
        citationKey: `${admitted.record.row.citationKey ?? ""}x`,
      },
    },
  };
  expect(String(await refusal(shard.add(staleKey)))).toContain(
    "derived from its reference",
  );
});

test("a shard without its manifest is not read", async () => {
  const { root, source } = await writeRecordedShard();
  await rm(path.join(root, SHARD_ID, BULK_SHARD_FILES.MANIFEST));
  expect(String(await refusal(readBulkShard(source)))).toContain("ENOENT");
});

const PART_INPUT = {
  kind: "scope-extract-part",
  extract: "plane-v0.4.165-a1",
  part: "federal-1",
  manifestVersionId: "version-1",
  manifestSha256: "a".repeat(64),
  receiptSha256: "b".repeat(64),
  edition: "edition-1",
} as const;

const CLAIM = {
  contractVersion: BULK_TRANSFORM_CONTRACT_VERSION,
  runId: "run-1",
  input: PART_INPUT,
  ledger: {
    key: `${evidenceRoot({ input: PART_INPUT, runId: "run-1" })}ledger.json`,
    versionId: "test",
    sha256: "a".repeat(64),
    shardsSha256: "b".repeat(64),
  },
  holder: "task-1",
  state: "done",
  leaseMs: 1_200_000,
  seq: 3,
  nonce: "nonce-1",
} as const;

const readOutcome = (bytes: Uint8Array) => {
  try {
    readBulkPartClaim(bytes);
  } catch {
    return "refused";
  }
  return "read";
};

test("a part claim reads back as written", () => {
  expect(readBulkPartClaim(encodeBulkPartClaim(CLAIM))).toEqual(CLAIM);
});

test("bytes that are not exactly a claim are refused", () => {
  const encode = (value: unknown) =>
    new TextEncoder().encode(JSON.stringify(value));
  const { nonce: _nonce, ...unfenced } = CLAIM;
  // Valid JSON whose nonce holds one byte that is not UTF-8.
  const badByte = encode({ ...CLAIM, nonce: "nonce-~" });
  // 0x7e is "~", which appears nowhere else in the claim.
  badByte[badByte.indexOf(0x7e)] = 0xff;
  const cases = {
    claim: encode(CLAIM),
    unfenced: encode(unfenced),
    unknownState: encode({ ...CLAIM, state: "finished" }),
    extraKey: encode({ ...CLAIM, part: "federal-1" }),
    endlessLease: encode({ ...CLAIM, leaseMs: 2 ** 40 }),
    oversized: encode({ ...CLAIM, nonce: "n".repeat(5000) }),
    badByte,
    byteOrderMark: Uint8Array.of(0xef, 0xbb, 0xbf, ...encode(CLAIM)),
  };
  expect(
    Object.fromEntries(
      Object.entries(cases).map(([name, bytes]) => [name, readOutcome(bytes)]),
    ),
  ).toEqual({
    claim: "read",
    unfenced: "refused",
    unknownState: "refused",
    extraKey: "refused",
    endlessLease: "refused",
    oversized: "refused",
    badByte: "refused",
    byteOrderMark: "refused",
  });
});

test("a part loads only when its claim is done and every shard is the claim's", async () => {
  const { source } = await writeRecordedShard();
  const { manifest: written } = await readBulkShard(source);
  const shard = { ...written, runId: CLAIM.runId, input: PART_INPUT };
  const refusalOf = (
    overrides: Partial<Parameters<typeof bulkPartRefusal>[0]>,
  ) =>
    bulkPartRefusal({
      extract: PART_INPUT.extract,
      part: PART_INPUT.part,
      claim: CLAIM,
      manifests: [shard],
      ...overrides,
    });
  expect({
    loadable: refusalOf({}),
    otherKey: refusalOf({ part: "federal-2" }),
    running: refusalOf({ claim: { ...CLAIM, state: "running" } }),
    noShards: refusalOf({ manifests: [] }),
    otherRun: refusalOf({ manifests: [shard, { ...shard, runId: "run-2" }] }),
    otherInput: refusalOf({
      manifests: [{ ...shard, input: { ...PART_INPUT, edition: "edition-2" } }],
    }),
    fixture: refusalOf({ manifests: [written] }),
  }).toEqual({
    loadable: null,
    otherKey: "the claim names another extract or part than its key",
    running: "the part's claim is running, not done",
    noShards: "the part has no shards",
    otherRun: `shard ${SHARD_ID} was not written by run run-1 from the claimed input`,
    otherInput: `shard ${SHARD_ID} was not written by run run-1 from the claimed input`,
    fixture: `shard ${SHARD_ID} was not written by run run-1 from the claimed input`,
  });
});

const heldRecord = <TRaw>(raw: TRaw) =>
  ({
    contractVersion: BULK_TRANSFORM_CONTRACT_VERSION,
    sourceKey: "us-courtlistener",
    sourceDocumentId: "123",
    court: { type: "known", id: "scotus" },
    stage: "map",
    reason: "requires-assets",
    message: "image",
    raw,
  }) as const;

const partFixture = async () => {
  const root = await mkdtemp(path.join(tmpdir(), "bulk-ledger-"));
  roots.push(root);
  const { ledger: _pin, ...rest } = CLAIM;
  const claim = { ...rest, state: "running" as const };
  const shardId = `${PART_INPUT.part}-00000`;
  const shard = openBulkShard({
    input: PART_INPUT,
    runId: claim.runId,
    shardId,
    sourceKey: "us-courtlistener",
    parserVersion: 0,
    sourceFingerprintVersion: 0,
    stellaSha: "test",
  });
  const decision = await planCourtListenerBulkDecision({
    sourceId: SOURCE_ID,
    record: recordedClusters()[0] ?? expect.unreachable(),
  });
  if (decision.type !== "admitted") {
    return expect.unreachable();
  }
  await shard.add(decision);
  await shard.add({
    type: "quarantined",
    record: heldRecord(decision.record.raw),
  });
  const manifest = await shard.write(root);
  const files = new Map<string, Uint8Array>();
  const source = async (name: string) =>
    await readFile(path.join(root, shardId, name));
  const options = {
    claim,
    nonce: "next",
    extractIds: [decision.record.sourceDocumentId, "123"],
    shards: [source],
    read: async (key: string, version: string) => {
      expect(version).toBe("kept");
      return await Promise.resolve(files.get(key) ?? null);
    },
    store: async (key: string, bytes: Uint8Array) => {
      files.set(key, bytes);
      return await Promise.resolve("kept");
    },
  };
  return { options, files, manifest, source };
};

/** The bytes of a version one claim the part fixture's run replays. */
const previousClaim = (claim: Omit<typeof CLAIM, "ledger" | "state">) =>
  new TextEncoder().encode(
    JSON.stringify({
      ...claim,
      contractVersion: 1,
      state: "done",
      runId: "old",
    }),
  );

test("a completed part pins the ledger and its raw outside temporary transform output", async () => {
  const { options, files, manifest, source } = await partFixture();
  const previous = {
    ...options.claim,
    contractVersion: 1,
    state: "done",
    runId: "old",
  };
  for (const old of [
    previous,
    { ...manifest, contractVersion: 1, runId: "old" },
  ]) {
    expect(v.is(BULK_EVIDENCE, old)).toBe(true);
    expect(v.is(BULK_PART_CLAIM, old)).toBe(false);
    expect(v.is(BULK_SHARD_MANIFEST, old)).toBe(false);
    const replayOf = new TextEncoder().encode(JSON.stringify(old));
    const done = await sealBulkPart({ ...options, replayOf });
    const ledger = done.ledger ?? expect.unreachable();
    expect(done).toMatchObject({
      state: "done",
      seq: options.claim.seq + 1,
      nonce: options.nonce,
    });
    expect(ledger.shardsSha256).toBe(bulkShardDigest([manifest]));
    expect(files.size).toBe(3);
    for (const key of files.keys()) {
      expect(key.startsWith("case-law/us/left-out/")).toBe(true);
      expect(key).not.toContain("operator-output/us-case-law/transform/");
    }
    const bytes = files.get(ledger.key) ?? expect.unreachable();
    const corrupted = new TextEncoder().encode(
      JSON.stringify({ ...readBulkLedger(done, bytes), histogram: [] }),
    );
    expect(() =>
      readBulkLedger(
        { ...done, ledger: { ...ledger, sha256: sha256Hex(corrupted) } },
        corrupted,
      ),
    ).toThrow("reconcile");
    expect(sha256Hex(bytes)).toBe(ledger.sha256);
    const { members, quarantined } = await readBulkShard(source);
    const member = quarantined.at(0)?.raw.member ?? expect.unreachable();
    const key = `${evidenceRoot(done)}raw/123/${member.sha256}.zst`;
    expect(files.get(key)).toEqual(
      members.subarray(member.offset, member.offset + member.length),
    );
    expect(readBulkLedger(done, bytes)).toMatchObject({
      accepted: 1,
      leftOut: 1,
      extractCount: 2,
      histogram: [
        {
          court: "scotus",
          counts: { "requires-assets": 1, "incomplete-cluster": 0 },
        },
      ],
      rows: [
        {
          sourceDocumentId: "123",
          raw: { key, versionId: "kept", sha256: member.sha256 },
        },
      ],
    });
    expect(
      v.is(BULK_PART_CLAIM, {
        ...done,
        ledger: {
          ...ledger,
          key: "operator-output/us-case-law/transform/ledger.json",
        },
      }),
    ).toBe(false);
  }
});

test("reconciliation checks IDs, multiplicity and missing records independently of totals", async () => {
  const { options, files } = await partFixture();
  const id = options.extractIds.at(0) ?? expect.unreachable();
  for (const extractIds of [
    [id, "124"],
    [id, id],
    [id, "123", "124"],
    [id, ""],
    [id, "123", null],
    ["123"],
  ]) {
    expect(
      await refusal(sealBulkPart({ ...options, extractIds })),
    ).toBeDefined();
    expect([...files.keys()].some((key) => key.endsWith("ledger.json"))).toBe(
      false,
    );
  }
});

test("left-out records require a stage-specific reason, canonical ID and accounted court", async () => {
  const { source } = await partFixture();
  const row =
    (await readBulkShard(source)).quarantined.at(0) ?? expect.unreachable();
  expect(v.is(BULK_QUARANTINE_RECORD, row)).toBe(true);
  for (const change of [
    { raw: null },
    { stage: "plan" },
    { reason: "unexpected-error" },
    { reason: "free-text" },
    { sourceDocumentId: "" },
    { sourceDocumentId: "01" },
    // One past the publisher's key range, which the mapper reads as no id.
    { sourceDocumentId: "9223372036854775808" },
    { court: null },
    { court: { type: "unknown" } },
    { court: { type: "unknown", cause: "other" } },
  ]) {
    expect(v.is(BULK_QUARANTINE_RECORD, { ...row, ...change })).toBe(false);
  }
  expect(
    v.is(BULK_QUARANTINE_RECORD, {
      ...row,
      court: { type: "unknown", cause: "unresolved-court" },
    }),
  ).toBe(true);
});

test("a stray shard leaves no evidence", async () => {
  const { options, files } = await partFixture();
  for (const claim of [
    { ...options.claim, runId: "another" },
    { ...options.claim, input: { ...options.claim.input, edition: "other" } },
  ]) {
    expect(
      String(await refusal(sealBulkPart({ ...options, claim }))),
    ).toContain("pinned part");
    expect(files.size).toBe(0);
  }
});

test("each evidence version must return its original bytes before completion", async () => {
  const { options } = await partFixture();
  const replayOf = previousClaim(options.claim);
  for (const suffix of [".zst", "parent.json", "ledger.json"]) {
    for (const changed of [null, new Uint8Array()]) {
      const result = await refusal(
        sealBulkPart({
          ...options,
          replayOf,
          read: async (key, version) =>
            key.endsWith(suffix) ? changed : await options.read(key, version),
        }),
      );
      expect(String(result)).toContain("read-back failed");
    }
  }
});

test("the replay parent and claim kept are the ones that were checked", async () => {
  const { options, files } = await partFixture();
  // A Buffer, whose own slice shares memory with it.
  const replayOf = Buffer.from(previousClaim(options.claim));
  const checked = new Uint8Array(replayOf);
  const claim = { ...options.claim, input: { ...options.claim.input } };
  const done = await sealBulkPart({
    ...options,
    claim,
    replayOf,
    extractIds: (async function* changeInputs() {
      replayOf.fill(0);
      Object.assign(claim.input, { edition: "other" });
      yield* await Promise.resolve(options.extractIds);
    })(),
  });
  expect(replayOf).not.toEqual(Buffer.from(checked));
  expect(done.input).toEqual(options.claim.input);
  expect(files.get(`${evidenceRoot(done)}parent.json`)).toEqual(checked);
});

test("a part numbers its shards by five digits and no further", () => {
  expect(bulkShardId("federal-1", 0)).toBe("federal-1-00000");
  expect(bulkShardId("federal-1", 99_999)).toBe("federal-1-99999");
  expect(() => bulkShardId("federal-1", 100_000)).toThrow("100000 shards");
});

test(
  "what the sealer calls done is what the loader's readers accept",
  async () => {
    let sealed = 0;
    let refused = 0;
    const root = await mkdtemp(path.join(tmpdir(), "bulk-ledger-"));
    roots.push(root);
    const { options } = await partFixture();
    const sources = ["us-courtlistener", "", " "];
    const shards = new Map<string, (name: string) => Promise<Uint8Array>>();
    for (const [index, sourceKey] of sources.entries()) {
      const shardsRoot = path.join(root, String(index));
      const shardId = bulkShardId(PART_INPUT.part, 0);
      await openBulkShard({
        input: PART_INPUT,
        runId: options.claim.runId,
        shardId,
        sourceKey,
        parserVersion: 0,
        sourceFingerprintVersion: 0,
        stellaSha: "test",
      }).write(shardsRoot);
      shards.set(
        sourceKey,
        async (name) => await readFile(path.join(shardsRoot, shardId, name)),
      );
    }
    await assertProperty(
      "what the sealer calls done is what the loader's readers accept",
      fc.asyncProperty(
        fc.constantFrom(...sources),
        fc.oneof(
          fc.integer({ min: 1, max: 200 }),
          // Around the claim's wire limit, under its fixed fields' own bytes.
          fc.integer({ min: 3000, max: 3600 }),
        ),
        fc.constantFrom("n", "ž", '"'),
        fc.boolean(),
        async (sourceKey, nonceLength, letter, replayed) => {
          const files = new Map<string, Uint8Array>();
          const sealing = {
            ...options,
            nonce: letter.repeat(nonceLength),
            extractIds: [],
            shards: [shards.get(sourceKey) ?? expect.unreachable()],
            ...(replayed ? { replayOf: previousClaim(options.claim) } : {}),
            store: async (key: string, bytes: Uint8Array) => {
              files.set(key, bytes);
              return await Promise.resolve("kept");
            },
            read: async (key: string) =>
              await Promise.resolve(files.get(key) ?? null),
          };
          const outcome = await Result.tryPromise(
            async () => await sealBulkPart(sealing),
          );
          // The done claim's size: its digests and version have fixed widths.
          const wireBytes = new TextEncoder().encode(
            `${JSON.stringify({
              ...options.claim,
              nonce: sealing.nonce,
              state: "done",
              ledger: { ...CLAIM.ledger, versionId: "kept" },
            })}\n`,
          ).byteLength;
          // Nothing the readers would take is refused either.
          expect(outcome.isOk()).toBe(
            sourceKey.trim() !== "" && wireBytes <= 4096,
          );
          if (outcome.isErr()) {
            refused += 1;
            return;
          }
          sealed += 1;
          const claim = readBulkPartClaim(
            new TextEncoder().encode(`${JSON.stringify(outcome.value)}\n`),
          );
          const pin = claim.ledger ?? expect.unreachable();
          expect(
            readBulkLedger(claim, files.get(pin.key) ?? expect.unreachable()),
          ).toMatchObject({
            sourceKey,
            extractCount: 0,
          });
        },
      ),
    );
    // Both sides of the boundary were drawn.
    expect(sealed).toBeGreaterThan(0);
    expect(refused).toBeGreaterThan(0);
  },
  propertyTestTimeout(30_000),
);
