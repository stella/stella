import { panic, Result } from "better-result";
import { expect, mock, spyOn, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  encodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
  StoredRawReadError,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { getPublisherRequestGate } from "@stll/case-law-ingestion-core/publisher-request-gate-hook";
import { TimeoutError } from "@stll/concurrency/with-timeout";
import { rejectionOf } from "@stll/property-testing/rejection";
import { sha256Hex } from "@stll/sha256/bun";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawCitations,
  caseLawDecisions,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import { decisionRecordQuery } from "@/api/handlers/case-law/decisions/get";
import { euCompletionDecisionNotWithdrawn } from "@/api/handlers/case-law/ingestion/eu-completion-store";
import { FORMEX_ARCHIVE_PREFIX } from "@/api/handlers/case-law/ingestion/parsers/eu-ecj-formex-parts";
import { processRecoveredDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import { createSafeId } from "@/api/lib/branded-types";
import { withCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { claimDocumentFetch } from "@/api/lib/legal-search/sk-document-backfill";
import {
  createStoredRawS3Reader,
  type readStoredRawFromS3,
} from "@/api/lib/legal-search/stored-raw";
import { logger } from "@/api/lib/observability/logger";
import {
  createS3CredentialGuard,
  type S3CredentialRefreshOptions,
} from "@/api/lib/s3/credential-guard";
import { runEcjFormexRefresh } from "@/api/scripts/eu-ecj-formex-refresh";
import {
  maintenanceExitCode,
  reportMaintenance,
  summarizeMaintenance,
} from "@/api/scripts/eu-ecj-maintenance";
import { validateQuarantineResume } from "@/api/scripts/eu-ecj-maintenance/journal";
import {
  appendJournal,
  createJournal,
  journalOwner,
} from "@/api/scripts/eu-ecj-maintenance/journal-file";
import {
  type QuarantineMirrorReport,
  type QuarantinePlan,
  quarantinePlanDigest,
  runQuarantineReplay,
} from "@/api/scripts/eu-ecj-maintenance/quarantine";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";
import { DAMAGED_PAYLOADS } from "@/api/tests/helpers/damaged-payload";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock, asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { withdrawLinkedDecisions } from "@/api/tests/helpers/withdraw-linked-decisions";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

import listing from "./__fixtures__/cellar-listing.json";

const publisher = createTestFetch();
const corpus = {
  mode: "off",
  transfer: {
    layout: "packs",
    writeObjects: refuseObjectWrites,
    putPacks: () => panic("The fixture must not transfer corpus packs"),
  },
} satisfies CaseLawCorpusDependencies;

const readFixture = async (
  language: "en" | "fi" | "fr" = "en",
  formex?: string,
) => {
  const filename =
    language === "en" ? "cellar-item.html.gz" : "cellar-item-fr.html.gz";
  const file = Bun.file(new URL(`__fixtures__/${filename}`, import.meta.url));
  const document = new TextDecoder().decode(Bun.gunzipSync(await file.bytes()));
  const binding = listing.results.bindings[language === "en" ? 0 : 1];
  // The failure-only third row uses a test language in the recorded binding.
  const storedBinding =
    language === "fi"
      ? {
          ...binding,
          language: {
            type: "uri",
            value:
              "http://publications.europa.eu/resource/authority/language/FIN",
          },
        }
      : binding;
  return encodeSourceRawEnvelope({
    listing: JSON.stringify(storedBinding),
    document,
    ...(formex === undefined ? {} : { formex }),
  });
};

const replayInDatabase: typeof processRecoveredDecision = async (
  { input, ...options },
  resolve,
) => {
  expect(input.sourceRawBytes?.byteLength).toBeGreaterThan(0);
  return await processRecoveredDecision(
    {
      ...options,
      input: { ...input, sourceRaw: undefined, sourceRawBytes: undefined },
      corpus,
    },
    resolve,
  );
};

// timeout: Applies the case-law schema and exercises both recovery branches in a local database.
test("stored replay promotes only the reviewed quarantine and refuses an observation changed before commit", async () => {
  const client = await createTestPglite();
  const fetch = mock(async () => {
    throw new Error("Stored replay must not contact the publisher");
  });
  publisher.set(asFetchMock(fetch));
  try {
    const db = drizzle({
      client,
      relations: { ...relations, ...authRelationsPart },
    });
    const scopedDb: ScopedDb = async (work) =>
      await db.transaction(async (tx) => await work(testTransaction(tx)));
    const sourceId = createSafeId<"caseLawSource">();
    const decisionId = createSafeId<"caseLawDecision">();
    const excludedId = createSafeId<"caseLawDecision">();
    const celex = "62021CJ0128";
    const identity = `${celex}:en`;
    const caseNumber = `plaintext-quarantine:${"a".repeat(64)}`;
    const marker = { _stellaPartialObservation: { isListingOnly: true } };
    await db.insert(caseLawSources).values({
      id: sourceId,
      adapterKey: ADAPTER_KEYS.EU_ECJ,
      name: "Recorded EU source",
    });
    await db.insert(caseLawDecisions).values([
      {
        id: decisionId,
        sourceId,
        sourceDocumentId: identity,
        caseNumber,
        court: "",
        country: "EU",
        language: "en",
        decisionDate: "2024-01-18",
        metadata: marker,
        sourceRaw: await readFixture(),
        sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
      },
      {
        id: excludedId,
        sourceId,
        sourceDocumentId: `${celex}:fr`,
        caseNumber: "C-128/21",
        court: "Court of Justice",
        country: "EU",
        language: "fr",
      },
    ]);

    const records: unknown[] = [];
    const shared = {
      celex,
      sourceId,
      ingestionDb: scopedDb,
      maxVariants: 1,
      signal: new AbortController().signal,
      healthy: async () => true,
      journal: async (record: unknown) => {
        records.push(record);
      },
    };
    const plan = async () => {
      const report = await runQuarantineReplay({ ...shared, mode: "plan" });
      if (report.type !== "quarantine-planned") {
        panic("Expected the retained fixture to produce a plan");
      }
      expect(report.failures).toEqual([]);
      expect(
        report.plan.candidates.map((candidate) => candidate.identity),
      ).toEqual([identity]);
      return report.plan;
    };
    const initial = await plan();
    expect(records).toEqual([]);
    const applied = await withCaseLawSourceIngestionLease(
      { scopedDb, sourceId },
      async (lease) => {
        const apply = {
          ...shared,
          mode: "apply" as const,
          lease,
          cleanupDb: scopedDb,
          onSettlementFailure: (error: unknown) => {
            throw error;
          },
        };
        const refused = await runQuarantineReplay({
          ...apply,
          plan: initial,
          recoverDecision: async (options, resolve) => {
            await db
              .update(caseLawDecisions)
              .set({ metadata: { ...marker, concurrentObservation: true } })
              .where(eq(caseLawDecisions.id, decisionId));
            return await replayInDatabase(options, resolve);
          },
        });
        expect(refused).toMatchObject({
          type: "quarantine-remaining",
          promotedThisRun: 0,
          planChanged: 1,
        });
        return await runQuarantineReplay({
          ...apply,
          plan: await plan(),
          recoverDecision: replayInDatabase,
        });
      },
    );
    expect(applied).toMatchObject({
      type: "quarantine-complete",
      planned: 1,
      promotedThisRun: 1,
    });
    expect(records.at(-1)).toMatchObject({
      type: "quarantine-candidate",
      identity,
      outcome: { type: "promoted" },
    });
    const rows = await db
      .select({
        id: caseLawDecisions.id,
        caseNumber: caseLawDecisions.caseNumber,
        ecli: caseLawDecisions.ecli,
        court: caseLawDecisions.court,
      })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.sourceId, sourceId));
    expect(rows).toContainEqual({
      id: decisionId,
      caseNumber: "C-128/21",
      ecli: "ECLI:EU:C:2024:49",
      court: "Court of Justice",
    });
    expect(rows).toContainEqual({
      id: excludedId,
      caseNumber: "C-128/21",
      ecli: null,
      court: "Court of Justice",
    });
    const publicRow = await withPublicLawReaderRole(db, async (tx) =>
      (await decisionRecordQuery(asTestRaw(tx), decisionId)).at(0),
    );
    expect(publicRow?.metadata).toMatchObject({ celex });
    expect(publicRow?.metadata).not.toHaveProperty("_stellaQuarantineReplay");
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    publisher.restore();
    await client.close();
  }
}, 120_000);

const celex = "62021CJ0128";
const quarantineCaseNumber = `plaintext-quarantine:${"a".repeat(64)}`;

const createReplayFixture = async (languages: ("en" | "fi" | "fr")[]) => {
  const client = await createTestPglite();
  const db = drizzle({
    client,
    relations: { ...relations, ...authRelationsPart },
  });
  const scopedDb: ScopedDb = async (work) =>
    await db.transaction(async (tx) => await work(testTransaction(tx)));
  const sourceId = createSafeId<"caseLawSource">();
  const addVariant = async (language: "en" | "fi" | "fr") => {
    const id = createSafeId<"caseLawDecision">();
    await db.insert(caseLawDecisions).values({
      id,
      sourceId,
      sourceDocumentId: `${celex}:${language}`,
      language,
      caseNumber: quarantineCaseNumber,
      court: "",
      country: "EU",
      decisionDate: "2024-01-18",
      metadata: { _stellaPartialObservation: { isListingOnly: true } },
      sourceRaw: await readFixture(language),
      sourceRawContentType: SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
    });
    return id;
  };
  try {
    await db.insert(caseLawSources).values({
      id: sourceId,
      adapterKey: ADAPTER_KEYS.EU_ECJ,
      name: "Recorded EU source",
    });
    const ids = await Promise.all(languages.map(addVariant));
    const journal = mock(async (_record: unknown) => {});
    const shared = {
      celex,
      sourceId,
      ingestionDb: scopedDb,
      maxVariants: languages.length,
      signal: new AbortController().signal,
      healthy: async () => true,
      journal,
    };
    const plan = async (readStoredRaw?: typeof readStoredRawFromS3) => {
      const report = await runQuarantineReplay({
        ...shared,
        mode: "plan",
        ...(readStoredRaw === undefined ? {} : { readStoredRaw }),
      });
      if (report.type !== "quarantine-planned") {
        return panic("Expected recorded fixture plan");
      }
      return report.plan;
    };
    const apply = async (
      reviewedPlan: QuarantinePlan,
      overrides: {
        maxVariants?: number;
        healthy?: () => Promise<boolean>;
        resume?: boolean;
        journal?: (record: unknown) => Promise<void>;
        recoverDecision?: typeof processRecoveredDecision;
        readStoredRaw?: typeof readStoredRawFromS3;
        signal?: AbortSignal;
        onMirrorReport?: (report: QuarantineMirrorReport) => void;
        cleanupDb?: ScopedDb;
        ingestionDb?: ScopedDb;
      } = {},
    ) => {
      const report = await withCaseLawSourceIngestionLease(
        { scopedDb, sourceId },
        async (lease) =>
          await runQuarantineReplay({
            ...shared,
            mode: "apply",
            lease,
            plan: reviewedPlan,
            cleanupDb: scopedDb,
            onSettlementFailure: (error) => {
              throw error;
            },
            recoverDecision: replayInDatabase,
            ...overrides,
          }),
      );
      return report ?? panic("Expected the replay to hold a source lease");
    };
    const readDecisions = async () =>
      await db
        .select({
          id: caseLawDecisions.id,
          caseNumber: caseLawDecisions.caseNumber,
          sourceHash: caseLawDecisions.sourceHash,
          observationOrder: caseLawDecisions.sourceObservationOrder,
        })
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, sourceId))
        .orderBy(caseLawDecisions.sourceDocumentId);
    const readEdges = async () =>
      await db
        .select({
          id: caseLawCitations.id,
          citing: caseLawCitations.citingDecisionId,
        })
        .from(caseLawCitations)
        .where(inArray(caseLawCitations.citingDecisionId, ids))
        .orderBy(caseLawCitations.id);
    return {
      client,
      db,
      ids,
      shared,
      addVariant,
      plan,
      apply,
      readDecisions,
      readEdges,
    };
  } catch (error) {
    await client.close();
    throw error;
  }
};

// timeout: Applies the schema and exercises the document loaders against one withdrawal.
test("document loaders leave both withdrawn decisions empty", async () => {
  const fixture = await createReplayFixture(["en", "fr"]);
  const { client, db, ids, shared, plan, apply } = fixture;
  const directory = await mkdtemp(path.join(tmpdir(), "withdrawal-"));
  try {
    const [canonical, retired] = ids;
    if (!canonical || !retired) {
      panic("Expected both variants");
    }
    const scopedDb = shared.ingestionDb;
    await db
      .update(caseLawDecisions)
      .set({ documentUrl: "https://example.test/document.pdf" })
      .where(inArray(caseLawDecisions.id, ids));
    const reviewed = await plan();
    expect(reviewed.candidates).toHaveLength(2);
    await withdrawLinkedDecisions({ scopedDb, canonical, members: [retired] });
    const idsFile = path.join(directory, "ids");
    await Bun.write(idsFile, ids.join("\n"));
    const formex = await runEcjFormexRefresh({
      ingestionDb: scopedDb,
      sourceId: shared.sourceId,
      idsFile,
      resultsOut: path.join(directory, "results"),
      apply: false,
      publisherGate: getPublisherRequestGate(),
      refreshStoredFormex: async () => ({ type: "notice-missing" }),
    });
    const fresh = await plan();
    await apply(reviewed);
    const claim = await claimDocumentFetch(retired, scopedDb);
    const rows = await db
      .select({
        text: caseLawDecisions.fulltext,
        completion: euCompletionDecisionNotWithdrawn(),
        marked: sql<boolean>`text_withdrawn_at IS NOT NULL`,
        retired: sql<boolean>`retired_at IS NOT NULL`,
      })
      .from(caseLawDecisions)
      .where(inArray(caseLawDecisions.id, ids));
    const closed = { text: null, completion: false };
    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual({ ...closed, marked: true, retired: false });
    expect(rows).toContainEqual({ ...closed, marked: false, retired: true });
    expect(claim.status).toBe("held");
    expect(fresh.candidates).toEqual([]);
    expect(formex.results.map((row) => row.outcome)).toEqual(
      ids.map(() => "would-write-rejected"),
    );
  } finally {
    await client.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 120_000);

// timeout: Applies the schema and tests interruption, a watermark, and a newly quarantined language.
test("resume recognizes target content after a watermark and leaves an unplanned quarantine", async () => {
  const fixture = await createReplayFixture(["en", "fr"]);
  const directory = await mkdtemp(path.join(tmpdir(), "quarantine-replay-"));
  const priorPath = path.join(directory, "prior.jsonl");
  try {
    const { shared, db, apply, readDecisions, readEdges } = fixture;
    const before = await readDecisions();
    const overCap = await runQuarantineReplay({
      ...shared,
      mode: "plan",
      maxVariants: 1,
    });
    expect(overCap).toEqual({
      type: "quarantine-plan-over-cap",
      count: 2,
      maxVariants: 1,
    });
    const report = { ...overCap, requests: 0 };
    expect(
      await reportMaintenance(
        report,
        Result.ok(overCap),
        shared.journal,
        false,
      ),
    ).toBe(1);
    expect(shared.journal).toHaveBeenCalledWith(report);
    expect(await readDecisions()).toEqual(before);
    expect(await readEdges()).toEqual([]);

    const plan = await fixture.plan();
    expect(await apply(plan, { maxVariants: 1 })).toEqual({
      type: "quarantine-plan-cap-changed",
      plannedCap: 2,
      maxVariants: 1,
      pendingMirrors: 0,
      pendingMirrorsUnknown: 0,
    });
    const recover = mock(replayInDatabase);
    const newBeforeFirstApply = await fixture.addVariant("fi");
    const beforeFreshRefusal = await readDecisions();
    expect(await apply(plan, { recoverDecision: recover })).toEqual({
      type: "quarantine-plan-changed",
      unplanned: 1,
      writes: 0,
      pendingMirrors: 0,
      pendingMirrorsUnknown: 0,
    });
    expect(recover).not.toHaveBeenCalled();
    expect(await readDecisions()).toEqual(beforeFreshRefusal);
    await db
      .delete(caseLawDecisions)
      .where(eq(caseLawDecisions.id, newBeforeFirstApply));
    const prior = await createJournal(priorPath);
    try {
      const journal = appendJournal(prior);
      await journal({
        type: "quarantine-apply-scope",
        celex,
        planDigest: quarantinePlanDigest(plan),
        owner: journalOwner(),
      });
      const paused = await apply(plan, {
        journal,
        recoverDecision: recover,
        healthy: async () => recover.mock.calls.length === 0,
      });
      expect(
        summarizeMaintenance(Result.ok(paused), {
          type: "held",
          reason: "load",
        }),
      ).toMatchObject({
        type: "held",
        planned: 2,
        promotedThisRun: 1,
        alreadyAtTarget: 0,
        planChanged: 0,
        failed: 1,
      });
      await journal({ type: "journal-stop" });
    } finally {
      await prior.close();
    }

    const [first, pending] = await readDecisions();
    if (first === undefined) {
      panic("Expected the first promoted row");
    }
    expect(first.caseNumber).toBe("C-128/21");
    expect(pending?.caseNumber).toBe(quarantineCaseNumber);
    const firstEdges = await readEdges();
    expect(firstEdges.length).toBeGreaterThan(0);
    await db
      .update(caseLawDecisions)
      .set({
        sourceObservationOrder: sql`${caseLawDecisions.sourceObservationOrder} + 1`,
      })
      .where(eq(caseLawDecisions.id, first.id));
    const unplannedId = await fixture.addVariant("fi");
    const beforeResume = await readDecisions();
    expect(await apply(plan, { recoverDecision: recover })).toEqual({
      type: "quarantine-plan-changed",
      unplanned: 1,
      writes: 0,
      pendingMirrors: 0,
      pendingMirrorsUnknown: 0,
    });
    expect(recover).toHaveBeenCalledTimes(1);
    expect(await readDecisions()).toEqual(beforeResume);

    await validateQuarantineResume(priorPath, {
      celex,
      planDigest: quarantinePlanDigest(plan),
    });
    expect(
      await apply(plan, { resume: true, recoverDecision: recover }),
    ).toMatchObject({
      type: "quarantine-remaining",
      remaining: 1,
      planned: 2,
      promotedThisRun: 1,
      alreadyAtTarget: 1,
      planChanged: 0,
      failed: 0,
    });
    const edges = await readEdges();
    expect(edges.filter((edge) => edge.citing === first.id)).toEqual(
      firstEdges,
    );
    expect(edges.length).toBeGreaterThan(firstEdges.length);
    await db
      .delete(caseLawDecisions)
      .where(eq(caseLawDecisions.id, unplannedId));
    const promoted = await readDecisions();
    expect(promoted.map(({ id }) => id)).toEqual(fixture.ids);
    expect(promoted.map(({ sourceHash }) => sourceHash)).toEqual(
      plan.candidates.map(({ contentHash }) => contentHash),
    );
    expect(await apply(plan, { recoverDecision: recover })).toMatchObject({
      type: "quarantine-complete",
      promotedThisRun: 0,
      alreadyAtTarget: 2,
      planChanged: 0,
      failed: 0,
    });
    expect(recover).toHaveBeenCalledTimes(2);
    expect(await readDecisions()).toEqual(promoted);
    expect(await readEdges()).toEqual(edges);

    await db
      .update(caseLawDecisions)
      .set({
        sourceHash: "b".repeat(64),
        sourceObservationOrder: sql`${caseLawDecisions.sourceObservationOrder} + 1`,
      })
      .where(eq(caseLawDecisions.id, first.id));
    const newerContent = await readDecisions();
    expect(await apply(plan, { recoverDecision: recover })).toMatchObject({
      type: "quarantine-incomplete",
      promotedThisRun: 0,
      alreadyAtTarget: 1,
      planChanged: 1,
      failed: 0,
    });
    expect(recover).toHaveBeenCalledTimes(2);
    expect(await readDecisions()).toEqual(newerContent);
  } finally {
    await rm(directory, { recursive: true, force: true });
    await fixture.client.close();
  }
}, 120_000);

// timeout: Three separately fenced transactions run after applying the embedded schema.
test("a failed middle language leaves it quarantined and still promotes the third language", async () => {
  const fixture = await createReplayFixture(["en", "fi", "fr"]);
  try {
    const plan = await fixture.plan();
    const result = await fixture.apply(plan, {
      recoverDecision: async (options, resolve) =>
        options.input.sourceDocumentId === `${celex}:fi`
          ? Result.err(new Error("Fixture pipeline failure"))
          : await replayInDatabase(options, resolve),
    });
    expect(result).toMatchObject({
      type: "quarantine-remaining",
      planned: 3,
      promotedThisRun: 2,
      alreadyAtTarget: 0,
      planChanged: 0,
      failed: 1,
      remaining: 1,
    });
    expect(maintenanceExitCode(result.type)).toBe(1);
    expect(
      (await fixture.readDecisions()).map(({ caseNumber }) => caseNumber),
    ).toEqual(["C-128/21", quarantineCaseNumber, "C-128/21"]);
    expect(fixture.shared.journal).toHaveBeenCalledWith({
      type: "quarantine-candidate",
      identity: `${celex}:fi`,
      outcome: { type: "failed", reason: "Error" },
    });
  } finally {
    await fixture.client.close();
  }
}, 120_000);

// timeout: Applies the embedded schema and checks the public view of the promoted row.
test("a readable row with the same content hash keeps its different converter metadata", async () => {
  const fixture = await createReplayFixture(["en"]);
  try {
    const { db, ids, apply, readDecisions, shared } = fixture;
    const [id] = ids;
    if (id === undefined) {
      panic("Expected the recorded English row");
    }
    const original = await fixture.plan();
    const alternateRaw = (await readFixture()).replace(
      "converter_version:9.16.0",
      "converter_version:99.1.0",
    );
    await db
      .update(caseLawDecisions)
      .set({ sourceRaw: alternateRaw })
      .where(eq(caseLawDecisions.id, id));
    const alternate = await fixture.plan();
    expect(alternate.candidates[0]?.rawDigest).not.toBe(
      original.candidates[0]?.rawDigest,
    );
    expect(alternate.candidates[0]?.contentHash).toBe(
      original.candidates[0]?.contentHash,
    );
    expect(await apply(alternate)).toMatchObject({
      type: "quarantine-complete",
      promotedThisRun: 1,
      alreadyAtTarget: 0,
    });

    const readPublic = async () =>
      await withPublicLawReaderRole(db, async (tx) =>
        (await decisionRecordQuery(asTestRaw(tx), id)).at(0),
      );
    const publicBefore = await readPublic();
    expect(publicBefore?.metadata).toMatchObject({
      converterVersion: "99.1.0",
    });
    const rowBefore = await readDecisions();
    const recover = mock(replayInDatabase);
    expect(await apply(original, { recoverDecision: recover })).toMatchObject({
      type: "quarantine-complete",
      promotedThisRun: 0,
      alreadyAtTarget: 1,
      planChanged: 0,
      failed: 0,
      remaining: 0,
    });
    expect(shared.journal).toHaveBeenCalledWith({
      type: "quarantine-candidate",
      identity: `${celex}:en`,
      outcome: {
        type: "already-at-target",
        reason: "readable-with-same-content-hash",
      },
    });
    expect(recover).not.toHaveBeenCalled();
    expect(await readDecisions()).toEqual(rowBefore);
    expect(await readPublic()).toEqual(publicBefore);
  } finally {
    await fixture.client.close();
  }
}, 120_000);

// timeout: Applies the embedded schema and exercises two interleaved candidate changes.
test("rechecks each candidate after the health gate before deciding whether to write", async () => {
  const fixture = await createReplayFixture(["en", "fr"]);
  try {
    const { db, apply, readDecisions, ids } = fixture;
    const plan = await fixture.plan();
    const [target] = plan.candidates;
    const [targetId, changedId] = ids;
    if (
      target === undefined ||
      targetId === undefined ||
      changedId === undefined
    ) {
      panic("Expected two fixture candidates");
    }
    const recover = mock(replayInDatabase);
    let atTurn: Awaited<ReturnType<typeof readDecisions>> = [];
    expect(
      await apply(plan, {
        recoverDecision: recover,
        healthy: async () => {
          if (atTurn.length === 0) {
            await db
              .update(caseLawDecisions)
              .set({
                caseNumber: "C-128/21",
                fulltext: "Readable text from the intervening writer.",
                sourceHash: target.contentHash,
                metadata: {},
              })
              .where(eq(caseLawDecisions.id, targetId));
            await db
              .update(caseLawDecisions)
              .set({
                sourceHash: "a".repeat(64),
              })
              .where(eq(caseLawDecisions.id, changedId));
            atTurn = await readDecisions();
          }
          return true;
        },
      }),
    ).toMatchObject({
      type: "quarantine-remaining",
      promotedThisRun: 0,
      alreadyAtTarget: 1,
      planChanged: 1,
      failed: 0,
    });
    expect(recover).not.toHaveBeenCalled();
    expect(atTurn).toHaveLength(2);
    expect(await readDecisions()).toEqual(atTurn);
  } finally {
    await fixture.client.close();
  }
}, 120_000);

// timeout: Applies the embedded schema and proves a stalled refresh leaves later candidates eligible.
test("a hung raw credential refresh or a mismatched payload fails its own row and the next row is promoted", async () => {
  const fixture = await createReplayFixture(["en", "fr"]);
  try {
    const { db, ids, shared } = fixture;
    const [first] = ids;
    if (first === undefined) {
      panic("Expected the English fixture row");
    }
    const bytes = new TextEncoder().encode(await readFixture());
    const key = `test-stored-raw/${sha256Hex(bytes)}`;
    await db
      .update(caseLawDecisions)
      .set({
        sourceRawS3Key: key,
        sourceRaw: null,
      })
      .where(eq(caseLawDecisions.id, first));
    const plan = await fixture.plan(async () => Result.ok(bytes));

    let deadline: AbortSignal | undefined;
    let fireDeadline: (() => void) | undefined;
    const refresh = mock(async (policy?: S3CredentialRefreshOptions) => {
      expect(policy?.signal).toBe(deadline);
      fireDeadline?.();
      await new Promise<void>(() => {});
    });
    const guard = createS3CredentialGuard({ isStale: () => true, refresh });
    const get = mock(async () => bytes);
    const read = createStoredRawS3Reader(
      async ({ signal, s3Policy }) => {
        deadline = signal;
        expect(s3Policy?.signal).toBe(signal);
        return await guard.run(get, s3Policy);
      },
      (fire, ms) => {
        expect(ms).toBe(30_000);
        fireDeadline = fire;
        return () => {
          fireDeadline = undefined;
        };
      },
    );

    expect(
      await fixture.apply(plan, {
        readStoredRaw: async (...args) => {
          const result = await read(...args);
          if (!result.isErr()) {
            panic("Expected the hung refresh to time out");
          }
          expect(StoredRawReadError.is(result.error)).toBe(true);
          expect(TimeoutError.is(result.error.cause)).toBe(true);
          return result;
        },
      }),
    ).toMatchObject({
      type: "quarantine-remaining",
      planned: 2,
      promotedThisRun: 1,
      failed: 1,
      remaining: 1,
    });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(get).not.toHaveBeenCalled();
    expect(deadline?.aborted).toBe(true);
    expect(shared.journal).toHaveBeenCalledWith({
      type: "quarantine-candidate",
      identity: `${celex}:en`,
      outcome: { type: "failed", reason: "raw-read-timeout" },
    });

    // The English row alone is still quarantined; its copy is not the one
    // its key names, so neither a plan nor the replay touches it.
    const stored = async () =>
      await db
        .select()
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.id, first));
    const before = await stored();
    for (const { damage } of DAMAGED_PAYLOADS) {
      const readStoredRaw = async () =>
        await Promise.resolve(Result.ok(damage(bytes)));
      shared.journal.mockClear();
      const warned: unknown[] = [];
      const warnSpy = spyOn(logger, "warn").mockImplementation(
        (event, attributes) => {
          warned.push({ event, ...attributes });
        },
      );
      try {
        // db-await-in-loop: one plan and one replay per damaged form
        expect(
          await runQuarantineReplay({ ...shared, mode: "plan", readStoredRaw }),
        ).toMatchObject({
          type: "quarantine-plan-incomplete",
          attempted: 1,
          failures: [{ identity: `${celex}:en`, reason: "payload-mismatch" }],
        });
        // db-await-in-loop: one plan and one replay per damaged form
        expect(await fixture.apply(plan, { readStoredRaw })).toMatchObject({
          type: "quarantine-remaining",
          promotedThisRun: 0,
          failed: 1,
          remaining: 1,
        });
      } finally {
        warnSpy.mockRestore();
      }
      expect(warned).toContainEqual(expect.objectContaining({ key }));
      expect(shared.journal).toHaveBeenCalledWith({
        type: "quarantine-candidate",
        identity: `${celex}:en`,
        outcome: { type: "failed", reason: "payload-mismatch" },
      });
      // db-await-in-loop: one read per damaged form
      expect(await stored()).toEqual(before);
    }
  } finally {
    await fixture.client.close();
  }
}, 120_000);

// timeout: Applies the embedded schema and replays the languages around a malformed Formex part.
test("a thrown Formex parse marks one variant inapplicable and the other two promote", async () => {
  const fixture = await createReplayFixture(["en", "fi", "fr"]);
  try {
    const { db, ids, apply, readDecisions } = fixture;
    const [, malformed] = ids;
    if (malformed === undefined) {
      panic("Expected the Finnish fixture row");
    }
    await db
      .update(caseLawDecisions)
      .set({
        sourceRaw: await readFixture("fi", `${FORMEX_ARCHIVE_PREFIX}{`),
      })
      .where(eq(caseLawDecisions.id, malformed));

    const plan = await fixture.plan();
    expect(plan.candidates.map(({ identity }) => identity)).toEqual([
      `${celex}:en`,
      `${celex}:fr`,
    ]);
    expect(plan.notApplicable).toEqual([
      { identity: `${celex}:fi`, type: "reparse-failed", errorClass: "Panic" },
    ]);
    expect(await apply(plan)).toMatchObject({
      type: "quarantine-remaining",
      planned: 2,
      promotedThisRun: 2,
      failed: 0,
      remaining: 1,
    });
    expect((await readDecisions()).map(({ caseNumber }) => caseNumber)).toEqual(
      ["C-128/21", quarantineCaseNumber, "C-128/21"],
    );
  } finally {
    await fixture.client.close();
  }
}, 120_000);

const checkPendingMirrorAccounting = async (failingReads: number) => {
  const fixture = await createReplayFixture(["en"]);
  try {
    const { db, ids, apply, shared } = fixture;
    const [id] = ids;
    if (id === undefined) {
      panic("Expected one fixture row");
    }
    const plan = await fixture.plan();
    const operation = new AbortController();
    const collect = mock((_report: QuarantineMirrorReport) => {});
    let cleanupReads = 0;
    const cleanupDb: ScopedDb = async (read) => {
      if (++cleanupReads <= failingReads) {
        throw new Error("Fixture cleanup read failed");
      }
      return await shared.ingestionDb(read);
    };
    const readMirror = async () =>
      (
        await db
          .select({
            status: caseLawDecisions.corpusMirrorStatus,
            fulltext: caseLawDecisions.fulltext,
          })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.id, id))
      ).at(0);
    // Interrupts once the row commits, beneath the source fence the replay
    // puts on this runner, so the fenced write keeps its lock order.
    const interrupt: ScopedDb = async (work) => {
      const result = await shared.ingestionDb(work);
      if (
        (await readMirror())?.status === CASE_LAW_CORPUS_MIRROR_STATUS.PENDING
      ) {
        operation.abort();
      }
      return result;
    };
    const write: typeof processRecoveredDecision = async (
      { input, ...options },
      resolve,
    ) =>
      await processRecoveredDecision(
        {
          ...options,
          signal: operation.signal,
          input: {
            ...input,
            sourceRaw: undefined,
            sourceRawBytes: undefined,
          },
          corpus: { ...corpus, mode: "canonical" },
        },
        resolve,
      );
    const run = apply(plan, {
      signal: failingReads === 0 ? operation.signal : shared.signal,
      recoverDecision: write,
      onMirrorReport: collect,
      cleanupDb,
      ingestionDb: interrupt,
    });
    if (failingReads === 0) {
      expect(await rejectionOf(run)).toMatchObject({ name: "AbortError" });
      expect(collect).toHaveBeenCalledWith({
        pendingMirrors: 1,
        pendingMirrorsUnknown: 0,
      });
    } else {
      expect(await run).toMatchObject({
        type: "quarantine-incomplete",
        pendingMirrors: failingReads === 1 ? 1 : 0,
        pendingMirrorsUnknown: failingReads === 1 ? 0 : 1,
      });
      expect(shared.journal).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "settled",
          outcome: { type: "unverified", reason: "UnhandledException" },
        }),
      );
    }
    expect(cleanupReads).toBe(2);
    const stored = await readMirror();
    expect(stored?.status).toBe(CASE_LAW_CORPUS_MIRROR_STATUS.PENDING);
    expect(stored?.fulltext?.length ?? 0).toBeGreaterThan(0);
    expect(await apply(plan)).toMatchObject({
      type: "quarantine-complete",
      promotedThisRun: 0,
      alreadyAtTarget: 1,
      pendingMirrors: 0,
      pendingMirrorsUnknown: 0,
    });
  } finally {
    await fixture.client.close();
  }
};

// timeout: Applies the embedded schema and interrupts a canonical write before its mirror enqueue.
test.each([
  [
    "post-commit cancellation reports a pending mirror for the readable row written by this run",
    0,
  ],
  [
    "the final summary counts a pending mirror when settlement verification fails",
    1,
  ],
  [
    "the final summary reports an unknown mirror when both verification reads fail",
    2,
  ],
] as const)(
  "%s",
  async (_name, failingReads) =>
    await checkPendingMirrorAccounting(failingReads),
  120_000,
);

// timeout: Applies the embedded schema and exercises a canonical mirror throw after the row commits.
test("a confirmed promotion carries the mirror failure and exits nonzero", async () => {
  const fixture = await createReplayFixture(["en"]);
  try {
    const { shared, apply } = fixture;
    const plan = await fixture.plan();
    const failMirror = mock(() => {
      throw new Error("Fixture mirror setup failed");
    });
    const throwingMirror: CaseLawCorpusDependencies = {
      mode: "canonical",
      get transfer() {
        failMirror();
        return corpus.transfer;
      },
    };
    const write: typeof processRecoveredDecision = async (
      { input, ...options },
      resolve,
    ) =>
      await processRecoveredDecision(
        {
          ...options,
          input: { ...input, sourceRaw: undefined, sourceRawBytes: undefined },
          corpus: throwingMirror,
        },
        resolve,
      );
    const report = await apply(plan, { recoverDecision: write });
    expect(failMirror).toHaveBeenCalledTimes(1);
    expect(report).toMatchObject({
      type: "quarantine-incomplete",
      planned: 1,
      promotedThisRun: 1,
      alreadyAtTarget: 0,
      planChanged: 0,
      failed: 0,
      postCommitFailures: 1,
      pendingMirrors: 1,
      pendingMirrorsUnknown: 0,
      remaining: 0,
    });
    expect(maintenanceExitCode(report.type)).toBe(1);
    expect(shared.journal).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "settled",
        outcome: { type: "written" },
      }),
    );
    expect(shared.journal).toHaveBeenCalledWith({
      type: "quarantine-candidate",
      identity: `${celex}:en`,
      outcome: {
        type: "promoted",
        postCommitFailure: { step: "process-decision", errorClass: "Error" },
      },
    });
  } finally {
    await fixture.client.close();
  }
}, 120_000);
