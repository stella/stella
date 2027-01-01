import { panic, Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import {
  ADAPTER_KEYS,
  IMPORT_SOURCE_KEYS,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import { encodeSourceRawEnvelope } from "@stll/case-law-ingestion-core/source-raw-envelope";
import { defaultConfig, type VerdictKind } from "@stll/db-load-gate/health";
import { type DocumentAst, hasUsableAst } from "@stll/legal-ast/document-ast";
import { rejectionOf } from "@stll/property-testing/rejection";
import { sha256Hex } from "@stll/sha256/bun";

import { authRelationsPart } from "@/api/db/auth-schema";
import {
  CASE_LAW_DECISION_ALIAS_PAIR_KIND,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawHeldDecisionAttachments,
  caseLawIngestionFailureEvidence,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import {
  checkPortalDocument,
  type PortalDocumentReaders,
} from "@/api/handlers/case-law/ingestion/portal-document-check";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { runExclusiveCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { canonicalDecisionIdSql } from "@/api/lib/case-law/decision-alias";
import { readHeldDecisionAttachmentCensus } from "@/api/lib/case-law/held-decision-attachment-census";
import type { PortalDocument } from "@/api/lib/case-law/portal-document";
import { redistributableCaseLawSourceFor } from "@/api/lib/case-law/redistribution-sql";
import { portalHoldsEcli } from "@/api/lib/case-law/sk-court-index-held";
import { SK_COURT_INDEX_DESCRIPTORS } from "@/api/lib/case-law/sk-court-index-sources";
import { heldDecisionAttachmentForAdapter } from "@/api/lib/legal-search/held-decision-attachment";
import { HELD_DECISION_REVIEW } from "@/api/lib/legal-search/held-decision-attachment-values";
import { SK_DOCUMENT_RAW_PART } from "@/api/lib/legal-search/sk-document-raw";
import {
  applyRepublishedDecisionBatch,
  reverseRepublishedDecisionBatch,
  selectRepublishedDecisionCandidates,
} from "@/api/scripts/link-republished-decisions-plan";
import {
  linkSupersededIndexDecisions,
  planSupersededIndexDecisions,
  selectSupersededIndexDecisions,
} from "@/api/scripts/link-superseded-index-decisions-plan";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";
import { DAMAGED_PAYLOADS } from "@/api/tests/helpers/damaged-payload";
import {
  buildSkNssSentences,
  builtSkNssIndexDecision,
  skNssIndexEntry,
  skNssIndexPdf,
} from "@/api/tests/helpers/sk-nss-index-fixture";
import {
  testTransaction,
  transactionScopedDb,
} from "@/api/tests/helpers/test-transaction";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

const ECLI = "ECLI:SK:NSSSR:2024:9600000001.1";
const CONTENT = "checked-content";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let order = 0;
let portalSource: SafeId<"caseLawSource">;
let indexSource: SafeId<"caseLawSource">;
let sentenceSource: SafeId<"caseLawSource">;

// timeout: booting the full PGlite schema can exceed the default hook budget.
beforeAll(
  async () => {
    client = await createTestPglite();
    db = drizzle({
      client,
      relations: { ...relations, ...authRelationsPart },
    });
  },
  { timeout: 120_000 },
);
afterAll(async () => await client.close());

beforeEach(async () => {
  await db.execute(
    sql`TRUNCATE TABLE case_law_sources, case_law_decisions CASCADE`,
  );
  portalSource = createSafeId<"caseLawSource">();
  indexSource = createSafeId<"caseLawSource">();
  sentenceSource = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values([
    { id: portalSource, adapterKey: ADAPTER_KEYS.SK_COURTS, name: "Portal" },
    {
      id: indexSource,
      adapterKey: IMPORT_SOURCE_KEYS.SK_NSS_INDEX,
      name: "Index",
    },
    {
      id: sentenceSource,
      adapterKey: IMPORT_SOURCE_KEYS.SK_NSS_SENTENCES,
      name: "Sentences",
    },
  ]);
});

const store = async (
  sourceId: SafeId<"caseLawSource">,
  {
    ecli,
    contentHash = CONTENT,
  }: { ecli: string | null; contentHash?: string },
) => {
  const id = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    id,
    sourceId,
    sourceDocumentId: id,
    country: "SVK",
    language: "sk",
    court: "Najvyšší správny súd SR",
    caseNumber: "7Ssk/1/2024",
    docketFamilyKey: "7ssk:1:2024",
    decisionDate: "2024-02-29",
    decisionType: "Rozsudok",
    ecli,
    contentHash,
  });
  await db
    .insert(caseLawDecisionSourceIdentities)
    .values({ sourceId, sourceDocumentId: id, decisionId: id });
  return id;
};

const pairOf = (
  indexId: SafeId<"caseLawDecision">,
  portalId: SafeId<"caseLawDecision">,
) => ({ canonical: { id: portalId }, duplicate: { id: indexId } });

const link = async (
  indexId: SafeId<"caseLawDecision">,
  portalId: SafeId<"caseLawDecision">,
  checked = CONTENT,
) =>
  await runExclusiveCitationGraphTransaction(
    db.transaction.bind(db),
    async (tx) =>
      await applyRepublishedDecisionBatch(
        tx,
        {
          type: "publisher-copy",
          checkedContentHash: new Map([[portalId, checked]]),
        },
        [pairOf(indexId, portalId)],
        async () => await Promise.resolve(),
      ),
  );

const liveIds = async () =>
  (
    await db
      .select({ id: caseLawDecisions.id })
      .from(caseLawDecisions)
      .where(sql`${caseLawDecisions.retiredAt} IS NULL`)
  ).map(({ id }) => id);

const answeringId = async (id: SafeId<"caseLawDecision">) =>
  (
    await db
      .select({ id: canonicalDecisionIdSql(caseLawDecisions.id) })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, id))
  ).at(0)?.id;

test("the copy retires under the portal's row, and its identity moves with it", async () => {
  const copy = await store(indexSource, { ecli: ECLI });
  const portal = await store(portalSource, { ecli: ECLI });
  expect((await liveIds()).toSorted()).toEqual([copy, portal].toSorted());

  expect(await link(copy, portal)).toEqual([
    { type: "linked", retiredId: copy },
  ]);
  expect(await liveIds()).toEqual([portal]);
  expect(await answeringId(copy)).toBe(portal);
  expect(
    await db
      .select({ decisionId: caseLawDecisionSourceIdentities.decisionId })
      .from(caseLawDecisionSourceIdentities)
      .where(eq(caseLawDecisionSourceIdentities.sourceDocumentId, copy)),
  ).toEqual([{ decisionId: portal }]);

  // A second worker's batch changes nothing.
  expect(await link(copy, portal)).toEqual([
    { type: "separate_already_retired", retiredId: copy },
  ]);
  expect(await liveIds()).toEqual([portal]);

  await runExclusiveCitationGraphTransaction(
    db.transaction.bind(db),
    async (tx) =>
      await reverseRepublishedDecisionBatch(
        tx,
        CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
        { type: "pairs", pairs: [pairOf(copy, portal)] },
        async () => await Promise.resolve(),
      ),
  );
  expect((await liveIds()).toSorted()).toEqual([copy, portal].toSorted());
});

test("linking follows the load governor page by page, and a stopped run is finished by the next", async () => {
  const stored: { copy: string; pair: ReturnType<typeof pairOf> }[] = [];
  for (const number of [1, 2, 3]) {
    const ecli = `ECLI:SK:NSSSR:2024:960000000${String(number)}.1`;
    // db-await-in-loop: three fixture pairs, in the order they are linked
    const copy = await store(indexSource, { ecli });
    const portal = await store(portalSource, { ecli });
    stored.push({ copy, pair: pairOf(copy, portal) });
  }
  const run = async (verdict: () => VerdictKind, laneIsFree = true) => {
    let now = 1_000_000;
    const linked: string[][] = [];
    const end = await linkSupersededIndexDecisions({
      pairs: stored.map(({ pair }) => pair),
      checkedContentHash: new Map(
        stored.map(({ pair }) => [pair.canonical.id, CONTENT]),
      ),
      pageSize: 1,
      underLane: async (work) =>
        laneIsFree
          ? {
              type: "ran",
              value: await work(
                async (page) =>
                  await db.transaction(
                    async (tx) => await page(testTransaction(tx)),
                  ),
              ),
            }
          : { type: "busy" },
      synchronize: async () => await Promise.resolve(),
      governor: {
        readVerdict: async () =>
          await Promise.resolve({ kind: verdict(), signals: [] }),
        config: { ...defaultConfig, busyWindows: [] },
        clock: () => now,
        sleep: async (milliseconds) => {
          now += milliseconds;
          await Promise.resolve();
        },
      },
      signal: new AbortController().signal,
      onHold: () => undefined,
      onLinked: (outcomes) => {
        linked.push(outcomes.map(({ type }) => type));
      },
    });
    return { end, linked };
  };
  let asked = 0;
  expect(
    await run(() => {
      asked += 1;
      // Asked before the lane and again in it: one page is linked.
      return asked <= 2 ? "normal" : "stop";
    }),
  ).toEqual({
    end: { type: "stopped", stop: "governor", left: 2 },
    linked: [["linked"]],
  });
  expect(await run(() => "normal", false)).toEqual({
    end: { type: "stopped", stop: "lane-busy", left: 3 },
    linked: [],
  });
  expect(await liveIds()).toHaveLength(5);
  asked = 0;
  expect(
    await run(() => {
      asked += 1;
      return asked === 2 ? "unknown" : "normal";
    }),
  ).toEqual({
    end: { type: "complete" },
    linked: [["separate_already_retired"], ["linked"], ["linked"]],
  });
  // A page held inside the lane gives it back and is asked about again.
  expect(asked).toBe(8);
  expect((await liveIds()).toSorted()).toEqual(
    stored.map(({ pair }) => pair.canonical.id).toSorted(),
  );
});

test("a copy stays when the portal's text is not the one that was checked", async () => {
  const copy = await store(indexSource, { ecli: ECLI });
  const portal = await store(portalSource, { ecli: ECLI });
  expect(await link(copy, portal, "another-content")).toEqual([
    { type: "skipped_changed", retiredId: copy },
  ]);
  expect((await liveIds()).toSorted()).toEqual([copy, portal].toSorted());
});

test.each([
  ["another counter", "ECLI:SK:NSSSR:2024:9600000001.2"],
  ["no ECLI", null],
] as const)(
  "a portal row with %s is reported and never retires the copy",
  async (_name, ecli) => {
    const copy = await store(indexSource, { ecli: ECLI });
    const portal = await store(portalSource, { ecli });
    const report = await planSupersededIndexDecisions(
      transactionScopedDb(db),
      10,
      () => panic("A pair that is only reported is not compared"),
    );
    expect(report.pairs).toEqual([]);
    expect(report.kept).toEqual([
      { indexId: copy, portalIds: [portal], reason: "ecli-differs" },
    ]);
    // Named anyway, neither the copy's kind nor the general one links it.
    await link(copy, portal);
    expect((await liveIds()).toSorted()).toEqual([copy, portal].toSorted());
    expect(await selectRepublishedDecisionCandidates(db, 10)).toEqual([]);
  },
);

test("two live portal decisions of one ECLI are reported", async () => {
  const copy = await store(indexSource, { ecli: ECLI });
  const first = await store(portalSource, { ecli: ECLI });
  const second = await store(portalSource, { ecli: ECLI });
  const page = await transactionScopedDb(db)(
    async (tx) =>
      await selectSupersededIndexDecisions(tx, { after: null, pageSize: 10 }),
  );
  expect(page.decisions).toEqual([
    {
      type: "several-portal-decisions",
      indexId: copy,
      portalIds: [first, second].toSorted(),
    },
  ]);
  await link(copy, first);
  expect(await liveIds()).toContain(copy);
});

test("only a pair whose portal text passed the check is linkable", async () => {
  const copy = await store(indexSource, { ecli: ECLI });
  const portal = await store(portalSource, { ecli: ECLI });
  const planWith = async (status: "ready" | "waiting-for-text") =>
    await planSupersededIndexDecisions(
      transactionScopedDb(db),
      10,
      async () =>
        await Promise.resolve(
          status === "ready" ? { status, contentHash: CONTENT } : { status },
        ),
    );
  const waiting = await planWith("waiting-for-text");
  expect(waiting.pairs).toEqual([]);
  expect(waiting.kept.map(({ reason }) => reason)).toEqual([
    "waiting-for-text",
  ]);
  const ready = await planWith("ready");
  expect(ready.pairs).toEqual([pairOf(copy, portal)]);
  expect([...ready.checkedContentHash]).toEqual([[portal, CONTENT]]);
});

/** A portal row's stored text, beside the PDF its envelope names. */
const storedReaders = (
  pdf: Uint8Array,
  value: DocumentAst,
): PortalDocumentReaders => {
  const envelope = encodeSourceRawEnvelope(
    { legacy: "{}" },
    {
      [SK_DOCUMENT_RAW_PART]: {
        location: "raw/document",
        sha256: sha256Hex(pdf),
        byteLength: pdf.byteLength,
        contentType: "application/pdf",
      },
    },
  );
  return {
    readStoredRaw: async (_owner, key) =>
      await Promise.resolve(
        Result.ok(
          key === "raw/document" ? pdf : new TextEncoder().encode(envelope),
        ),
      ),
    readTree: async () => await Promise.resolve({ type: "read", value }),
  };
};

test("the stored portal text is compared with the PDF stored beside it", async () => {
  const { documentAst } = await builtSkNssIndexDecision();
  const tree = hasUsableAst(documentAst) ? documentAst : panic("No text built");
  const pdf = skNssIndexPdf();
  const portal = await store(portalSource, { ecli: ECLI });
  await store(indexSource, { ecli: ECLI });
  const page = await transactionScopedDb(db)(
    async (tx) =>
      await selectSupersededIndexDecisions(tx, { after: null, pageSize: 10 }),
  );
  const [only] = page.decisions;
  const document =
    only?.type === "same-ecli" ? only.portal : panic("The pair must match");
  expect(document.id).toBe(portal);
  const statusFor = async (
    overrides: Partial<PortalDocument>,
    blocks = tree.blocks,
  ) =>
    (
      await checkPortalDocument(
        { ...document, sourceRawS3Key: "raw/envelope", ...overrides },
        transactionScopedDb(db),
        storedReaders(pdf, { ...tree, blocks }),
      )
    ).status;
  expect(await statusFor({})).toBe("ready");
  expect(await statusFor({}, tree.blocks.slice(0, 2))).toBe("failed");
  expect(await statusFor({ contentHash: null })).toBe("waiting-for-text");
  expect(await statusFor({ sourceRawS3Key: null })).toBe("waiting-for-text");
  expect(
    await statusFor({ textWithdrawnAt: new Date("2026-12-22T00:00:00Z") }),
  ).toBe("text-withdrawn");
});

test("a stored PDF that does not open leaves its own pair alone, and the next one is planned", async () => {
  const { documentAst } = await builtSkNssIndexDecision();
  const tree = hasUsableAst(documentAst) ? documentAst : panic("No text built");
  const damagedEcli = "ECLI:SK:NSSSR:2024:9600000002.1";
  const damagedCopy = await store(indexSource, { ecli: damagedEcli });
  const damagedPortal = await store(portalSource, { ecli: damagedEcli });
  const copy = await store(indexSource, { ecli: ECLI });
  const portal = await store(portalSource, { ecli: ECLI });
  const checked: string[] = [];
  const report = await planSupersededIndexDecisions(
    transactionScopedDb(db),
    10,
    async (document) => {
      checked.push(document.id);
      const pdf = skNssIndexPdf();
      return await checkPortalDocument(
        { ...document, sourceRawS3Key: "raw/envelope" },
        transactionScopedDb(db),
        storedReaders(
          document.id === damagedPortal ? pdf.slice(0, 40) : pdf,
          tree,
        ),
      );
    },
  );
  expect(checked).toEqual([damagedPortal, portal]);
  expect(report.pairs).toEqual([pairOf(copy, portal)]);
  expect(report.kept).toEqual([
    {
      indexId: damagedCopy,
      portalIds: [damagedPortal],
      reason: "unreadable: UnreadableCourtPdfError",
    },
  ]);
});

test.each(
  (["payload", "document"] as const).flatMap((damaged) =>
    DAMAGED_PAYLOADS.map(({ form, damage }) => ({ damaged, form, damage })),
  ),
)(
  "a portal row whose stored $damaged is $form is named and holds back its own pair",
  async ({ damaged, damage }) => {
    const { documentAst } = await builtSkNssIndexDecision();
    const tree = hasUsableAst(documentAst)
      ? documentAst
      : panic("No text built");
    await store(indexSource, { ecli: ECLI });
    await store(portalSource, { ecli: ECLI });
    const pdf = skNssIndexPdf();
    const pdfKey = `case-law/raw/source/documents/row/files/${sha256Hex(pdf)}`;
    const envelope = new TextEncoder().encode(
      encodeSourceRawEnvelope(
        { legacy: "{}" },
        {
          [SK_DOCUMENT_RAW_PART]: {
            location: pdfKey,
            sha256: sha256Hex(pdf),
            byteLength: pdf.byteLength,
            contentType: "application/pdf",
          },
        },
      ),
    );
    const envelopeKey = `case-law/raw/source/documents/row/payloads/${sha256Hex(envelope)}`;
    const damagedKey = damaged === "payload" ? envelopeKey : pdfKey;
    const reads: string[] = [];
    const report = await planSupersededIndexDecisions(
      transactionScopedDb(db),
      10,
      async (document) =>
        await checkPortalDocument(
          { ...document, sourceRawS3Key: envelopeKey },
          transactionScopedDb(db),
          {
            readStoredRaw: async (_owner, key) => {
              reads.push(key);
              const intact = key === pdfKey ? pdf : envelope;
              return await Promise.resolve(
                Result.ok(key === damagedKey ? damage(intact) : intact),
              );
            },
            readTree: async () =>
              await Promise.resolve({ type: "read", value: tree }),
          },
        ),
    );
    expect(report.pairs).toEqual([]);
    expect(report.kept.map(({ reason }) => reason)).toEqual([
      expect.stringContaining(damagedKey),
    ]);
    expect(reads.filter((key) => key === damagedKey)).toHaveLength(1);
  },
);

test("the load asks whether the portal holds the complete ECLI now", async () => {
  const holds = async () =>
    await transactionScopedDb(db)(
      async (tx) => await portalHoldsEcli(tx, ECLI),
    );
  await store(indexSource, { ecli: ECLI });
  await store(portalSource, { ecli: "ECLI:SK:NSSSR:2024:9600000001.2" });
  expect(await holds()).toBe(false);
  await store(portalSource, { ecli: ECLI });
  expect(await holds()).toBe(true);
});

const corpus = {
  mode: "off",
  transfer: {
    layout: "packs",
    writeObjects: refuseObjectWrites,
    putPacks: () => panic("The fixture must not transfer corpus packs"),
  },
} satisfies CaseLawCorpusDependencies;

const ingestSentences = async (input: IngestionResult) => {
  order += 1;
  return (
    await processDecision({
      input,
      sourceId: sentenceSource,
      scopedDb: createIngestionRoleScopedDb(db),
      observedAt: new Date(Date.UTC(2026, 11, 22, 10, 0, order)),
      observationOrder: BigInt(order),
      corpus,
      heldDecisionPayloadWriter: async () =>
        await Promise.resolve(Result.ok("raw/sentences")),
    })
  ).unwrap();
};

const attachedHosts = async () =>
  (
    await db
      .select({ host: caseLawHeldDecisionAttachments.hostDecisionId })
      .from(caseLawHeldDecisionAttachments)
      .where(eq(caseLawHeldDecisionAttachments.sourceId, sentenceSource))
  ).map(({ host }) => host);

const sentenceRows = async () =>
  await db
    .select({ id: caseLawDecisions.id })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.sourceId, sentenceSource));

test("sentences wait for their decision, then follow it to the portal's row", async () => {
  const sentences = buildSkNssSentences(skNssIndexEntry());
  const [{ text } = panic("The record must state a sentence")] =
    skNssIndexEntry().record.legalSentences;

  await ingestSentences(sentences);
  expect(await sentenceRows()).toEqual([]);
  expect(await attachedHosts()).toEqual([]);
  const parked = async () =>
    await db
      .select({ errorType: caseLawIngestionFailureEvidence.errorType })
      .from(caseLawIngestionFailureEvidence)
      .where(eq(caseLawIngestionFailureEvidence.sourceId, sentenceSource));
  expect(await parked()).toEqual([{ errorType: "held-unmatched" }]);

  const copy = await store(indexSource, { ecli: ECLI });
  await ingestSentences(sentences);
  expect(await sentenceRows()).toEqual([]);
  expect(await attachedHosts()).toEqual([copy]);
  expect(await parked()).toEqual([]);

  // The decision itself states no sentence: not in its metadata or text.
  const [decision] = await db
    .select()
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.id, copy));
  expect(
    JSON.stringify(decision, (_key, value: unknown) =>
      typeof value === "bigint" ? String(value) : value,
    ),
  ).not.toContain(text);

  const portal = await store(portalSource, { ecli: ECLI });
  await link(copy, portal);
  const answering = await Promise.all(
    (await attachedHosts()).map(async (host) =>
      host === null ? null : await answeringId(host),
    ),
  );
  expect(answering).toEqual([portal]);
  await ingestSentences(sentences);
  expect(await attachedHosts()).toEqual([portal]);
});

test("a decision of the same file never receives another decision's sentences", async () => {
  await store(portalSource, { ecli: "ECLI:SK:NSSSR:2024:9600000001.2" });
  await ingestSentences(buildSkNssSentences(skNssIndexEntry()));
  expect(await attachedHosts()).toEqual([]);
  expect(await sentenceRows()).toEqual([]);
});

test("the census counts a record that waited and is now in review once", async () => {
  const sentences = buildSkNssSentences(skNssIndexEntry());
  const census = async () => {
    const [entry] = await db.transaction(
      async (tx) =>
        await readHeldDecisionAttachmentCensus(testTransaction(tx), [
          [
            IMPORT_SOURCE_KEYS.SK_NSS_SENTENCES,
            heldDecisionAttachmentForAdapter(
              IMPORT_SOURCE_KEYS.SK_NSS_SENTENCES,
            ) ?? panic("The sentence source must declare its attachment"),
          ],
        ]),
    );
    return {
      unmatched: entry?.unmatched.count,
      severalHeld: entry?.review[HELD_DECISION_REVIEW.SEVERAL_HELD].count,
    };
  };
  await ingestSentences(sentences);
  expect(await census()).toEqual({ unmatched: 1, severalHeld: 0 });

  await store(portalSource, { ecli: ECLI });
  await store(portalSource, { ecli: ECLI });
  await ingestSentences(sentences);
  expect(await attachedHosts()).toEqual([null]);
  expect(await census()).toEqual({ unmatched: 0, severalHeld: 1 });
});

test("the portal's own decision keeps the sentences when it arrived first", async () => {
  const portal = await store(portalSource, { ecli: ECLI });
  await ingestSentences(buildSkNssSentences(skNssIndexEntry()));
  expect(await attachedHosts()).toEqual([portal]);
  expect(
    await db
      .select({ id: caseLawDecisions.id })
      .from(caseLawDecisions)
      .where(inArray(caseLawDecisions.sourceId, [indexSource, sentenceSource])),
  ).toEqual([]);
});

test("the public reader has no way to the stored records themselves", async () => {
  await store(indexSource, { ecli: ECLI });
  await ingestSentences(buildSkNssSentences(skNssIndexEntry()));
  expect(await attachedHosts()).toHaveLength(1);
  const refused = await rejectionOf(
    withPublicLawReaderRole(
      db,
      async (tx) =>
        await tx
          .select({ metadata: caseLawHeldDecisionAttachments.metadata })
          .from(caseLawHeldDecisionAttachments),
    ),
  );
  expect(Bun.inspect(refused, { depth: 4 })).toContain("permission denied");
});

test("only a source whose terms allow redistribution is served", async () => {
  await store(indexSource, { ecli: ECLI });
  const servedUnder = async (allowsRedistribution: boolean) => {
    await db
      .update(caseLawSources)
      .set({
        descriptor: {
          ...SK_COURT_INDEX_DESCRIPTORS[IMPORT_SOURCE_KEYS.SK_NSS_INDEX],
          allowsRedistribution,
        },
      })
      .where(eq(caseLawSources.id, indexSource));
    return await db
      .select({ ecli: caseLawDecisions.ecli })
      .from(caseLawDecisions)
      .innerJoin(
        caseLawSources,
        eq(caseLawSources.id, caseLawDecisions.sourceId),
      )
      .where(redistributableCaseLawSourceFor(caseLawSources.descriptor));
  };
  expect(await servedUnder(true)).toEqual([{ ecli: ECLI }]);
  expect(await servedUnder(false)).toEqual([]);
});
