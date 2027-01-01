import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  decodeSourceRawEnvelope,
  decodeSourceRawEnvelopeObjects,
  EMPTY_AST,
  encodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  STORED_RAW_REPARSE_REJECTION,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type { SourceAdapter } from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { SHARED_TEXT_RULE_BASELINE_VERSIONS } from "@stll/case-law-ingestion-core/shared-text-rule-identity";

import { authRelationsPart } from "@/api/db/auth-schema";
import {
  caseLawDecisions,
  caseLawReplayBlocked,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import { completeReplayReceipt } from "@/api/handlers/case-law/ingestion/background-replay-store";
import {
  CASE_LAW_REPLAY_SCOPE,
  REPLAY_LISTED_PROBLEMS_PER_OUTCOME,
  REPLAY_REJECTION_POLICY,
  REPLAY_ROW_OUTCOME,
  replayCaseLawSource,
  replaySelectionPredicate,
} from "@/api/handlers/case-law/ingestion/replay";
import type { ReplayRowReport } from "@/api/handlers/case-law/ingestion/replay";
import { parseReplayArguments } from "@/api/handlers/case-law/ingestion/replay-arguments";
import type { ReplayArguments } from "@/api/handlers/case-law/ingestion/replay-arguments";
import { createSafeId } from "@/api/lib/branded-types";
import {
  absentDecisionTextFields,
  presentTextField,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { readAdmittedCaseLawPayload } from "@/api/lib/case-law/payload-read-admission";
import { zstdCompress } from "@/api/lib/compression";
import { withCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { formatCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import { encodePack } from "@/api/lib/legal-search/corpus-pack";
import {
  legacyCaseLawRawPrefix,
  RAW_SOURCE_FAMILY,
  rawSourcePayloadKey,
  sourceBinaryRef,
} from "@/api/lib/legal-search/raw-source-storage";
import { createStoredRawCliReader } from "@/api/scripts/stored-raw-cli";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";

/**
 * A replay reads the one copy of what the publisher served. A copy that is
 * no longer those bytes still parses, into a shorter text, another
 * decision's text or no headnote, so the adapter here reads as leniently as
 * one can: only the digest the key names can tell.
 */

let client: Awaited<ReturnType<typeof createTestPglite>>;
const connect = (pglite: Awaited<ReturnType<typeof createTestPglite>>) =>
  drizzle({
    client: pglite,
    relations: { ...relations, ...authRelationsPart },
  });
let db: ReturnType<typeof connect>;
let fake: FakeS3;

beforeAll(async () => {
  client = await createTestPglite();
  db = connect(client);
});

afterAll(async () => {
  await client.close();
});

beforeEach(() => {
  fake = startFakeS3();
});

afterEach(() => {
  fake.stop();
});

const CASE_NUMBER = "W247 1/26";
const DOCUMENT =
  "<risdok><p>Der Beschwerde wird stattgegeben.</p><p>Die Begründung folgt dem Erkenntnis.</p></risdok>";
const OTHER_DOCUMENT =
  "<risdok><p>W111 9/25: Die Revision wird zurückgewiesen.</p></risdok>";
const HEADNOTE = "Ein veröffentlichter Rechtssatz.";
const ATTACHMENT = "Beilage: die Tabelle der Fristen.";
const ATTACHMENT_PART = "attachment";

const encode = (text: string) => new TextEncoder().encode(text);

const neverFetches = async () =>
  await Promise.reject(
    new TypeError("a replay must never ask the publisher for anything"),
  );

const lenientAdapter: SourceAdapter = {
  key: ADAPTER_KEYS.AT_BVWG,
  documentStage: "inline",
  observeDocumentStage: async ({ fetchPage }) => await fetchPage(),
  sourceFields: { status: "declared", fields: {}, listSourceFields: () => [] },
  sourceSurfaces: { surfaces: {} },
  name: "replay payload digest stub",
  country: "AUT",
  language: "de",
  minRequestIntervalMs: 0,
  fetchPage: neverFetches,
  getTotalCount: neverFetches,
  reconciliation: {
    heldRequiresDetail: false,
    revisionOf: (payload) => payload,
    firstSlice: "1970-01-01",
    sliceOf: () => "1970-01-01",
    nextSlice: () => null,
    previousSlice: () => null,
    tipWindowDays: 1,
    listSlicePage: neverFetches,
    buildDecision: neverFetches,
  },
  reparseStoredRaw: async (stored) => {
    const text = new TextDecoder().decode(stored.raw);
    const parts = decodeSourceRawEnvelope(text) ?? {};
    const ref = decodeSourceRawEnvelopeObjects(text)[ATTACHMENT_PART];
    const attachment =
      ref === undefined ? null : await stored.readObject?.(ref.location);
    const attached = attachment?.unwrapOr(null) ?? null;
    const headnote = parts["headnote"] ?? "";
    return {
      type: "parsed",
      result: plainTextIngestionResult({
        caseNumber: stored.caseNumber,
        court: stored.court,
        country: "AUT",
        language: stored.language,
        metadata: {},
        textFields: {
          ...absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
          ...(headnote === "" ? {} : { headnote: presentTextField(headnote) }),
        },
        rawHash: `parsed:${Bun.hash(stored.raw)}:${attached?.byteLength ?? "none"}`,
        parserVersion: 1,
        fulltext: [
          (parts["document-xml"] ?? "").replaceAll(/<[^>]*>/gu, " ").trim(),
          ...(attached === null ? [] : [new TextDecoder().decode(attached)]),
        ].join("\n"),
        documentAst: EMPTY_AST,
      }),
    };
  },
};

const envelopeOf = (
  parts: { document: string; headnote: string },
  objects: Parameters<typeof encodeSourceRawEnvelope>[1],
) =>
  encode(
    encodeSourceRawEnvelope(
      {
        listing: JSON.stringify({ caseNumber: CASE_NUMBER }),
        "document-xml": parts.document,
        headnote: parts.headnote,
      },
      objects,
    ),
  );

const CORPUS_BUCKET = envBase.LEGAL_CORPUS_S3_BUCKET ?? envBase.S3_BUCKET;
const putRaw = (key: string, bytes: Uint8Array) => {
  fake.put(envBase.S3_BUCKET, key, bytes);
};

type KeyForm = "own" | "legacy" | "undigested" | "packed";

/** One decision with its envelope and attachment in the store, as written. */
const storeDecision = async (
  form: KeyForm = "own",
  sourceId = createSafeId<"caseLawSource">(),
  caseNumber = CASE_NUMBER,
) => {
  const id = createSafeId<"caseLawDecision">();
  await db
    .insert(caseLawSources)
    .values({
      id: sourceId,
      adapterKey: `replay-payload-digest-${sourceId}`,
      name: "replay payload digest fixture",
    })
    .onConflictDoNothing();
  const owner = {
    family: RAW_SOURCE_FAMILY.CASE_LAW,
    sourceId,
    documentId: id,
  } as const;
  const attachment = encode(ATTACHMENT);
  const attachmentRef = sourceBinaryRef({
    ...owner,
    bytes: attachment,
    contentType: "text/plain",
  });
  const objects = { [ATTACHMENT_PART]: attachmentRef };
  const envelope = envelopeOf(
    { document: DOCUMENT, headnote: HEADNOTE },
    objects,
  );
  const ownKey = rawSourcePayloadKey({ owner, data: envelope });
  const digest = ownKey.slice(ownKey.lastIndexOf("/") + 1);
  putRaw(attachmentRef.location, attachment);
  const storeEnvelope = async (): Promise<string> => {
    switch (form) {
      case "own":
        return ownKey;
      case "legacy":
        return `${legacyCaseLawRawPrefix(sourceId)}${digest}`;
      case "undigested":
        return `${legacyCaseLawRawPrefix(sourceId)}first-layout`;
      case "packed": {
        const pack = await encodePack({
          jurisdiction: "AUT",
          members: [
            {
              kind: "raw",
              documentId: id,
              contentHash: digest,
              bytes: zstdCompress(envelope),
            },
          ],
        });
        fake.put(CORPUS_BUCKET, pack.packKey, pack.bytes);
        return formatCorpusLocation(
          (pack.entries.at(0) ?? panic("The pack holds its member")).location,
        );
      }
      default:
        form satisfies never;
        return panic("Unhandled key form");
    }
  };
  const rawKey = await storeEnvelope();
  if (form !== "packed") {
    putRaw(rawKey, envelope);
  }
  await db.insert(caseLawDecisions).values({
    id,
    sourceId,
    caseNumber,
    court: "Bundesverwaltungsgericht",
    country: "AUT",
    language: "de",
    sourceRawS3Key: rawKey,
    sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    sourceHash: "before-the-first-replay",
    metadata: {},
  });
  return { sourceId, id, rawKey, attachmentRef, objects };
};

type StoredDecision = Awaited<ReturnType<typeof storeDecision>>;

const packKeyOf = ({ rawKey }: StoredDecision): string =>
  rawKey.slice("pack:".length, rawKey.lastIndexOf("@"));

type ReplayWalk = Pick<ReplayArguments, "bound" | "rejectionPolicy" | "scope">;

const WHOLE_SOURCE: ReplayWalk = {
  scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
  bound: { type: "all" },
  // The policy that may empty a row: a refusal here must not reach it.
  rejectionPolicy: REPLAY_REJECTION_POLICY.WITHDRAW_NO_DOCUMENT,
};

const replay = async (
  { sourceId }: StoredDecision,
  mode: "apply" | "dry-run" = "apply",
  { bound, rejectionPolicy, scope }: ReplayWalk = WHOLE_SOURCE,
) => {
  const scopedDb = createIngestionRoleScopedDb(db);
  const rows: ReplayRowReport[] = [];
  const before = fake.requests.length;
  const run = async (
    sourceLease: Parameters<typeof replayCaseLawSource>[0]["sourceLease"],
  ) =>
    await replayCaseLawSource({
      adapter: lenientAdapter,
      scopedDb,
      sourceId,
      sourceLease,
      fieldPreview: false,
      scope,
      bound,
      pageSize: 10,
      rejectionPolicy,
      readStoredRaw: createStoredRawCliReader(readAdmittedCaseLawPayload, {
        reads: "paged",
        readTombstones: async () => await Promise.resolve(new Set<string>()),
      }),
      recordRow: async (row) => {
        rows.push(row);
        await Promise.resolve();
      },
    });
  const ran =
    mode === "dry-run"
      ? await run(null)
      : await withCaseLawSourceIngestionLease({ scopedDb, sourceId }, run);
  if (ran?.type !== "ran") {
    return panic("Expected the replay to run");
  }
  const requests = fake.requests.slice(before);
  return {
    report: ran.report,
    row: rows.at(0) ?? panic("Expected the decision's row"),
    reads: requests
      .filter(({ method }) => method === "GET")
      .map(({ key }) => key),
    writes: requests.filter(
      ({ method }) => method === "PUT" || method === "COPY",
    ),
  };
};

const rowOf = async ({ id }: StoredDecision) =>
  (
    await db.select().from(caseLawDecisions).where(eq(caseLawDecisions.id, id))
  ).at(0) ?? panic("Expected the decision to remain stored");

const damages = {
  "a cut document part": ({ rawKey, objects }) => {
    putRaw(
      rawKey,
      envelopeOf(
        { document: DOCUMENT.slice(0, 50), headnote: HEADNOTE },
        objects,
      ),
    );
    return rawKey;
  },
  "another decision's document": ({ rawKey, objects }) => {
    putRaw(
      rawKey,
      envelopeOf({ document: OTHER_DOCUMENT, headnote: HEADNOTE }, objects),
    );
    return rawKey;
  },
  "an emptied headnote part": ({ rawKey, objects }) => {
    putRaw(rawKey, envelopeOf({ document: DOCUMENT, headnote: "" }, objects));
    return rawKey;
  },
  "a broken UTF-8 sequence": ({ rawKey, objects }) => {
    const bytes = envelopeOf(
      { document: DOCUMENT, headnote: HEADNOTE },
      objects,
    );
    bytes[bytes.indexOf(0xc3)] = 0xff;
    putRaw(rawKey, bytes);
    return rawKey;
  },
  "a damaged attachment": ({ attachmentRef }) => {
    putRaw(attachmentRef.location, encode(ATTACHMENT.slice(0, 10)));
    return attachmentRef.location;
  },
} as const satisfies Record<string, (stored: StoredDecision) => string>;

for (const [name, damage] of Object.entries(damages)) {
  test(`${name} is refused by name and the row keeps what it holds`, async () => {
    const stored = await storeDecision();
    expect((await replay(stored)).row.outcome).toBe(REPLAY_ROW_OUTCOME.APPLIED);
    const good = await rowOf(stored);
    expect(good.fulltext).toContain("Die Begründung folgt dem Erkenntnis.");
    expect(good.fulltext).toContain(ATTACHMENT);
    expect(good.metadata).toMatchObject({ headnote: HEADNOTE });

    const damagedKey = damage(stored);
    for (const mode of ["dry-run", "apply"] as const) {
      const { report, row, writes } = await replay(stored, mode);
      expect(row).toMatchObject({
        id: stored.id,
        outcome: REPLAY_ROW_OUTCOME.PAYLOAD_MISMATCH,
        replayedSourceRawS3Key: stored.rawKey,
        detail: expect.stringContaining(damagedKey),
      });
      expect(report.outcomes[REPLAY_ROW_OUTCOME.PAYLOAD_MISMATCH]).toBe(1);
      expect(report.problems).toEqual([row]);
      // Not a passing fault: the walk goes past the row and ends.
      expect(report.haltReason).toBeNull();
      expect(report.resumeAfter).toBe(stored.id);
      expect(writes).toEqual([]);
      expect(await rowOf(stored)).toEqual(good);
    }
  });
}

const PARSER_VERSION = 1;

/** End a row's background reservation on its report, as the runner does. */
const completeReservation = async (
  stored: StoredDecision,
  report: ReplayRowReport,
) => {
  const { parserVersion, corpusMirrorStatus } = await rowOf(stored);
  return await completeReplayReceipt({
    batch: {
      id: `reserved-${stored.id}`,
      source: {
        id: stored.sourceId,
        adapterKey: ADAPTER_KEYS.AT_BVWG,
        currentParserVersion: PARSER_VERSION,
        dailyBudget: 1,
        mode: "enrolled",
        rowsBehind: 1,
      },
      decisionId: stored.id,
      parserVersionFrom: null,
      targetParserVersion: PARSER_VERSION,
      targetSharedTextRuleEpoch: 0,
      sourceRawS3Key: stored.rawKey,
      claimReadmission: 0,
    },
    report,
    decision: {
      parserVersion,
      corpusMirrorStatus,
      sourceRawS3Key: stored.rawKey,
      closed: false,
      parsedInputCurrent: false,
      readmissionEligible: false,
    },
    recordReceipt: async (receipt) => {
      await db.insert(caseLawReplayBlocked).values(receipt);
    },
  });
};

/** The source's rows the background replay would still choose by itself. */
const backgroundChoice = async ({ sourceId }: StoredDecision) =>
  await db.transaction(async (tx) => {
    const rows = await tx
      .select({ id: caseLawDecisions.id })
      .from(caseLawDecisions)
      .where(
        and(
          eq(caseLawDecisions.sourceId, sourceId),
          replaySelectionPredicate(
            {
              type: "background",
              currentParserVersion: PARSER_VERSION,
              targetSharedTextRuleVersions: SHARED_TEXT_RULE_BASELINE_VERSIONS,
              mode: "enrolled",
            },
            tx,
          ),
        ),
      );
    return rows.map(({ id }) => id);
  });

test("a refused row ends its background reservation, countable apart from a parser's refusal", async () => {
  const stored = await storeDecision();
  const parserRefused = await storeDecision(
    "own",
    stored.sourceId,
    "W247 2/26",
  );
  damages["a cut document part"](stored);
  const { row } = await replay(stored, "dry-run");
  const reason = STORED_RAW_REPARSE_REJECTION.RAW_FIDELITY_LOST;
  for (const completion of [
    await completeReservation(stored, row),
    await completeReservation(parserRefused, {
      id: parserRefused.id,
      caseNumber: "W247 2/26",
      language: "de",
      replayedSourceRawS3Key: parserRefused.rawKey,
      outcome: REPLAY_ROW_OUTCOME.REJECTED,
      rejection: reason,
    }),
  ]) {
    expect(completion.type).toBe("terminal");
  }

  // Both stand under one reason; the text's first word is the run report's
  // own name for the mismatch, and only its receipt starts with it.
  const firstWord = sql<string>`split_part(${caseLawReplayBlocked.detail}, ':', 1)`;
  const receiptsOfSource = eq(caseLawReplayBlocked.sourceId, stored.sourceId);
  expect(
    await db
      .select({
        reason: caseLawReplayBlocked.reason,
        receipts: sql<number>`count(*)::int`,
      })
      .from(caseLawReplayBlocked)
      .where(receiptsOfSource)
      .groupBy(caseLawReplayBlocked.reason),
  ).toEqual([{ reason, receipts: 2 }]);
  expect(
    await db
      .select({
        decisionId: caseLawReplayBlocked.decisionId,
        outcome: caseLawReplayBlocked.outcome,
        detail: caseLawReplayBlocked.detail,
        sourceRawS3Key: caseLawReplayBlocked.sourceRawS3Key,
      })
      .from(caseLawReplayBlocked)
      .where(
        and(
          receiptsOfSource,
          eq(firstWord, REPLAY_ROW_OUTCOME.PAYLOAD_MISMATCH),
        ),
      ),
  ).toEqual([
    {
      decisionId: stored.id,
      outcome: "rejected",
      detail: expect.stringContaining(stored.rawKey),
      sourceRawS3Key: stored.rawKey,
    },
  ]);
});

test("naming a refused decision replays it once its stored copy is repaired", async () => {
  const stored = await storeDecision();
  const untouched = await storeDecision("own", stored.sourceId, "W247 2/26");
  const intact =
    fake.objects.get(`${envBase.S3_BUCKET}/${stored.rawKey}`)?.bytes ??
    panic("Expected the stored payload");
  damages["a cut document part"](stored);
  expect((await backgroundChoice(stored)).toSorted()).toEqual(
    [stored.id, untouched.id].toSorted(),
  );

  const named = parseReplayArguments([
    "--adapter",
    ADAPTER_KEYS.AT_BVWG,
    "--decision",
    stored.id,
    "--apply",
  ]).unwrap();
  expect(named.apply).toBe(true);
  const refused = await replay(stored, "apply", named);
  expect(refused.row.outcome).toBe(REPLAY_ROW_OUTCOME.PAYLOAD_MISMATCH);
  await completeReservation(stored, refused.row);
  expect(await backgroundChoice(stored)).toEqual([untouched.id]);

  // The copy is good again under the key it always had. The background
  // replay still passes it by; the named run reads it.
  putRaw(stored.rawKey, intact);
  expect(await backgroundChoice(stored)).toEqual([untouched.id]);
  const repaired = await replay(stored, "apply", named);
  expect(repaired.report.visited).toBe(1);
  expect(repaired.row).toMatchObject({
    id: stored.id,
    outcome: REPLAY_ROW_OUTCOME.APPLIED,
  });
  const written = await rowOf(stored);
  expect(written.fulltext).toContain("Die Begründung folgt dem Erkenntnis.");
  expect(written.parserVersion).toBe(PARSER_VERSION);
  expect((await rowOf(untouched)).fulltext).toBeNull();
});

test("every mismatched row is counted and named with its key, past the listing cap", async () => {
  const first = await storeDecision();
  const stored = [first];
  for (let row = 0; row < REPLAY_LISTED_PROBLEMS_PER_OUTCOME; row += 1) {
    stored.push(
      await storeDecision("own", first.sourceId, `W247 ${row + 2}/26`),
    );
  }
  const good = [];
  for (const decision of stored) {
    damages["a cut document part"](decision);
    good.push(await rowOf(decision));
  }
  for (const mode of ["dry-run", "apply"] as const) {
    const { report, writes } = await replay(first, mode);
    expect(report.visited).toBe(stored.length);
    expect(report.outcomes[REPLAY_ROW_OUTCOME.PAYLOAD_MISMATCH]).toBe(
      stored.length,
    );
    expect(report.omittedProblems).toBe(0);
    const named = new Map(
      report.problems.map(({ id, detail }) => [id, detail] as const),
    );
    expect(named.size).toBe(stored.length);
    for (const { id, rawKey } of stored) {
      expect(named.get(id)).toContain(rawKey);
    }
    expect(writes).toEqual([]);
    for (const [index, decision] of stored.entries()) {
      expect(await rowOf(decision)).toEqual(
        good[index] ?? panic("Expected the row as stored"),
      );
    }
  }
});

test("a pack member that is not the bytes its address names is refused by name", async () => {
  const stored = await storeDecision("packed");
  const good = await rowOf(stored);
  const packKey = packKeyOf(stored);
  const pack =
    fake.objects.get(`${CORPUS_BUCKET}/${packKey}`) ??
    panic("Expected the stored pack");
  fake.put(CORPUS_BUCKET, packKey, pack.bytes.toReversed());
  const { report, row, writes } = await replay(stored);
  expect(row.outcome).toBe(REPLAY_ROW_OUTCOME.PAYLOAD_MISMATCH);
  expect(report.haltReason).toBeNull();
  expect(writes).toEqual([]);
  expect(await rowOf(stored)).toEqual(good);
});

test.each([
  { form: "own", unnamed: { packed: 0, other: 0 } },
  { form: "legacy", unnamed: { packed: 0, other: 0 } },
  { form: "undigested", unnamed: { packed: 0, other: 1 } },
  { form: "packed", unnamed: { packed: 1, other: 0 } },
] as const)(
  "an intact $form row replays as before, each object read once",
  async ({ form, unnamed }) => {
    const stored = await storeDecision(form);
    for (const mode of ["dry-run", "apply"] as const) {
      const outcome =
        mode === "apply"
          ? REPLAY_ROW_OUTCOME.APPLIED
          : REPLAY_ROW_OUTCOME.WOULD_APPLY;
      const { report, row, reads } = await replay(stored, mode);
      const { unnamedPayloads, ...rest } = report;
      expect(rest).toMatchObject({
        visited: 1,
        problems: [],
        omittedProblems: 0,
        resumeAfter: stored.id,
        haltReason: null,
      });
      expect(
        Object.entries(rest.outcomes).filter(([, count]) => count > 0),
      ).toEqual([[outcome, 1]]);
      expect(row.detail).toBeUndefined();
      // A pack member is one range of its pack, the attachment its own object.
      expect(reads).toEqual([
        form === "packed" ? packKeyOf(stored) : stored.rawKey,
        stored.attachmentRef.location,
      ]);
      expect(unnamedPayloads).toEqual(unnamed);
    }
    const written = await rowOf(stored);
    expect(written.fulltext).toContain("Die Begründung folgt dem Erkenntnis.");
    expect(written.fulltext).toContain(ATTACHMENT);
  },
);
