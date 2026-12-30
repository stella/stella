/**
 * The races the case-law write locks close, on the real migrated schema.
 *
 * `citation-graph-lock-order.postgres.test.ts` clones the corpus tables, which
 * leaves their triggers behind; the alias and retired-UUID guards live in
 * triggers, so these schedules run against the `public` tables themselves.
 * Each test drives the real entry points through `withInterleaving` and
 * states the invariant the lock protocol must keep, not the protocol: a
 * change of lock modes keeps every one of these green. Each schedule writes
 * under a source of its own, so nothing another suite left in the database
 * can match it.
 *
 * The lock-mode expectations at the end are pending (`test.failing`): they
 * state the shared-mode protocol, and the change that delivers it turns them
 * into plain tests.
 */
import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, inArray, type SQL, sql } from "drizzle-orm";
import * as v from "valibot";

import { directoryCourtIdentities } from "@stll/api-contract/court-identity";
import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import { createSha256 } from "@stll/sha256/node";
import { deferred } from "@stll/test-kit";

import type { Transaction } from "@/api/db/root";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawCitationResolutionProgress,
  caseLawCitations,
  caseLawDecisionAliases,
  caseLawDecisions,
  caseLawPolarityRules,
  caseLawSources,
} from "@/api/db/schema";
import {
  CITATION_ARRIVAL_DRAIN_OWNER,
  drainCitationArrivals,
} from "@/api/handlers/case-law/citation-arrivals";
import { persistPolarity } from "@/api/handlers/case-law/polarity/classifier";
import { resetRetiredRuleVerdicts } from "@/api/handlers/case-law/polarity/rule-retirement";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import {
  queueCitationGraphTransaction,
  runCitationGraphTransaction,
  setCitationGraphGateModeForTesting,
} from "@/api/lib/case-law/citation-graph-transaction";
import {
  type CitationResolutionBatch,
  resolveCitationsForDecision,
  tryResolveCitationBatch,
} from "@/api/lib/case-law/citation-resolution";
import {
  CITATION_RESOLUTION_SCOPE,
  CITATION_RESOLUTION_STATUS,
} from "@/api/lib/case-law/citation-resolution-status";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import {
  POLARITY,
  POLARITY_RULE_KIND,
  RULE_SOURCE,
} from "@/api/lib/case-law/polarity/consts";
import { lockCaseLawDecisionRows } from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import type { HeldDecisionAttachment } from "@/api/lib/legal-search/held-decision-attachment";
import { openRawSourceWriteWindow } from "@/api/lib/legal-search/raw-source-storage";
import { getPgErrorCode } from "@/api/lib/pg-error";
import { isRecord } from "@/api/lib/type-guards";
import {
  openGatedTestDatabase,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";
import {
  type InterleavingResult,
  type InterleavingToken,
  withInterleaving,
} from "@/api/tests/helpers/transaction-interleaving";
import { waitForBlockedPid } from "@/api/tests/helpers/wait-for-blocked-pid";

import { processDecision } from "./pipeline/decision";
import {
  DECISION_IDENTITY_OUTCOME,
  observeDecision,
  resolveDecisionIdentityTx,
} from "./pipeline/decision-identity";
import { planDecisionWrite } from "./pipeline/decision-plan";
import { writeDecisionRowWithSlug } from "./pipeline/decision-row";
import type { DecisionRowWrite } from "./pipeline/decision-row-context";
import {
  CASE_LAW_JUDGE_DEPENDENCIES,
  type CaseLawCorpusDependencies,
} from "./pipeline/dependencies";
import { classifyObservation } from "./pipeline/observation-shape";
import {
  languageIdentityForAdapter,
  type SourceContract,
  sourceContractForAdapter,
} from "./pipeline/source-contract";
import {
  DECISION_REFRESH,
  DECISION_ROW_WRITE_STATUS,
  type DecisionRowWriteStatus,
} from "./pipeline/types";

const databaseUrl = process.env["DATABASE_URL"];
const enabled =
  process.env["STELLA_RUN_POSTGRES_TESTS"] === "true" && Boolean(databaseUrl);

const corpus = {
  mode: "off",
  transfer: {
    layout: "packs",
    writeObjects: refuseObjectWrites,
    putPacks: () => panic("Race fixture must not upload"),
  },
} satisfies CaseLawCorpusDependencies;

const COURT =
  directoryCourtIdentities("CZE").find(({ name }) => name === "Nejvyšší soud")
    ?.name ?? "Nejvyšší soud";

/** The decision UUID guard's lock, as the migration spells it. */
const ALIAS_LOCK = { classid: "732104", objid: "1", objsubid: "2" } as const;

const baseContract = sourceContractForAdapter("cz-ns");
const plainContract: SourceContract = {
  ...baseContract,
  heldDecisionAttachment: null,
};

const COLLECTION_METADATA_KEY = "collectionEntry";
const collectionDeclaration = (
  hostKey: string,
): HeldDecisionAttachment<string> => ({
  docketHeldUnderOtherDate: "park-for-review",
  hostAdapterKeys: [hostKey],
  metadataKey: COLLECTION_METADATA_KEY,
  metadataSchema: v.object({
    number: v.number(),
    year: v.number(),
    legalSentence: v.string(),
  }),
  declaredIdentifierTypes: [DECISION_IDENTIFIER_TYPES.REPORTER_CITATION],
});

/**
 * A docket number no other row in this run carries: consecutive from a base
 * drawn per run, so a schedule never meets an earlier schedule's holder.
 */
let docketCursor = Number.parseInt(Bun.randomUUIDv7().slice(-6), 16);
const freshDocketNumber = (): number => {
  docketCursor += 1;
  return 10_000 + (docketCursor % 89_999);
};

const decisionInput = ({
  sourceDocumentId,
  caseNumber,
  decisionDate,
  text,
  ecli,
  metadata = {},
}: {
  sourceDocumentId: string;
  caseNumber: string;
  decisionDate: string;
  text: string;
  ecli?: string;
  metadata?: Record<string, unknown>;
}): IngestionResult =>
  plainTextIngestionResult({
    caseNumber,
    court: COURT,
    country: "CZE",
    language: "cs",
    sourceDocumentId,
    decisionDate,
    ...(ecli === undefined ? {} : { ecli }),
    metadata,
    rawHash: createSha256()
      .update(`${sourceDocumentId}\u0000${text}`)
      .digest("hex"),
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
    fulltext: text,
    sections: [{ index: 0, type: "argumentation", title: null, text }],
    documentAst: {},
  });

/**
 * Which actor's graph work the lock serialized first. A step that waited on a
 * lock ran after the other actor committed; with neither waiting, the step
 * released first ran first.
 */
const serializedFirst = (
  { blocked, executed }: InterleavingResult<unknown>,
  aStep: InterleavingToken,
  bStep: InterleavingToken,
): "a" | "b" => {
  if (blocked.includes(aStep)) {
    return "b";
  }
  if (blocked.includes(bStep)) {
    return "a";
  }
  return executed.indexOf(aStep) < executed.indexOf(bStep) ? "a" : "b";
};

const committedBoth = ({ outcomes }: InterleavingResult<unknown>) => {
  expect(outcomes).toEqual({
    a: { status: "committed" },
    b: { status: "committed" },
  });
};

/**
 * An advisory lock as `pg_locks` addresses it. The key halves are `oid`s, so a
 * negative hashed key reads above 2^31: they are compared as text.
 */
type AdvisoryLockAddress = { classid: string; objid: string; objsubid: string };

const advisoryLockModes = (
  rows: unknown,
): (AdvisoryLockAddress & { mode: string })[] =>
  executedRows(rows).map((row) =>
    isRecord(row) &&
    typeof row["classid"] === "string" &&
    typeof row["objid"] === "string" &&
    typeof row["objsubid"] === "string" &&
    typeof row["mode"] === "string"
      ? {
          classid: row["classid"],
          objid: row["objid"],
          objsubid: row["objsubid"],
          mode: row["mode"],
        }
      : panic("pg_locks returned a malformed advisory lock row"),
  );

/** The advisory locks one backend holds, granted ones only. */
const heldAdvisoryLocksSql = (pid: SQL | number) => sql`
  SELECT classid::text AS classid, objid::text AS objid,
         objsubid::text AS objsubid, mode
    FROM pg_catalog.pg_locks
   WHERE pid = ${pid} AND locktype = 'advisory' AND granted
   ORDER BY classid, objid, objsubid, mode`;

const sameLock = (left: AdvisoryLockAddress, right: AdvisoryLockAddress) =>
  left.classid === right.classid &&
  left.objid === right.objid &&
  left.objsubid === right.objsubid;

if (!databaseUrl || !enabled) {
  describe.skip("case-law graph lock races (postgres)", () => {
    test("requires the gated PostgreSQL runner", () => {});
  });
} else {
  describe("case-law graph lock races (postgres)", () => {
    const { db, cleanUp } = openGatedTestDatabase(databaseUrl, {
      cleanupTimeoutMs: 60_000,
    });
    const scopedDb: ScopedDb = async (callback) =>
      await db.transaction(async (tx) => await callback(tx));
    /** The harness begun the actor's transaction; the entry point runs in it. */
    const participant =
      (tx: Transaction): ScopedDb =>
      async (callback) =>
        await callback(tx);

    const createdSources: SafeId<"caseLawSource">[] = [];
    const createdRules: SafeId<"caseLawPolarityRule">[] = [];
    cleanUp(async () => {
      if (createdSources.length === 0) {
        return;
      }
      // Aliases first: their canonical key restricts the decision delete.
      await db
        .delete(caseLawDecisionAliases)
        .where(
          inArray(
            caseLawDecisionAliases.canonicalDecisionId,
            db
              .select({ id: caseLawDecisions.id })
              .from(caseLawDecisions)
              .where(inArray(caseLawDecisions.sourceId, createdSources)),
          ),
        );
      await db
        .delete(caseLawDecisions)
        .where(inArray(caseLawDecisions.sourceId, createdSources));
      await db
        .delete(caseLawSources)
        .where(inArray(caseLawSources.id, createdSources));
      if (createdRules.length > 0) {
        await db
          .delete(caseLawPolarityRules)
          .where(inArray(caseLawPolarityRules.id, createdRules));
      }
    });

    const createSource = async (label: string) => {
      // The key column holds 64 characters: the prefix, the separator and
      // the 36-character id leave 16 for the label.
      const adapterKey = `graph-lock-${label.slice(0, 16)}-${Bun.randomUUIDv7()}`;
      const [source] = await db
        .insert(caseLawSources)
        .values({ adapterKey, name: `Graph lock ${label}`, enabled: false })
        .returning({ id: caseLawSources.id });
      const id = source?.id ?? panic("Fixture source was not created");
      createdSources.push(id);
      return { id, adapterKey };
    };

    let order = 0;
    /**
     * The whole pipeline for one decision. Inside an actor it runs in the
     * actor's one transaction, so the identity locks production releases
     * before the graph are held to commit: actors therefore never share a
     * source. `drain` says whether the write drains its own arrivals in that
     * transaction (the single-decision caller) or leaves them queued (a page).
     */
    const store = async (
      target: ScopedDb,
      sourceId: SafeId<"caseLawSource">,
      input: IngestionResult,
      { drain = false }: { drain?: boolean } = {},
    ) => {
      order += 1;
      const processed = await processDecision(
        {
          input,
          observationOrder: BigInt(order),
          sourceId,
          scopedDb: target,
          observedAt: new Date(Date.UTC(2026, 11, 9, 8, 0, 0) + order * 1000),
          refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
          citationArrivals: drain
            ? CITATION_ARRIVAL_DRAIN_OWNER.DECISION
            : CITATION_ARRIVAL_DRAIN_OWNER.PAGE,
          corpus,
        },
        async () => await Promise.resolve(plainContract),
      );
      return processed.unwrap();
    };

    const decisionIdOf = async (
      sourceId: SafeId<"caseLawSource">,
      sourceDocumentId: string,
    ) =>
      (
        await db
          .select({ id: caseLawDecisions.id })
          .from(caseLawDecisions)
          .where(
            and(
              eq(caseLawDecisions.sourceId, sourceId),
              eq(caseLawDecisions.sourceDocumentId, sourceDocumentId),
            ),
          )
      ).at(0)?.id ?? panic(`Fixture decision ${sourceDocumentId} is absent`);

    /**
     * A decision write read and planned outside the graph, as the pipeline
     * does in transactions of its own, so an actor runs only the graph
     * transaction (`writeDecisionRowWithSlug`). A refresh names a stored
     * decision; a new decision may carry the held-decision recheck.
     */
    const prepareWrite = async (
      sourceId: SafeId<"caseLawSource">,
      input: IngestionResult,
      {
        refresh,
        heldDecision,
      }: {
        refresh: boolean;
        heldDecision?: HeldDecisionAttachment<string>;
      },
    ): Promise<DecisionRowWrite> => {
      const observed = observeDecision({ input, sourceId }).unwrap();
      const proposedDecisionId = createSafeId<"caseLawDecision">();
      const resolution = await scopedDb(
        async (tx) =>
          await resolveDecisionIdentityTx(tx, {
            ...observed,
            sourceId,
            statedEcliIdentity: baseContract.statedEcliIdentity,
            proposedDecisionId,
          }),
      );
      const identity =
        resolution.type === DECISION_IDENTITY_OUTCOME.RESOLVED
          ? resolution
          : panic("Write fixture is its own source's decision");
      const { existing } = identity;
      if ((existing !== undefined) !== refresh) {
        return panic(
          refresh
            ? "Refresh fixture must already exist"
            : "New decision fixture must not exist yet",
        );
      }
      const decisionId = existing?.id ?? proposedDecisionId;
      const plan = (
        await planDecisionWrite({
          adapterKey: "test",
          languageIdentity: languageIdentityForAdapter("test"),
          result: observed.observed,
          existing,
          decisionId,
          sourceId,
          scopedDb,
          corpus,
          incomingCarriesDocument: true,
          polarityRules: undefined,
        })
      ).unwrap();
      if ("status" in plan) {
        return panic("Write fixture must produce a write plan");
      }
      order += 1;
      return {
        existing,
        ...(heldDecision === undefined
          ? {}
          : {
              heldDecisionCheck: {
                declaration: heldDecision,
                observation: observed,
              },
            }),
        composition: identity.composition,
        persistedSourceDocumentId: identity.persistedSourceDocumentId,
        ecliIdentity: identity.ecliIdentity,
        decisionId,
        sourceId,
        result: observed.observed,
        printedCaseNumber: observed.printedCaseNumber,
        persistedDecisionDate: observed.persistedDecisionDate,
        storageIdentity: observed.storageIdentity,
        composedSupplements: [],
        observedAt: new Date(Date.UTC(2026, 11, 9, 8, 0, 0) + order * 1000),
        observationOrder: BigInt(order),
        sourceFingerprintVersion: 0,
        inputProvenance: { type: "observation" },
        shape: classifyObservation({ result: observed.observed, existing }),
        plan,
        rawArtifact: {
          s3UploadFailed: false,
          sourceRawContentType: null,
          sourceRawS3Key: null,
        },
        rawWrites: { attempted: false, window: openRawSourceWriteWindow() },
        judges: CASE_LAW_JUDGE_DEPENDENCIES,
      };
    };

    const citationsOf = async (citingDecisionId: SafeId<"caseLawDecision">) =>
      await db
        .select({
          id: caseLawCitations.id,
          status: caseLawCitations.resolutionStatus,
          citedDecisionId: caseLawCitations.citedDecisionId,
        })
        .from(caseLawCitations)
        .where(eq(caseLawCitations.citingDecisionId, citingDecisionId))
        .orderBy(caseLawCitations.id);

    /**
     * What a fresh resolve answers for the decision's citations now: every
     * citation put back to pending and settled again under the graph, then
     * rolled back. The protocol guarantees convergence after a drain, so a
     * converged graph equals this answer.
     */
    const freshResolutionOf = async (
      citingDecisionId: SafeId<"caseLawDecision">,
    ) => {
      const rollback = new Error("fresh resolution is read, never kept");
      let fresh: Awaited<ReturnType<typeof citationsOf>> = [];
      const attempt = await Result.tryPromise({
        try: async () =>
          await runCitationGraphTransaction(scopedDb, async (tx) => {
            await tx
              .update(caseLawCitations)
              .set({
                resolutionStatus: CITATION_RESOLUTION_STATUS.PENDING,
                citedDecisionId: null,
                resolutionRuleId: null,
              })
              .where(eq(caseLawCitations.citingDecisionId, citingDecisionId));
            await resolveCitationsForDecision(tx, citingDecisionId);
            fresh = await tx
              .select({
                id: caseLawCitations.id,
                status: caseLawCitations.resolutionStatus,
                citedDecisionId: caseLawCitations.citedDecisionId,
              })
              .from(caseLawCitations)
              .where(eq(caseLawCitations.citingDecisionId, citingDecisionId))
              .orderBy(caseLawCitations.id);
            throw rollback;
          }),
        catch: (error: unknown) => error,
      });
      if (attempt.isOk() || attempt.error !== rollback) {
        return panic("Fresh resolution must roll back through its sentinel");
      }
      return fresh;
    };

    const convergedCitationsOf = async (
      citingDecisionId: SafeId<"caseLawDecision">,
    ) => {
      // The guarantee is convergence after a drain, not current edges at
      // every commit: drain what the writes left queued, then compare.
      await drainCitationArrivals(scopedDb);
      const stored = await citationsOf(citingDecisionId);
      expect(stored.length).toBeGreaterThan(0);
      expect(stored).toEqual(await freshResolutionOf(citingDecisionId));
      return stored;
    };

    // R1: a citing decision classifies its citations while the decision that
    // answers them is written and drains its arrivals. Whichever commits
    // second must see the other: the citing write reads the holder, or the
    // holder's drain reopens the citation. Neither may leave it unmatched.
    // The citing write leaves its own arrivals queued (a page); the holder
    // drains in its own transaction, the window the lost reopen needs.
    // timeout: Six schedules of two real pipeline writes, each read back and re-resolved.
    test("R1 lost reopen: a citation and the decision it names converge in every interleaving", async () => {
      // A fresh docket per schedule: an earlier schedule's holder stays live.
      let docket = freshDocketNumber();
      let cited = `7 Cdo ${docket}/2019`;
      let citing = { id: createSafeId<"caseLawSource">() };
      let holder = { id: createSafeId<"caseLawSource">() };
      const results = await withInterleaving({
        databaseUrl,
        reset: async () => {
          docket = freshDocketNumber();
          cited = `7 Cdo ${docket}/2019`;
          citing = await createSource("r1-citing");
          holder = await createSource("r1-holder");
        },
        a: {
          steps: [
            {
              name: "write-citing",
              run: async (tx) =>
                await store(
                  participant(tx),
                  citing.id,
                  decisionInput({
                    sourceDocumentId: "citing",
                    caseNumber: `21 Cdo ${docket}/2025`,
                    decisionDate: "2025-03-01",
                    text: `Podle rozhodnutí sp. zn. ${cited} je závěr shodný.`,
                  }),
                ),
            },
          ],
        },
        b: {
          steps: [
            {
              name: "write-holder",
              run: async (tx) =>
                await store(
                  participant(tx),
                  holder.id,
                  decisionInput({
                    sourceDocumentId: "holder",
                    caseNumber: cited,
                    decisionDate: "2019-06-01",
                    text: "Dovolání se zamítá.",
                  }),
                  { drain: true },
                ),
            },
          ],
        },
        readState: async () => {
          const citingId = await decisionIdOf(citing.id, "citing");
          return {
            holderId: await decisionIdOf(holder.id, "holder"),
            citations: await convergedCitationsOf(citingId),
          };
        },
        invariant: (result) => {
          committedBoth(result);
          expect(result.state.citations).toEqual([
            {
              id: expect.any(String),
              status: CITATION_RESOLUTION_STATUS.RESOLVED,
              citedDecisionId: result.state.holderId,
            },
          ]);
        },
        timeoutMs: 20_000,
      });
      expect(results).toHaveLength(6);
      expect(results.some(({ blocked }) => blocked.length > 0)).toBe(true);
    }, 180_000);

    // R1, second holder: a key that had one holder gains another while a
    // citation of it is classified. The ambiguity must not be lost either way.
    // timeout: Six schedules of two real pipeline writes, each read back and re-resolved.
    test("R1 ambiguity flip: a second holder and a new citation converge in every interleaving", async () => {
      let docket = freshDocketNumber();
      let cited = `7 Cdo ${docket}/2019`;
      let citing = { id: createSafeId<"caseLawSource">() };
      let second = { id: createSafeId<"caseLawSource">() };
      const results = await withInterleaving({
        databaseUrl,
        reset: async () => {
          docket = freshDocketNumber();
          cited = `7 Cdo ${docket}/2019`;
          const first = await createSource("r1b-first");
          citing = await createSource("r1b-citing");
          second = await createSource("r1b-second");
          await store(
            scopedDb,
            first.id,
            decisionInput({
              sourceDocumentId: "first",
              caseNumber: cited,
              decisionDate: "2019-06-01",
              text: "Dovolání se zamítá.",
            }),
          );
        },
        a: {
          steps: [
            {
              name: "write-citing",
              run: async (tx) =>
                await store(
                  participant(tx),
                  citing.id,
                  decisionInput({
                    sourceDocumentId: "citing",
                    caseNumber: `21 Cdo ${docket}/2025`,
                    decisionDate: "2025-03-01",
                    text: `Podle rozhodnutí sp. zn. ${cited} je závěr shodný.`,
                  }),
                ),
            },
          ],
        },
        b: {
          steps: [
            {
              name: "write-second-holder",
              run: async (tx) =>
                await store(
                  participant(tx),
                  second.id,
                  decisionInput({
                    sourceDocumentId: "second",
                    caseNumber: cited,
                    decisionDate: "2019-06-01",
                    text: "Dovolání se odmítá.",
                  }),
                  { drain: true },
                ),
            },
          ],
        },
        readState: async () =>
          await convergedCitationsOf(await decisionIdOf(citing.id, "citing")),
        invariant: (result) => {
          committedBoth(result);
          // Two holders of one key: the citation is left unlinked.
          expect(result.state).toEqual([
            {
              id: expect.any(String),
              status: CITATION_RESOLUTION_STATUS.AMBIGUOUS,
              citedDecisionId: null,
            },
          ]);
        },
        timeoutMs: 20_000,
      });
      expect(results).toHaveLength(6);
    }, 180_000);

    // R2: every graph writer admits the graph before its first decision row
    // lock. A refresh and a writer that locks the same row through the row
    // owner commit in every interleaving. The opposite order would deadlock
    // with the refresh; the control shows the lock owners refuse it before
    // its graph lock is asked for, so the refresh commits.
    for (const rowFirstControl of [false, true]) {
      // timeout: Real transactions wait on each other's locks.
      test(
        rowFirstControl
          ? "R2 control: taking the graph after the row is refused before it can deadlock with a refresh"
          : "R2 row-vs-graph: a refresh and a row-locking graph writer commit in every interleaving",
        async () => {
          let refresh: DecisionRowWrite | undefined;
          const results = await withInterleaving({
            databaseUrl,
            reset: async () => {
              const source = await createSource("r2");
              const caseNumber = `21 Cdo ${freshDocketNumber()}/2025`;
              const input = (text: string) =>
                decisionInput({
                  sourceDocumentId: "refreshed",
                  caseNumber,
                  decisionDate: "2025-03-01",
                  text,
                });
              await store(scopedDb, source.id, input("Dovolání se zamítá."));
              refresh = await prepareWrite(
                source.id,
                input("Dovolání se zamítá, neboť není přípustné."),
                { refresh: true },
              );
            },
            a: {
              steps: [
                {
                  name: "refresh",
                  run: async (tx) => {
                    const written = await writeDecisionRowWithSlug(
                      participant(tx),
                      refresh ?? panic("Refresh fixture not prepared"),
                    );
                    if (written.isErr()) {
                      throw written.error;
                    }
                  },
                },
              ],
            },
            b: {
              steps: rowFirstControl
                ? [
                    {
                      name: "row",
                      run: async (tx) => {
                        await lockCaseLawDecisionRows({
                          tx,
                          decisionIds: [
                            (refresh ?? panic("Refresh fixture not prepared"))
                              .decisionId,
                          ],
                        });
                      },
                    },
                    {
                      name: "graph",
                      run: async (tx) =>
                        await runCitationGraphTransaction(
                          participant(tx),
                          async () => undefined,
                        ),
                    },
                  ]
                : [
                    {
                      name: "graph-then-row",
                      run: async (tx) =>
                        await runCitationGraphTransaction(
                          participant(tx),
                          async (graph) => {
                            await lockCaseLawDecisionRows({
                              tx: graph,
                              decisionIds: [
                                (
                                  refresh ??
                                  panic("Refresh fixture not prepared")
                                ).decisionId,
                              ],
                            });
                          },
                        ),
                    },
                  ],
            },
            ...(rowFirstControl
              ? {
                  schedules: [
                    [
                      "b.row",
                      "a.refresh",
                      "b.graph",
                      "a.commit",
                      "b.commit",
                    ] satisfies InterleavingToken[],
                  ],
                }
              : {}),
            readState: async () => undefined,
            invariant: (result) => {
              if (!rowFirstControl) {
                committedBoth(result);
                return;
              }
              const { a: refreshed, b: inverted } = result.outcomes;
              expect(refreshed.status).toBe("committed");
              expect(inverted.status).toBe("app-error");
              expect(
                inverted.status === "committed" ? "" : String(inverted.error),
              ).toContain(
                "Take the citationGraph lock before the decisionRows lock",
              );
            },
            timeoutMs: 20_000,
          });
          expect(results).toHaveLength(rowFirstControl ? 1 : 6);
          expect(results.some(({ blocked }) => blocked.length > 0)).toBe(true);
        },
        120_000,
      );
    }

    // R3: the standing walk reads its cursor, settles a batch and writes the
    // cursor in one graph transaction. An overlapping replica either declines
    // or continues from the committed position; it never writes back a
    // position it read before another walk committed.
    // timeout: Six schedules of two real walk transactions over a seeded decision.
    test("R3 walk cursor: overlapping walks leave the last committed batch's position", async () => {
      const saved = await db
        .select()
        .from(caseLawCitationResolutionProgress)
        .where(
          eq(
            caseLawCitationResolutionProgress.scope,
            CITATION_RESOLUTION_SCOPE.GLOBAL,
          ),
        );
      const batches: Record<"a" | "b", CitationResolutionBatch | null> = {
        a: null,
        b: null,
      };
      const walk =
        (actor: "a" | "b") =>
        async (tx: Transaction): Promise<void> => {
          batches[actor] = await tryResolveCitationBatch(participant(tx), {
            limit: 2,
          });
        };
      const readCursor = async (): Promise<{
        citingDecisionId: string | null;
        citationId: string | null;
      } | null> =>
        (
          await db
            .select({
              citingDecisionId:
                caseLawCitationResolutionProgress.cursorCitingDecisionId,
              citationId: caseLawCitationResolutionProgress.cursorCitationId,
            })
            .from(caseLawCitationResolutionProgress)
            .where(
              eq(
                caseLawCitationResolutionProgress.scope,
                CITATION_RESOLUTION_SCOPE.GLOBAL,
              ),
            )
        ).at(0) ?? null;
      try {
        const results = await withInterleaving({
          databaseUrl,
          reset: async () => {
            batches.a = null;
            batches.b = null;
            const source = await createSource("r3");
            const citingText = Array.from(
              { length: 5 },
              (_, index) =>
                `sp. zn. ${index + 3} Cdo ${freshDocketNumber()}/2019`,
            ).join(", ");
            await store(
              scopedDb,
              source.id,
              decisionInput({
                sourceDocumentId: "walked",
                caseNumber: `21 Cdo ${freshDocketNumber()}/2025`,
                decisionDate: "2025-03-01",
                text: `Podle rozhodnutí ${citingText} je závěr shodný.`,
              }),
            );
            const citingId = await decisionIdOf(source.id, "walked");
            // Pending rows give both walks work, wherever the cursor is.
            await db
              .update(caseLawCitations)
              .set({
                resolutionStatus: CITATION_RESOLUTION_STATUS.PENDING,
                citedDecisionId: null,
                resolutionRuleId: null,
              })
              .where(eq(caseLawCitations.citingDecisionId, citingId));
            await db
              .delete(caseLawCitationResolutionProgress)
              .where(
                eq(
                  caseLawCitationResolutionProgress.scope,
                  CITATION_RESOLUTION_SCOPE.GLOBAL,
                ),
              );
          },
          a: { steps: [{ name: "walk", run: walk("a") }] },
          b: { steps: [{ name: "walk", run: walk("b") }] },
          readState: readCursor,
          invariant: (result) => {
            committedBoth(result);
            const commits = result.executed.filter((token) =>
              token.endsWith(".commit"),
            );
            const walked = commits
              .map((token) => (token.startsWith("a.") ? "a" : "b"))
              .map((actor) => batches[actor])
              .filter((batch) => batch !== null);
            expect(walked.length).toBeGreaterThan(0);
            const last = walked.at(-1) ?? panic("No walk committed");
            expect(result.state).toEqual(
              last.scanned === 0 || last.cursor === null
                ? { citingDecisionId: null, citationId: null }
                : last.cursor,
            );
          },
          timeoutMs: 20_000,
        });
        expect(results).toHaveLength(6);
      } finally {
        // The walk's position is shared by the worker database: put it back.
        await db.transaction(async (tx) => {
          await tx
            .delete(caseLawCitationResolutionProgress)
            .where(
              eq(
                caseLawCitationResolutionProgress.scope,
                CITATION_RESOLUTION_SCOPE.GLOBAL,
              ),
            );
          if (saved.length > 0) {
            await tx.insert(caseLawCitationResolutionProgress).values(saved);
          }
        });
      }
    }, 120_000);

    // R4: two posts of one decision from a source that attaches to held
    // decisions, both past the attach step with no host found (as two
    // workers are once that step commits). The write rechecks after graph
    // admission (decision-row.ts), so the second post never creates a
    // second row. Both writes are prepared outside the graph, as the
    // pipeline prepares them, so the actors race only the row write. The posts
    // share no source document or fallback identity: with ordinary writers
    // shared, only their exclusive admission orders them.
    /** Run with ordinary graph writers admitted in `gate` mode, then restore it. */
    const withGraphGate = async <T>(
      gate: "exclusive" | "shared",
      run: () => Promise<T>,
    ): Promise<T> => {
      const restoreGate = setCitationGraphGateModeForTesting(gate);
      try {
        return await run();
      } finally {
        restoreGate();
      }
    };

    for (const gate of ["exclusive", "shared"] as const) {
      // timeout: Six schedules of two real decision writes that wait on each other's locks.
      test(`R4 duplicate decision (graph gate ${gate}): two publisher posts of one decision leave one row`, async () => {
        let collection = { id: createSafeId<"caseLawSource">() };
        const writes: Record<"a" | "b", DecisionRowWrite | undefined> = {
          a: undefined,
          b: undefined,
        };
        const statuses: Record<"a" | "b", DecisionRowWriteStatus | undefined> =
          {
            a: undefined,
            b: undefined,
          };
        const post = (sourceDocumentId: string, docket: number) =>
          decisionInput({
            sourceDocumentId,
            caseNumber: `2 Cdon ${docket}/97`,
            decisionDate: "1999-05-20",
            ecli: `ECLI:CZ:NS:1999:2.CDON.${docket}.97.1`,
            text: `Sbírkový text ${sourceDocumentId}.`,
            metadata: {
              [COLLECTION_METADATA_KEY]: {
                number: 9,
                year: 1971,
                legalSentence: "Právní věta.",
              },
            },
          });
        const write = (actor: "a" | "b") => ({
          name: "post",
          run: async (tx: Transaction) => {
            const written = await writeDecisionRowWithSlug(
              participant(tx),
              writes[actor] ?? panic("Post fixture not prepared"),
            );
            if (written.isErr()) {
              throw written.error;
            }
            statuses[actor] = written.value;
          },
        });
        const results = await withGraphGate(
          gate,
          async () =>
            await withInterleaving({
              databaseUrl,
              reset: async () => {
                statuses.a = undefined;
                statuses.b = undefined;
                const docket = freshDocketNumber();
                const host = await createSource("r4-host");
                collection = await createSource("r4-collection");
                const heldDecision = collectionDeclaration(host.adapterKey);
                writes.a = await prepareWrite(
                  collection.id,
                  post("9586", docket),
                  {
                    refresh: false,
                    heldDecision,
                  },
                );
                writes.b = await prepareWrite(
                  collection.id,
                  post("9587", docket),
                  {
                    refresh: false,
                    heldDecision,
                  },
                );
              },
              a: { steps: [write("a")] },
              b: { steps: [write("b")] },
              readState: async () => ({
                rows: await db
                  .select({ id: caseLawDecisions.id })
                  .from(caseLawDecisions)
                  .where(eq(caseLawDecisions.sourceId, collection.id)),
                statuses: new Set([statuses.a, statuses.b]),
              }),
              invariant: (result) => {
                committedBoth(result);
                expect(result.state).toEqual({
                  rows: [{ id: expect.any(String) }],
                  statuses: new Set([
                    DECISION_ROW_WRITE_STATUS.APPLIED,
                    DECISION_ROW_WRITE_STATUS.IDENTITY_MOVED,
                  ]),
                });
              },
              timeoutMs: 20_000,
            }),
        );
        expect(results).toHaveLength(6);
        // The overlapping schedules wait: the posts are ordered, not lucky.
        expect(results.some(({ blocked }) => blocked.length > 0)).toBe(true);
      }, 120_000);
    }

    // A held-check post decides from the host match's misses, so it is
    // admitted exclusive whatever mode ordinary writers take. With ordinary
    // writers shared, a host insert and a post of one decision still run one
    // after the other: a post that starts after the host waits for it and
    // moves to its row; one that starts first creates its own.
    // timeout: Six schedules of two real decision writes that wait on each other's locks.
    test("a host insert and a held-check post of one decision serialize with ordinary writers shared", async () => {
      let collection = { id: createSafeId<"caseLawSource">() };
      let hostWrite: DecisionRowWrite | undefined;
      let postWrite: DecisionRowWrite | undefined;
      let postStatus: DecisionRowWriteStatus | undefined;
      const decision = (
        sourceDocumentId: string,
        docket: number,
        collected: boolean,
      ) =>
        decisionInput({
          sourceDocumentId,
          caseNumber: `2 Cdon ${docket}/97`,
          decisionDate: "1999-05-20",
          ecli: `ECLI:CZ:NS:1999:2.CDON.${docket}.97.1`,
          text: `Text ${sourceDocumentId}.`,
          metadata: collected
            ? {
                [COLLECTION_METADATA_KEY]: {
                  number: 9,
                  year: 1971,
                  legalSentence: "Právní věta.",
                },
              }
            : {},
        });
      const step = (
        name: string,
        write: () => DecisionRowWrite | undefined,
        settle: (status: DecisionRowWriteStatus) => void,
      ) => ({
        name,
        run: async (tx: Transaction) => {
          const written = await writeDecisionRowWithSlug(
            participant(tx),
            write() ?? panic("Write fixture not prepared"),
          );
          if (written.isErr()) {
            throw written.error;
          }
          settle(written.value);
        },
      });
      const results = await withGraphGate(
        "shared",
        async () =>
          await withInterleaving({
            databaseUrl,
            reset: async () => {
              postStatus = undefined;
              const docket = freshDocketNumber();
              const host = await createSource("serial-host");
              collection = await createSource("serial-post");
              hostWrite = await prepareWrite(
                host.id,
                decision("7100", docket, false),
                {
                  refresh: false,
                },
              );
              postWrite = await prepareWrite(
                collection.id,
                decision("7101", docket, true),
                {
                  refresh: false,
                  heldDecision: collectionDeclaration(host.adapterKey),
                },
              );
            },
            a: {
              steps: [
                step(
                  "host",
                  () => hostWrite,
                  () => undefined,
                ),
              ],
            },
            b: {
              steps: [
                step(
                  "post",
                  () => postWrite,
                  (status) => {
                    postStatus = status;
                  },
                ),
              ],
            },
            readState: async () => ({
              postRows: (
                await db
                  .select({ id: caseLawDecisions.id })
                  .from(caseLawDecisions)
                  .where(eq(caseLawDecisions.sourceId, collection.id))
              ).length,
              postStatus,
            }),
            invariant: (result) => {
              committedBoth(result);
              const hostFirst =
                result.schedule.indexOf("a.host") <
                result.schedule.indexOf("b.post");
              expect(result.state).toEqual(
                hostFirst
                  ? {
                      postRows: 0,
                      postStatus: DECISION_ROW_WRITE_STATUS.IDENTITY_MOVED,
                    }
                  : {
                      postRows: 1,
                      postStatus: DECISION_ROW_WRITE_STATUS.APPLIED,
                    },
              );
            },
            timeoutMs: 20_000,
          }),
      );
      expect(results).toHaveLength(6);
      // The overlapping schedules wait: the writes are ordered, not lucky.
      expect(results.some(({ blocked }) => blocked.length > 0)).toBe(true);
    }, 120_000);

    /** Live decisions of one source, written bare as the guard tests do. */
    const seedBareDecisions = async (label: string, count: number) => {
      const source = await createSource(label);
      const ids = Array.from({ length: count }, () =>
        createSafeId<"caseLawDecision">(),
      );
      await db.insert(caseLawDecisions).values(
        ids.map((id) => ({
          id,
          sourceId: source.id,
          country: "CZE",
          court: COURT,
          language: "cs",
          caseNumber: id,
        })),
      );
      return { sourceId: source.id, ids };
    };

    // The standing walk and drains take the graph exclusive while ordinary
    // writers hold it shared. A queued exclusive request goes ahead of every
    // shared request made after it, so writers that keep arriving cannot
    // starve the walk the way they starve a single try of the lock.
    // timeout: Ten sessions on pools of their own, a few round trips each.
    test("a walk queued behind shared writers runs before the writers that arrive after it", async () => {
      const WRITERS = 4;
      await withGraphGate("shared", async () => {
        await withGatedTestClients(databaseUrl, async ({ openClient }) => {
          const observer = openClient().sql;
          const session = async () => {
            const client = openClient();
            const [row] = await client.sql<
              { pid: number }[]
            >`SELECT pg_backend_pid() AS pid`;
            const transact: ScopedDb = async (callback) =>
              await client.db.transaction(async (tx) => await callback(tx));
            return { pid: row?.pid ?? panic("No backend pid"), transact };
          };
          const early = await Promise.all(
            Array.from({ length: WRITERS }, session),
          );
          const late = await Promise.all(
            Array.from({ length: WRITERS }, session),
          );
          const walker = await session();
          const admitted: string[] = [];
          const release = deferred();
          const started: Promise<unknown>[] = [];
          try {
            const holding = early.map(() => deferred());
            const earlyRuns = early.map(
              async ({ transact }, index) =>
                await runCitationGraphTransaction(transact, async () => {
                  admitted.push(`early-${index}`);
                  holding[index]?.resolve();
                  await release.promise;
                }),
            );
            started.push(...earlyRuns);
            // A writer that fails before it holds the gate fails the test
            // here instead of leaving it waiting.
            await Promise.all(
              earlyRuns.map(
                async (run, index) =>
                  await Promise.race([
                    holding[index]?.promise ?? panic("No holder signal"),
                    run,
                  ]),
              ),
            );
            // The wait outlasts the barriers below on a loaded runner; the
            // order under test does not depend on its length.
            const walk = queueCitationGraphTransaction(
              walker.transact,
              async () => {
                admitted.push("walk");
                return "walked";
              },
              { waitMs: 50_000 },
            );
            started.push(walk);
            for (const { pid } of early) {
              // db-await-in-loop: one catalog barrier per holder the walk queues behind.
              await waitForBlockedPid(observer, {
                waitingPid: walker.pid,
                holdingPid: pid,
              });
            }
            const lateRuns = late.map(
              async ({ transact }, index) =>
                await runCitationGraphTransaction(transact, async () => {
                  admitted.push(`late-${index}`);
                }),
            );
            started.push(...lateRuns);
            for (const { pid } of late) {
              // db-await-in-loop: one catalog barrier per writer queued behind the walk.
              await waitForBlockedPid(observer, {
                waitingPid: pid,
                holdingPid: walker.pid,
              });
            }
            release.resolve();
            expect(await walk).toBe("walked");
            await Promise.all([...earlyRuns, ...lateRuns]);
          } finally {
            release.resolve();
            await Promise.allSettled(started);
          }
          expect(admitted.indexOf("walk")).toBe(WRITERS);
          expect(admitted.slice(0, WRITERS).toSorted()).toEqual(
            early.map((_, index) => `early-${index}`).toSorted(),
          );
          expect(admitted.slice(WRITERS + 1).toSorted()).toEqual(
            late.map((_, index) => `late-${index}`).toSorted(),
          );
        });
      });
    }, 60_000);

    // R5: retirement registers the alias, then deletes the row; a worker that
    // resolved the UUID before retirement inserts it again. The trigger lock
    // orders the insert's alias check after the retirement in both orders.
    // timeout: Ten schedules of real transactions that wait on the trigger lock.
    test("R5 retired UUID: a stale insert never revives a retired decision, in both orders", async () => {
      let fixture: {
        sourceId: SafeId<"caseLawSource">;
        ids: SafeId<"caseLawDecision">[];
      } = {
        sourceId: createSafeId<"caseLawSource">(),
        ids: [],
      };
      const retiredId = () => fixture.ids.at(0) ?? panic("Retired id unset");
      const survivorId = () => fixture.ids.at(1) ?? panic("Survivor unset");
      const results = await withInterleaving({
        databaseUrl,
        reset: async () => {
          fixture = await seedBareDecisions("r5", 2);
        },
        a: {
          steps: [
            {
              name: "alias",
              run: async (tx) =>
                await tx.execute(sql`INSERT INTO case_law_decision_aliases
                    (retired_decision_id, canonical_decision_id, pair_kind)
                    VALUES (${retiredId()}::uuid, ${survivorId()}::uuid, 'republished')`),
            },
            {
              name: "delete",
              run: async (tx) =>
                await tx.execute(
                  sql`DELETE FROM case_law_decisions WHERE id = ${retiredId()}::uuid`,
                ),
            },
          ],
        },
        b: {
          steps: [
            {
              name: "stale-insert",
              run: async (tx) =>
                await tx.execute(sql`INSERT INTO case_law_decisions
                    (id, source_id, country, court, language, case_number)
                    VALUES (${retiredId()}::uuid, ${fixture.sourceId}::uuid,
                      'CZE', ${COURT}, 'cs', ${retiredId()})
                    ON CONFLICT DO NOTHING`),
            },
          ],
        },
        readState: async () => ({
          live: await db
            .select({ id: caseLawDecisions.id })
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.id, retiredId())),
          aliases: await db
            .select({ canonical: caseLawDecisionAliases.canonicalDecisionId })
            .from(caseLawDecisionAliases)
            .where(eq(caseLawDecisionAliases.retiredDecisionId, retiredId())),
        }),
        invariant: ({ outcomes, state }) => {
          expect(outcomes.a).toEqual({ status: "committed" });
          if (outcomes.b.status !== "committed") {
            expect(outcomes.b.status).toBe("app-error");
            expect(getPgErrorCode(outcomes.b.error)).toBe("23514");
          }
          expect(state).toEqual({
            live: [],
            aliases: [{ canonical: survivorId() }],
          });
        },
        timeoutMs: 15_000,
      });
      expect(results).toHaveLength(10);
      expect(results.some(({ blocked }) => blocked.length > 0)).toBe(true);
    }, 120_000);

    // Alias writes validate against committed aliases only while they are
    // serialized: two concurrent writes could otherwise close a cycle or
    // retire a decision another alias still points at.
    for (const [shape, second] of [
      ["cycle", [1, 0]],
      ["chain onto a retired target", [2, 0]],
      ["chain under a new retirement", [1, 2]],
    ] as const) {
      // timeout: Six schedules of real transactions that wait on the trigger lock.
      test(`alias ${shape}: concurrent alias writes never leave a cycle or a chain`, async () => {
        let fixture: {
          sourceId: SafeId<"caseLawSource">;
          ids: SafeId<"caseLawDecision">[];
        } = {
          sourceId: createSafeId<"caseLawSource">(),
          ids: [],
        };
        const id = (index: number) =>
          fixture.ids.at(index) ?? panic("Alias fixture id unset");
        const alias = (retired: number, canonical: number) => ({
          name: "alias",
          run: async (tx: Transaction) =>
            await tx.execute(sql`INSERT INTO case_law_decision_aliases
                (retired_decision_id, canonical_decision_id, pair_kind)
                VALUES (${id(retired)}::uuid, ${id(canonical)}::uuid, 'republished')`),
        });
        const results = await withInterleaving({
          databaseUrl,
          reset: async () => {
            fixture = await seedBareDecisions("alias", 3);
          },
          a: { steps: [alias(0, 1)] },
          b: { steps: [alias(second[0], second[1])] },
          readState: async () =>
            await db
              .select({
                retired: caseLawDecisionAliases.retiredDecisionId,
                canonical: caseLawDecisionAliases.canonicalDecisionId,
              })
              .from(caseLawDecisionAliases)
              .where(
                inArray(caseLawDecisionAliases.retiredDecisionId, fixture.ids),
              ),
          invariant: ({ outcomes, state }) => {
            const committed = Object.values(outcomes).filter(
              ({ status }) => status === "committed",
            );
            expect(committed.length).toBeGreaterThan(0);
            for (const outcome of Object.values(outcomes)) {
              if (outcome.status !== "committed") {
                expect(outcome.status).toBe("app-error");
                expect(getPgErrorCode(outcome.error)).toBe("23514");
              }
            }
            const retired = new Set(state.map(({ retired: r }) => r));
            expect(
              state.filter(({ canonical }) => retired.has(canonical)),
            ).toEqual([]);
          },
          timeoutMs: 15_000,
        });
        expect(results).toHaveLength(6);
      }, 120_000);
    }

    /** Whatever rules the database holds, the citation starts unlabelled. */
    const unlabel = async (citationId: SafeId<"caseLawCitation">) => {
      await db
        .update(caseLawCitations)
        .set({
          polarity: null,
          polarityRuleId: null,
          polaritySource: null,
          polarityClassifierVersion: null,
          polarityEvidenceWindows: null,
          polarityConfidence: null,
        })
        .where(eq(caseLawCitations.id, citationId));
    };

    // Polarity is persisted against the text revision it classified. A
    // refresh that changes the text and commits first must make the fence
    // refuse it; one that commits after leaves the classification applied.
    // timeout: Six schedules of a real refresh and persist that wait on each other's locks.
    test("polarity revision fence: a classification never lands on text it did not read", async () => {
      let refresh: DecisionRowWrite | undefined;
      let citationId: SafeId<"caseLawCitation"> | undefined;
      let revision: Parameters<typeof persistPolarity>[0]["textRevision"] = {
        contentHash: null,
        sections: null,
      };
      let applied: number | undefined;
      const results = await withInterleaving({
        databaseUrl,
        reset: async () => {
          applied = undefined;
          const source = await createSource("polarity");
          const docket = freshDocketNumber();
          const input = (text: string) =>
            decisionInput({
              sourceDocumentId: "citing",
              caseNumber: `21 Cdo ${docket}/2025`,
              decisionDate: "2025-03-01",
              text,
            });
          const cited = `sp. zn. 7 Cdo ${freshDocketNumber()}/2019`;
          await store(
            scopedDb,
            source.id,
            input(`Podle rozhodnutí ${cited} je závěr shodný.`),
          );
          const citingId = await decisionIdOf(source.id, "citing");
          citationId =
            (await citationsOf(citingId)).at(0)?.id ??
            panic("Polarity fixture has no citation");
          await unlabel(citationId);
          const row =
            (
              await db
                .select({
                  contentHash: caseLawDecisions.contentHash,
                  sections: caseLawDecisions.sections,
                })
                .from(caseLawDecisions)
                .where(eq(caseLawDecisions.id, citingId))
            ).at(0) ?? panic("Polarity fixture decision absent");
          revision = row;
          refresh = await prepareWrite(
            source.id,
            input(
              `Podle rozhodnutí ${cited} je závěr shodný, a proto se dovolání zamítá.`,
            ),
            { refresh: true },
          );
        },
        a: {
          steps: [
            {
              name: "persist",
              run: async (tx) => {
                const persisted = await persistPolarity({
                  citationId: citationId ?? panic("Citation unset"),
                  textRevision: revision,
                  result: {
                    polarity: POLARITY.NEGATIVE,
                    ruleId: null,
                    source: "llm",
                    classifierVersion: "graph-lock-race",
                    evidenceWindows: [{ start: 0, end: 10 }],
                    citedPart: "not-stated",
                    confidence: 1,
                  },
                  scopedDb: participant(tx),
                });
                applied = persisted.applied;
              },
            },
          ],
        },
        b: {
          steps: [
            {
              name: "refresh",
              run: async (tx) => {
                const written = await writeDecisionRowWithSlug(
                  participant(tx),
                  refresh ?? panic("Refresh fixture not prepared"),
                );
                if (written.isErr()) {
                  throw written.error;
                }
              },
            },
          ],
        },
        readState: async () => ({
          applied,
          // What the citation holds after both: null when the refresh
          // replaced the row, else its stored classifier version.
          stored:
            (
              await db
                .select({
                  version: caseLawCitations.polarityClassifierVersion,
                })
                .from(caseLawCitations)
                .where(
                  eq(
                    caseLawCitations.id,
                    citationId ?? panic("Citation unset"),
                  ),
                )
            ).at(0)?.version ?? null,
        }),
        invariant: (result) => {
          committedBoth(result);
          expect(result.state.applied).toBe(
            serializedFirst(result, "a.persist", "b.refresh") === "a" ? 1 : 0,
          );
        },
        timeoutMs: 20_000,
      });
      expect(results).toHaveLength(6);
      // Every schedule ends as the serial run of the same order does: an
      // overlap neither loses an applied classification nor keeps a refused
      // one. Each order includes its serial schedule.
      for (const first of ["a", "b"] as const) {
        const ended = results
          .filter(
            (result) =>
              serializedFirst(result, "a.persist", "b.refresh") === first,
          )
          .map(({ state }) => state);
        expect(ended.length).toBeGreaterThan(0);
        expect(new Set(ended.map((state) => JSON.stringify(state))).size).toBe(
          1,
        );
      }
    }, 120_000);

    /** An unlabelled citation, and a rule a run loaded before the race. */
    const ruleVerdictFixture = async () => {
      const source = await createSource("rule-verdict");
      const docket = freshDocketNumber();
      await store(
        scopedDb,
        source.id,
        decisionInput({
          sourceDocumentId: "citing",
          caseNumber: `21 Cdo ${docket}/2025`,
          decisionDate: "2025-03-01",
          text: `Podle rozhodnutí sp. zn. 7 Cdo ${freshDocketNumber()}/2019 je závěr shodný.`,
        }),
      );
      const citingId = await decisionIdOf(source.id, "citing");
      const citationId =
        (await citationsOf(citingId)).at(0)?.id ??
        panic("Rule verdict fixture has no citation");
      await unlabel(citationId);
      const textRevision =
        (
          await db
            .select({
              contentHash: caseLawDecisions.contentHash,
              sections: caseLawDecisions.sections,
            })
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.id, citingId))
        ).at(0) ?? panic("Rule verdict fixture decision absent");
      const ruleId =
        (
          await db
            .insert(caseLawPolarityRules)
            .values({
              // Matches no text, so no other suite's citation is read by it.
              pattern: `graph-lock-race-${Bun.randomUUIDv7()}`,
              kind: POLARITY_RULE_KIND.STANCE,
              polarity: POLARITY.NEGATIVE,
              language: "cs",
              source: RULE_SOURCE.MANUAL,
            })
            .returning({ id: caseLawPolarityRules.id })
        ).at(0)?.id ?? panic("Rule verdict fixture has no rule");
      createdRules.push(ruleId);
      return { citationId, ruleId, textRevision };
    };
    type RuleVerdictFixture = Awaited<ReturnType<typeof ruleVerdictFixture>>;

    const persistRuleVerdict = async (
      tx: Transaction,
      { citationId, ruleId, textRevision }: RuleVerdictFixture,
    ) =>
      await persistPolarity({
        citationId,
        textRevision,
        result: {
          polarity: POLARITY.NEGATIVE,
          ruleId,
          source: "regex",
          classifierVersion: "graph-lock-race",
          evidenceWindows: [{ start: 0, end: 10 }],
          citedPart: "not-stated",
          confidence: 1,
        },
        scopedDb: participant(tx),
      });

    // A run loads its rules once. A rule retired while it works must not be
    // named by a label that the retirement's sweep has already passed.
    // Production retires the rule and commits before the sweep runs; here both
    // share actor `b` under the shared graph gate so the row lock on the rule
    // is what orders them rather than the exclusive graph gate.
    // timeout: Ten schedules that wait on each other's row locks.
    test("a retired rule's verdict never outlives the sweep that follows it", async () => {
      let fixture: RuleVerdictFixture | undefined;
      let applied: number | undefined;
      const current = () => fixture ?? panic("Rule verdict fixture unset");
      const results = await withGraphGate(
        "shared",
        async () =>
          await withInterleaving({
            databaseUrl,
            reset: async () => {
              applied = undefined;
              fixture = await ruleVerdictFixture();
            },
            a: {
              steps: [
                {
                  name: "persist",
                  run: async (tx) => {
                    ({ applied } = await persistRuleVerdict(tx, current()));
                  },
                },
              ],
            },
            b: {
              steps: [
                {
                  name: "retire",
                  run: async (tx) =>
                    await tx
                      .update(caseLawPolarityRules)
                      .set({ source: RULE_SOURCE.RETIRED })
                      .where(eq(caseLawPolarityRules.id, current().ruleId)),
                },
                {
                  name: "sweep",
                  run: async (tx) =>
                    await resetRetiredRuleVerdicts(
                      { transaction: async (run) => await run(tx) },
                      [current().ruleId],
                    ),
                },
              ],
            },
            readState: async () => ({
              applied,
              ruleId: (
                await db
                  .select({ ruleId: caseLawCitations.polarityRuleId })
                  .from(caseLawCitations)
                  .where(eq(caseLawCitations.id, current().citationId))
              ).at(0)?.ruleId,
            }),
            invariant: (result) => {
              committedBoth(result);
              expect(result.state).toEqual({
                applied:
                  serializedFirst(result, "a.persist", "b.retire") === "a"
                    ? 1
                    : 0,
                ruleId: null,
              });
            },
            timeoutMs: 20_000,
          }),
      );
      expect(results).toHaveLength(10);
    }, 120_000);

    // Ingestion removes a decision's citations, then counts the matches of the
    // new ones on their rules. A label write that held the rule while it
    // waited for the citation would deadlock with it.
    // timeout: Ten schedules that wait on each other's row locks.
    test("a label write and a refresh lock citations before rules", async () => {
      let fixture: RuleVerdictFixture | undefined;
      const current = () => fixture ?? panic("Rule verdict fixture unset");
      const results = await withInterleaving({
        databaseUrl,
        reset: async () => {
          fixture = await ruleVerdictFixture();
        },
        a: {
          steps: [
            {
              name: "persist",
              run: async (tx) => await persistRuleVerdict(tx, current()),
            },
          ],
        },
        b: {
          steps: [
            {
              name: "remove",
              run: async (tx) =>
                await tx
                  .delete(caseLawCitations)
                  .where(eq(caseLawCitations.id, current().citationId)),
            },
            {
              name: "count",
              run: async (tx) =>
                await tx
                  .update(caseLawPolarityRules)
                  .set({ matchCount: 1 })
                  .where(eq(caseLawPolarityRules.id, current().ruleId)),
            },
          ],
        },
        readState: async () => undefined,
        invariant: committedBoth,
        timeoutMs: 20_000,
      });
      expect(results).toHaveLength(10);
    }, 120_000);

    // Lock modes. The probe reads, on a second session, the advisory locks
    // the first holds right after a decision insert, before it commits.
    type ObservedModes = { graph: string[]; alias: string[] };
    const graphLockAddress = async () =>
      await runCitationGraphTransaction(scopedDb, async (tx) => {
        const held = advisoryLockModes(
          await tx.execute(
            heldAdvisoryLocksSql(sql`pg_catalog.pg_backend_pid()`),
          ),
        );
        expect(held).toHaveLength(1);
        return held.at(0) ?? panic("Graph admission held no advisory lock");
      });

    const observeInsertLockModes = async (): Promise<ObservedModes> => {
      const graph = await graphLockAddress();
      let writer: number | undefined;
      let observed: ObservedModes = { graph: [], alias: [] };
      let source = { id: createSafeId<"caseLawSource">() };
      await withInterleaving({
        databaseUrl,
        reset: async () => {
          source = await createSource("modes");
        },
        a: {
          steps: [
            {
              name: "insert",
              run: async (tx) => {
                const pid = executedRows(
                  await tx.execute(
                    sql`SELECT pg_catalog.pg_backend_pid() AS pid`,
                  ),
                ).at(0);
                writer =
                  isRecord(pid) && typeof pid["pid"] === "number"
                    ? pid["pid"]
                    : panic("Writer backend pid unreadable");
                await store(
                  participant(tx),
                  source.id,
                  decisionInput({
                    sourceDocumentId: "inserted",
                    caseNumber: `21 Cdo ${freshDocketNumber()}/2025`,
                    decisionDate: "2025-03-01",
                    text: "Dovolání se zamítá.",
                  }),
                );
              },
            },
          ],
        },
        b: {
          steps: [
            {
              name: "probe",
              run: async (tx) => {
                const held = advisoryLockModes(
                  await tx.execute(
                    heldAdvisoryLocksSql(writer ?? panic("Writer pid unset")),
                  ),
                );
                const at = (address: AdvisoryLockAddress) =>
                  held
                    .filter((lock) => sameLock(lock, address))
                    .map(({ mode }) => mode);
                observed = { graph: at(graph), alias: at(ALIAS_LOCK) };
              },
            },
          ],
        },
        schedules: [["a.insert", "b.probe", "b.commit", "a.commit"]],
        readState: async () => undefined,
        invariant: committedBoth,
        timeoutMs: 20_000,
      });
      return observed;
    };

    // timeout: A real pipeline insert held open while a second session reads its locks.
    test("the lock probe reads the graph and alias locks a decision insert holds", async () => {
      const observed = await observeInsertLockModes();
      for (const modes of [observed.graph, observed.alias]) {
        expect(modes).toHaveLength(1);
        const [mode] = modes;
        expect(["ShareLock", "ExclusiveLock"]).toContain(
          mode ?? panic("Lock probe read no mode"),
        );
      }
    }, 60_000);

    // Pending: the graph gate shared for ordinary writers. Today it is
    // exclusive, so these fail; the change that delivers it makes them plain
    // tests.
    // timeout: A real pipeline insert held open while a second session reads its locks.
    test.failing(
      "pending: an ordinary decision insert holds the graph gate shared",
      async () => {
        expect((await observeInsertLockModes()).graph).toEqual(["ShareLock"]);
      },
      60_000,
    );

    // timeout: A real pipeline insert held open while a second session reads its locks.
    test("a decision insert holds the UUID guard shared, never exclusive", async () => {
      expect((await observeInsertLockModes()).alias).toEqual(["ShareLock"]);
    }, 60_000);

    // Outside the graph gate only the UUID guard orders two decision inserts:
    // taken shared, neither waits on the other.
    // timeout: One schedule of two bare inserts held open at once.
    test("two bare inserts of unrelated decisions overlap on the UUID guard", async () => {
      let sourceId = createSafeId<"caseLawSource">();
      const insert = {
        name: "insert",
        run: async (tx: Transaction) => {
          const id = createSafeId<"caseLawDecision">();
          await tx.execute(sql`INSERT INTO case_law_decisions
              (id, source_id, country, court, language, case_number)
              VALUES (${id}::uuid, ${sourceId}::uuid, 'CZE', ${COURT}, 'cs', ${id})`);
        },
      };
      const results = await withInterleaving({
        databaseUrl,
        reset: async () => {
          sourceId = (await createSource("uuid-guard-overlap")).id;
          // A decision's first insert for a country registers the country;
          // registered up front, the two inserts share nothing but the guard.
          await db.execute(
            sql`INSERT INTO case_law_corpus_jurisdictions (country) VALUES ('CZE') ON CONFLICT DO NOTHING`,
          );
        },
        a: { steps: [insert] },
        b: { steps: [insert] },
        schedules: [["a.insert", "b.insert", "a.commit", "b.commit"]],
        readState: async () => undefined,
        invariant: (result) => {
          committedBoth(result);
          expect(result.blocked).toEqual([]);
        },
        timeoutMs: 20_000,
      });
      expect(results).toHaveLength(1);
    }, 60_000);

    // timeout: Two real pipeline inserts held open at once.
    test.failing(
      "pending: two inserts of unrelated decisions overlap",
      async () => {
        let first = { id: createSafeId<"caseLawSource">() };
        let second = { id: createSafeId<"caseLawSource">() };
        const insert = (which: () => { id: SafeId<"caseLawSource"> }) => ({
          name: "insert",
          run: async (tx: Transaction) =>
            await store(
              participant(tx),
              which().id,
              decisionInput({
                sourceDocumentId: "overlap",
                caseNumber: `21 Cdo ${freshDocketNumber()}/2025`,
                decisionDate: "2025-03-01",
                text: "Dovolání se zamítá.",
              }),
            ),
        });
        await withInterleaving({
          databaseUrl,
          reset: async () => {
            first = await createSource("overlap-a");
            second = await createSource("overlap-b");
          },
          a: { steps: [insert(() => first)] },
          b: { steps: [insert(() => second)] },
          schedules: [["a.insert", "b.insert", "a.commit", "b.commit"]],
          readState: async () => undefined,
          invariant: (result) => {
            committedBoth(result);
            expect(result.blocked).toEqual([]);
          },
          timeoutMs: 20_000,
        });
      },
      60_000,
    );
  });
}
