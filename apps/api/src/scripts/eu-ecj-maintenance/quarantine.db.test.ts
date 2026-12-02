import { panic, Result } from "better-result";
import { expect, mock, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  encodeSourceRawEnvelope,
  SOURCE_RAW_ENVELOPE_CONTENT_TYPE,
} from "@stll/case-law-ingestion-core/ingestion-types";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawCitations,
  caseLawDecisions,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import { decisionRecordQuery } from "@/api/handlers/case-law/decisions/get";
import { processRecoveredDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import { createSafeId } from "@/api/lib/branded-types";
import { withCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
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
  type QuarantinePlan,
  quarantinePlanDigest,
  runQuarantineReplay,
} from "@/api/scripts/eu-ecj-maintenance/quarantine";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";
import { asFetchMock, asTestRaw } from "@/api/tests/helpers/test-tool-set";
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
    putPacks: () => panic("The fixture must not transfer corpus packs"),
  },
} satisfies CaseLawCorpusDependencies;

const readFixture = async (language: "en" | "fi" | "fr" = "en") => {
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
      await db.transaction(async (tx) => await work(asTestRaw(tx)));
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
    await db.transaction(async (tx) => await work(asTestRaw(tx)));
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
    const plan = async () => {
      const report = await runQuarantineReplay({ ...shared, mode: "plan" });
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
      } = {},
    ) =>
      await withCaseLawSourceIngestionLease(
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
    });
    const recover = mock(replayInDatabase);
    const newBeforeFirstApply = await fixture.addVariant("fi");
    const beforeFreshRefusal = await readDecisions();
    expect(await apply(plan, { recoverDecision: recover })).toEqual({
      type: "quarantine-plan-changed",
      unplanned: 1,
      writes: 0,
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
      if (paused === undefined) {
        panic("Expected the replay to hold a source lease");
      }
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
    if (result === undefined) {
      panic("Expected the replay to hold a source lease");
    }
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
