import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as v from "valibot";

import {
  courtListenerRawHash,
  encodeCourtListenerRaw,
} from "@/api/handlers/case-law/ingestion/adapters/courtlistener/raw";
import { recordedClusters } from "@/api/handlers/case-law/ingestion/adapters/courtlistener/test-records";
import {
  BULK_DECISION_RECORD,
  BULK_SHARD_FILES,
  BULK_TRANSFORM_CONTRACT_VERSION,
  bulkPartRefusal,
} from "@/api/handlers/case-law/ingestion/bulk-transform/contract";
import { planCourtListenerBulkDecision } from "@/api/handlers/case-law/ingestion/bulk-transform/courtlistener";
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
    return;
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
      reason: "Example",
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

test("a refused record keeps the cluster id its refusal read", async () => {
  const recorded = recordedClusters()[0] ?? expect.unreachable();
  const named = await planCourtListenerBulkDecision({
    sourceId: SOURCE_ID,
    record: { ...recorded, version: 0 },
  });
  const unnamed = await planCourtListenerBulkDecision({
    sourceId: SOURCE_ID,
    record: {},
  });
  expect(
    [named, unnamed].map((planned) =>
      planned.type === "quarantined"
        ? [planned.record.stage, planned.record.sourceDocumentId]
        : expect.unreachable("the record is refused"),
    ),
  ).toEqual([
    ["map", recorded.cluster.id],
    ["map", null],
  ]);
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
