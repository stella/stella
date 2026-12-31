/**
 * A source that declares `HeldDecisionAttachment` enriches a decision another
 * source already holds instead of writing a second row of it. Every case runs
 * the shared pipeline against real Postgres: the host source writes its
 * decision as usual, and the declaring source's record either attaches to it,
 * becomes a decision of its own, or is parked.
 */
import { panic, Result } from "better-result";
import { afterEach, describe, expect, test } from "bun:test";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import * as v from "valibot";

import { directoryCourtIdentities } from "@stll/api-contract/court-identity";
import { EMPTY_AST } from "@stll/case-law-ingestion-core/ingestion-types";
import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import type { DecisionIdentifiers } from "@stll/legal-ast/decision-identifier";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { createSha256 } from "@stll/sha256/node";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  caseLawCitations,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawHeldDecisionAttachments,
  caseLawIngestionFailureEvidence,
  caseLawSources,
  systemAuditRuns,
} from "@/api/db/schema";
import { decisionIdsNamedBy } from "@/api/handlers/case-law/decisions/lookup-by-identity";
import { processDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import { resolveExistingDecisionPolicy } from "@/api/handlers/case-law/ingestion/pipeline/decision-existing";
import {
  DECISION_IDENTITY_OUTCOME,
  observeDecision,
  resolveDecisionIdentityTx,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-identity";
import { parkIngestionFailureTx } from "@/api/handlers/case-law/ingestion/pipeline/failure-evidence-persistence";
import { classifyObservation } from "@/api/handlers/case-law/ingestion/pipeline/observation-shape";
import {
  PROCESS_DECISION_KEPT,
  PROCESS_DECISION_STATUS,
} from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import {
  type SourceContract,
  sourceContractForAdapter,
} from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import { DECISION_REFRESH } from "@/api/handlers/case-law/ingestion/pipeline/types";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import {
  CITATION_RESOLUTION_RULE,
  CITATION_RESOLUTION_STATUS,
} from "@/api/lib/case-law/citation-resolution-status";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { selectAttachmentDocumentIds } from "@/api/lib/case-law/held-attachment-reads";
import { readHeldDecisionAttachmentCensus } from "@/api/lib/case-law/held-decision-attachment-census";
import { INGESTION_PARK_KIND } from "@/api/lib/case-law/ingestion-failure-identity";
import { readStoredListingIdentities } from "@/api/lib/case-law/stored-listing-identities";
import type { HeldDecisionAttachment } from "@/api/lib/legal-search/held-decision-attachment";
import {
  HELD_DECISION_MATCH_BASIS,
  HELD_DECISION_REVIEW,
} from "@/api/lib/legal-search/held-decision-attachment-values";
import { mirrorSourceRedistributionStep } from "@/api/lib/scheduler/tasks/case-law-source-redistribution-mirror";
import { openGatedTestDatabase } from "@/api/tests/gated-test-database";
import { WITHHELD_DESCRIPTOR } from "@/api/tests/helpers/controlled-source-row";

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const COURT =
  directoryCourtIdentities("CZE").find(({ name }) => name === "Nejvyšší soud")
    ?.name ??
  directoryCourtIdentities("CZE").at(0)?.name ??
  "Nejvyšší soud";
const DECISION_DATE = "1999-05-20";
const DOCKET = "2 Cdon 1548/97";
/** As the court's decision database spells it: a two-digit docket year. */
const HELD_ECLI = "ECLI:CZ:NS:1999:2.CDON.1548.97.1";
/** As the official collection spells the same decision: four digits. */
const COLLECTION_ECLI = "ECLI:CZ:NS:1999:2.CDON.1548.1997.1";
const REPORTER = "R 9/1971";

const COLLECTION_METADATA_KEY = "collectionEntry";

/** What a takedown leaves of a decision row, as the erasure fence writes it. */
const REDACTED = {
  redactedAt: new Date("2026-11-18T10:00:00.000Z"),
  corpusMirrorStatus: CASE_LAW_CORPUS_MIRROR_STATUS.SETTLED,
  fulltext: null,
  sections: null,
  documentAst: null,
  contentHash: null,
  sourceRaw: null,
};

const declarationFor = (
  hostKey: string,
  docketHeldUnderOtherDate: "own-row" | "park-for-review" = "park-for-review",
): HeldDecisionAttachment<string> => ({
  docketHeldUnderOtherDate,
  hostAdapterKeys: [hostKey],
  metadataKey: COLLECTION_METADATA_KEY,
  metadataSchema: v.object({
    number: v.number(),
    year: v.number(),
    legalSentence: v.string(),
  }),
  declaredIdentifierTypes: [DECISION_IDENTIFIER_TYPES.REPORTER_CITATION],
});

type ObservationOptions = {
  sourceDocumentId: string;
  ecli?: string | undefined;
  caseNumber?: string;
  decisionDate?: string;
  text?: string;
  metadata?: Record<string, unknown>;
  identifiers?: DecisionIdentifiers;
};

const observation = ({
  sourceDocumentId,
  ecli,
  caseNumber = DOCKET,
  decisionDate = DECISION_DATE,
  text = `Decision ${sourceDocumentId}`,
  metadata = {},
  identifiers,
}: ObservationOptions): IngestionResult =>
  plainTextIngestionResult({
    caseNumber,
    sourceDocumentId,
    ...(ecli === undefined ? {} : { ecli }),
    court: COURT,
    country: "CZE",
    language: "cs",
    decisionDate,
    decisionType: "judgment",
    fulltext: text,
    metadata,
    ...(identifiers === undefined ? {} : { identifiers }),
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
    rawHash: createSha256()
      .update(
        `${sourceDocumentId}\u0000${text}\u0000${JSON.stringify(metadata)}`,
      )
      .digest("hex"),
    documentAst: EMPTY_AST,
  });

const collectionEntry = ({
  sourceDocumentId = "9586",
  ecli = COLLECTION_ECLI,
  caseNumber = DOCKET,
  legalSentence = "Právní věta.",
  reporter = REPORTER,
}: {
  sourceDocumentId?: string;
  /** Null for a record that states no ECLI. */
  ecli?: string | null;
  caseNumber?: string;
  legalSentence?: string;
  reporter?: string;
} = {}): IngestionResult =>
  observation({
    sourceDocumentId,
    ecli: ecli ?? undefined,
    caseNumber,
    text: `Sbírkový text ${legalSentence}`,
    metadata: {
      [COLLECTION_METADATA_KEY]: { number: 9, year: 1971, legalSentence },
    },
    identifiers: [
      { type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER, value: caseNumber },
      { type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION, value: reporter },
    ],
  });

if (!databaseUrl || !runPostgresTests) {
  describe.skip("a record enriches a decision another source holds", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {
      expect(runPostgresTests && Boolean(databaseUrl)).toBe(false);
    });
  });
} else {
  describe("a record enriches a decision another source holds", () => {
    const { db, cleanUp } = openGatedTestDatabase(databaseUrl);
    const scopedDb: ScopedDb = async (callback) =>
      await db.transaction(async (tx) => await callback(tx));
    const createdSourceIds: SafeId<"caseLawSource">[] = [];

    const cleanUpSources = async () => {
      for (const sourceId of createdSourceIds) {
        await db
          .delete(caseLawDecisions)
          .where(eq(caseLawDecisions.sourceId, sourceId));
        await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
      }
      createdSourceIds.length = 0;
    };
    afterEach(cleanUpSources);
    cleanUp(cleanUpSources);

    const createSource = async (label: string) => {
      const adapterKey = `held-${label}-${Bun.randomUUIDv7()}`;
      const [source] = await db
        .insert(caseLawSources)
        .values({ adapterKey, name: `Held ${label}`, enabled: false })
        .returning({ id: caseLawSources.id });
      if (!source) {
        throw new Error("expected source row");
      }
      createdSourceIds.push(source.id);
      return { id: source.id, adapterKey };
    };

    const baseContract = sourceContractForAdapter("cz-ns");
    const hostContract: SourceContract = {
      ...baseContract,
      heldDecisionAttachment: null,
    };

    /** A host source and a collection source declaring it as its host. */
    const sources = async () => {
      const host = await createSource("host");
      const collection = await createSource("collection");
      const declaration = declarationFor(host.adapterKey);
      return {
        host: host.id,
        collection: collection.id,
        collectionKey: collection.adapterKey,
        declaration,
        collectionContract: {
          ...baseContract,
          heldDecisionAttachment: declaration,
        } satisfies SourceContract,
      };
    };

    let order = 0;
    const store = async (
      sourceId: SafeId<"caseLawSource">,
      input: IngestionResult,
      contract: SourceContract,
      observationOrder?: number,
    ) => {
      order += 1;
      return (
        await processDecision(
          {
            input,
            observationOrder: BigInt(observationOrder ?? order),
            sourceId,
            scopedDb,
            observedAt: new Date(
              Date.UTC(2026, 10, 18, 9, 0, 0) + order * 1000,
            ),
          },
          async () => await Promise.resolve(contract),
        )
      ).unwrap();
    };

    const rowsOf = async (sourceId: SafeId<"caseLawSource">) =>
      await db
        .select()
        .from(caseLawDecisions)
        .where(eq(caseLawDecisions.sourceId, sourceId))
        .orderBy(asc(caseLawDecisions.id));

    const onlyRow = async (sourceId: SafeId<"caseLawSource">) => {
      const rows = await rowsOf(sourceId);
      expect(rows).toHaveLength(1);
      const [row] = rows;
      if (row === undefined) {
        throw new Error("expected one decision");
      }
      return row;
    };

    const attachmentsOf = async (sourceId: SafeId<"caseLawSource">) =>
      await db
        .select()
        .from(caseLawHeldDecisionAttachments)
        .where(eq(caseLawHeldDecisionAttachments.sourceId, sourceId))
        .orderBy(asc(caseLawHeldDecisionAttachments.sourceDocumentId));

    const onlyAttachment = async (sourceId: SafeId<"caseLawSource">) => {
      const rows = await attachmentsOf(sourceId);
      expect(rows).toHaveLength(1);
      const [row] = rows;
      if (row === undefined) {
        throw new Error("expected one attachment");
      }
      return row;
    };

    const identifiersOf = async (decisionId: SafeId<"caseLawDecision">) =>
      await db
        .select({
          type: caseLawDecisionIdentifiers.type,
          value: caseLawDecisionIdentifiers.value,
          declared: sql<boolean>`${caseLawDecisionIdentifiers.declaredAt} IS NOT NULL`,
        })
        .from(caseLawDecisionIdentifiers)
        .where(eq(caseLawDecisionIdentifiers.decisionId, decisionId))
        .orderBy(
          asc(caseLawDecisionIdentifiers.type),
          asc(caseLawDecisionIdentifiers.value),
        );

    const heldDecision = (sourceDocumentId = "ns-1", ecli = HELD_ECLI) =>
      observation({ sourceDocumentId, ecli });

    // timeout: Coordinates two real transactions at the decision row lock.
    test("a complete watermark clears an older park that commits while the write waits", async () => {
      const { id: sourceId } = await createSource("unread-race");
      const sourceDocumentId = "publisher-record";
      const input = observation({ sourceDocumentId });
      await store(sourceId, input, hostContract, 1);
      const observed = observeDecision({ input, sourceId }).unwrap();
      const resolved = await scopedDb(
        async (tx) =>
          await resolveDecisionIdentityTx(tx, {
            ...observed,
            sourceId,
            statedEcliIdentity: hostContract.statedEcliIdentity,
            proposedDecisionId: createSafeId<"caseLawDecision">(),
          }),
      );
      if (
        resolved.type !== DECISION_IDENTITY_OUTCOME.RESOLVED ||
        resolved.existing === undefined
      ) {
        panic("Expected the existing own decision");
      }
      const { existing } = resolved;
      const observedAt = new Date("2026-11-18T10:00:00Z");
      const staged = Promise.withResolvers<null>();
      const release = Promise.withResolvers<null>();
      const park = scopedDb(async (tx) => {
        (
          await parkIngestionFailureTx(tx, {
            input: { ...input, isListingOnly: true },
            sourceId,
            observation: { order: 2n, observedAt },
            errorType: INGESTION_PARK_KIND.UNREAD_DETAIL,
            errorMessage: "Detail pending",
          })
        ).unwrap();
        staged.resolve(null);
        await release.promise;
      });
      const evidence = async () =>
        await db
          .select({ errorType: caseLawIngestionFailureEvidence.errorType })
          .from(caseLawIngestionFailureEvidence)
          .where(eq(caseLawIngestionFailureEvidence.sourceId, sourceId));
      await Promise.race([staged.promise, park]);
      const writerStarted = Promise.withResolvers<number>();
      const writerDb: ScopedDb = async (work) =>
        await scopedDb(async (tx) => {
          const [{ pid } = { pid: null }] = await tx.execute<{ pid: number }>(
            sql`SELECT pg_backend_pid() AS pid`,
            "objects",
          );
          writerStarted.resolve(pid ?? panic("Expected a PostgreSQL backend"));
          return await work(tx);
        });
      const write = resolveExistingDecisionPolicy({
        scopedDb: writerDb,
        sourceId,
        existing,
        result: observed.observed,
        shape: classifyObservation({ result: observed.observed, existing }),
        observedAt,
        observationOrder: 3n,
        refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
        sourceFingerprintVersion: existing.sourceHashVersion,
        sourceFingerprintFromStoredRaw: async () => Result.ok(input.rawHash),
      });
      try {
        expect(await evidence()).toEqual([]);
        const pid = await Promise.race([
          writerStarted.promise,
          write.then(() => panic("The writer did not reach the row update")),
        ]);
        await waitForExternalState({
          description: "the watermark update waits for the staged park",
          read: async () => {
            const waiting = await db.execute<{ blocked: boolean }>(
              sql`SELECT cardinality(pg_blocking_pids(${pid})) > 0 AS blocked`,
              "objects",
            );
            return waiting.at(0)?.blocked === true;
          },
        });
      } finally {
        release.resolve(null);
        await Promise.all([park, write]);
      }
      expect(await write).toEqual({
        status: PROCESS_DECISION_STATUS.COMPLETE,
        inserted: false,
        kept: PROCESS_DECISION_KEPT.OBSERVATION,
        changed: false,
        derived: {
          citationExtractionVersion: existing.citationExtractionVersion,
          reviewExtractionVersion: existing.reviewExtractionVersion,
        },
        rederived: false,
        searchVectorFailed: false,
      });
      expect((await onlyRow(sourceId)).sourceObservationOrder).toBe(3n);
      expect(await evidence()).toEqual([]);
    }, 15_000);

    test("attaches by a differently spelled ECLI and leaves the host row as it was", async () => {
      const { host, collection, collectionContract } = await sources();
      await store(host, heldDecision(), hostContract);
      const before = await onlyRow(host);

      const outcome = await store(
        collection,
        collectionEntry(),
        collectionContract,
      );
      expect(outcome).toEqual({
        status: "complete",
        inserted: false,
        kept: "nothing",
        searchVectorFailed: false,
      });

      // No second row: the collection source holds none of its own.
      expect(await rowsOf(collection)).toEqual([]);
      const attachment = await onlyAttachment(collection);
      expect(attachment).toMatchObject({
        sourceDocumentId: "9586",
        hostWithdrawnAt: null,
        matchBasis: HELD_DECISION_MATCH_BASIS.ECLI,
        hostDecisionId: before.id,
        metadata: { number: 9, year: 1971, legalSentence: "Právní věta." },
        sourceRawS3Key: null,
      });
      expect(attachment.observationOrder).toBeGreaterThan(0n);

      // The host decision's own row is byte for byte what its source wrote.
      expect(await onlyRow(host)).toEqual(before);
      // The reporter citation is the host's declared identifier now.
      expect(await identifiersOf(before.id)).toContainEqual({
        type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
        value: REPORTER,
        declared: true,
      });
      // An identity lookup by that citation names the host.
      const named = await db.transaction(
        async (tx) =>
          await decisionIdsNamedBy({
            country: "CZE",
            familyKey: null,
            locator: { kind: "reporter", value: REPORTER },
            tx,
          }),
      );
      expect(named.map(({ id }) => id)).toContain(before.id);
    });

    test("a source whose rows may not be redistributed declares nothing on its host", async () => {
      const { host, collection, collectionContract } = await sources();
      await db
        .update(caseLawSources)
        .set({ descriptor: WITHHELD_DESCRIPTOR })
        .where(eq(caseLawSources.id, collection));
      await store(host, heldDecision(), hostContract);
      const before = await onlyRow(host);
      const hostIdentifiers = await identifiersOf(before.id);

      await store(collection, collectionEntry(), collectionContract, 10);

      const attachment = await onlyAttachment(collection);
      expect(attachment.hostDecisionId).toBe(before.id);
      expect(attachment.declaredIdentifiers).toEqual([]);
      expect(await identifiersOf(before.id)).toEqual(hostIdentifiers);
      // The same record again, later: still a fixed point.
      await store(collection, collectionEntry(), collectionContract, 11);
      expect(await onlyAttachment(collection)).toEqual(attachment);
      const named = await db.transaction(
        async (tx) =>
          await decisionIdsNamedBy({
            country: "CZE",
            familyKey: null,
            locator: { kind: "reporter", value: REPORTER },
            tx,
          }),
      );
      expect(named.map(({ id }) => id)).not.toContain(before.id);
    });

    type Withdrawn = {
      declarations: number;
      identifiers: number;
      reopened: number;
    };
    const NOTHING_WITHDRAWN: Withdrawn = {
      declarations: 0,
      identifiers: 0,
      reopened: 0,
    };

    /** A citation from another decision, resolved to the host. */
    const citeHost = async (
      sourceId: SafeId<"caseLawSource">,
      hostId: SafeId<"caseLawDecision">,
    ) => {
      const citing = createSafeId<"caseLawDecision">();
      await db.insert(caseLawDecisions).values({
        id: citing,
        sourceId,
        caseNumber: "7 As 77/2026",
        country: "CZE",
        language: "cs",
        court: "Test court",
      });
      const id = createSafeId<"caseLawCitation">();
      await db.insert(caseLawCitations).values({
        id,
        citingDecisionId: citing,
        citedDecisionId: hostId,
        citationText: REPORTER,
        resolutionStatus: CITATION_RESOLUTION_STATUS.RESOLVED,
        resolutionRuleId: CITATION_RESOLUTION_RULE.UNIQUE_KEY,
      });
      return id;
    };
    const citationOf = async (id: SafeId<"caseLawCitation">) =>
      (
        await db
          .select({
            cited: caseLawCitations.citedDecisionId,
            status: caseLawCitations.resolutionStatus,
          })
          .from(caseLawCitations)
          .where(eq(caseLawCitations.id, id))
      ).at(0);

    /**
     * Mirror steps, each in a transaction of its own, until no source owes a
     * walk; sums what the steps report to the run's audit record.
     */
    const mirrorUntilIdle = async (
      cursor: string | null = null,
      left = 400,
      withdrawn = NOTHING_WITHDRAWN,
    ): Promise<Withdrawn> => {
      const next = await db.transaction(
        async (tx) => await mirrorSourceRedistributionStep(tx, cursor, 250),
      );
      const total = {
        declarations: withdrawn.declarations + next.withdrawnDeclarations,
        identifiers: withdrawn.identifiers + next.withdrawnIdentifiers,
        reopened: withdrawn.reopened + next.reopenedCitations,
      };
      if (next.phase === "idle") {
        return total;
      }
      if (left === 0) {
        throw new Error("the redistribution mirror did not settle");
      }
      return await mirrorUntilIdle(
        next.walk === null ? null : JSON.stringify(next.walk),
        left - 1,
        total,
      );
    };

    test("a source that comes to withhold redistribution withdraws what it declared on its host", async () => {
      const { host, collection, collectionContract } = await sources();
      await store(host, heldDecision(), hostContract);
      const before = await onlyRow(host);
      const hostIdentifiers = await identifiersOf(before.id);
      await store(collection, collectionEntry(), collectionContract, 10);
      expect(
        (await onlyAttachment(collection)).declaredIdentifiers,
      ).not.toEqual([]);
      const attached = await identifiersOf(before.id);
      expect(attached).not.toEqual(hostIdentifiers);
      const citation = await citeHost(host, before.id);

      await db
        .update(caseLawSources)
        .set({ descriptor: WITHHELD_DESCRIPTOR })
        .where(eq(caseLawSources.id, collection));
      // The counts the mirror run records in its audit.
      expect(await mirrorUntilIdle()).toEqual({
        declarations: 1,
        identifiers: attached.length - hostIdentifiers.length,
        reopened: 1,
      });
      // The citation may have matched the host by a withdrawn identifier, so
      // it is decided again; the link stays until the resolver answers.
      expect(await citationOf(citation)).toEqual({
        cited: before.id,
        status: CITATION_RESOLUTION_STATUS.PENDING,
      });

      // Withdrawn by the mirror, with no new observation of the record.
      expect((await onlyAttachment(collection)).declaredIdentifiers).toEqual(
        [],
      );
      expect(await identifiersOf(before.id)).toEqual(hostIdentifiers);
      const named = await db.transaction(
        async (tx) =>
          await decisionIdsNamedBy({
            country: "CZE",
            familyKey: null,
            locator: { kind: "reporter", value: REPORTER },
            tx,
          }),
      );
      expect(named.map(({ id }) => id)).not.toContain(before.id);
    });

    test("a declaration that lands after the mirror's pass is withdrawn on its next pass", async () => {
      const { host, collection, collectionContract } = await sources();
      await store(host, heldDecision(), hostContract);
      const before = await onlyRow(host);
      const hostIdentifiers = await identifiersOf(before.id);
      await store(collection, collectionEntry(), collectionContract, 10);
      const { declaredIdentifiers } = await onlyAttachment(collection);
      const claimed = await db
        .select()
        .from(caseLawDecisionIdentifiers)
        .where(eq(caseLawDecisionIdentifiers.decisionId, before.id));
      const attached = await identifiersOf(before.id);
      await db
        .update(caseLawSources)
        .set({ descriptor: WITHHELD_DESCRIPTOR })
        .where(eq(caseLawSources.id, collection));
      await mirrorUntilIdle();
      expect(await identifiersOf(before.id)).toEqual(hostIdentifiers);
      const epochs = async () =>
        await db
          .select({
            epoch: caseLawSources.redistributionEpoch,
            mirrored: caseLawSources.redistributionMirroredEpoch,
          })
          .from(caseLawSources)
          .where(eq(caseLawSources.id, collection));
      const settled = await epochs();
      expect(settled).toHaveLength(1);
      expect(settled[0]?.mirrored).toBe(settled[0]?.epoch);

      // A writer that read the earlier policy commits after the pass settled
      // the source's epoch.
      await db.transaction(async (tx) => {
        await tx
          .update(caseLawHeldDecisionAttachments)
          .set({ declaredIdentifiers })
          .where(eq(caseLawHeldDecisionAttachments.sourceId, collection));
        await tx
          .insert(caseLawDecisionIdentifiers)
          .values(claimed)
          .onConflictDoNothing();
      });
      expect(await identifiersOf(before.id)).toEqual(attached);

      // No policy change is owed, and the next pass still withdraws it. No
      // citation is resolved to the host here, so none is reopened.
      expect(await mirrorUntilIdle()).toEqual({
        declarations: 1,
        identifiers: attached.length - hostIdentifiers.length,
        reopened: 0,
      });
      expect((await onlyAttachment(collection)).declaredIdentifiers).toEqual(
        [],
      );
      expect(await identifiersOf(before.id)).toEqual(hostIdentifiers);
      // The sweep settles no policy change of its own.
      expect(await epochs()).toEqual(settled);
    });

    test("a record that stops declaring an identifier reopens the citations resolved to its host", async () => {
      const { host, collection, collectionContract } = await sources();
      await store(host, heldDecision(), hostContract);
      const before = await onlyRow(host);
      await store(collection, collectionEntry(), collectionContract, 10);
      const citation = await citeHost(host, before.id);
      const reopenRuns = async () =>
        await db
          .select({ id: systemAuditRuns.id, counts: systemAuditRuns.counts })
          .from(systemAuditRuns)
          .where(eq(systemAuditRuns.actor, "system:case-law-citation-reopen"));
      const runsBefore = new Set((await reopenRuns()).map(({ id }) => id));

      // The same record, later, under another reporter citation.
      await store(
        collection,
        collectionEntry({ reporter: "R 10/1972" }),
        collectionContract,
        11,
      );

      expect(
        (await identifiersOf(before.id)).map(({ value }) => value),
      ).not.toContain(REPORTER);
      expect(await citationOf(citation)).toEqual({
        cited: before.id,
        status: CITATION_RESOLUTION_STATUS.PENDING,
      });
      // Ingestion has no run record, so the reopen is recorded as its own.
      expect(
        (await reopenRuns())
          .filter(({ id }) => !runsBefore.has(id))
          .map(({ counts }) => counts),
      ).toEqual([{ reopenedCitations: 1 }]);
    });

    test("attaches across a register spelled with and without its diacritic", async () => {
      const { host, collection, collectionContract } = await sources();
      await store(
        host,
        observation({
          sourceDocumentId: "ns-nscr",
          ecli: "ECLI:CZ:NS:2019:29.NSCR.106.2018.1",
          caseNumber: "29 NSČR 106/2018",
          decisionDate: "2019-02-27",
        }),
        hostContract,
      );
      const held = await onlyRow(host);
      await store(
        collection,
        {
          ...collectionEntry({
            sourceDocumentId: "4320",
            ecli: "ECLI:CZ:NS:2019:29.NSČR.106.2018.1",
            caseNumber: "29 NSČR 106/2018",
          }),
          // The collection states another date than the decision database.
          decisionDate: "2019-02-28",
        },
        collectionContract,
      );
      expect(await rowsOf(collection)).toEqual([]);
      expect(await onlyAttachment(collection)).toMatchObject({
        hostDecisionId: held.id,
        matchBasis: HELD_DECISION_MATCH_BASIS.ECLI,
      });
    });

    test("attaches by court, docket and date when the record states no ECLI", async () => {
      const { host, collection, collectionContract } = await sources();
      await store(host, heldDecision(), hostContract);
      const held = await onlyRow(host);
      await store(
        collection,
        collectionEntry({ ecli: null }),
        collectionContract,
      );
      expect(await rowsOf(collection)).toEqual([]);
      expect(await onlyAttachment(collection)).toMatchObject({
        hostWithdrawnAt: null,
        matchBasis: HELD_DECISION_MATCH_BASIS.COURT_DOCKET_DATE,
        hostDecisionId: held.id,
      });
    });

    test("a record no host holds is written as a decision of its own", async () => {
      const { collection, collectionContract } = await sources();
      const outcome = await store(
        collection,
        collectionEntry(),
        collectionContract,
      );
      expect(outcome.inserted).toBe(true);
      const own = await onlyRow(collection);
      expect(own.sourceDocumentId).toBe("9586");
      expect(await attachmentsOf(collection)).toEqual([]);
    });

    test("several held matches park the record and write no row", async () => {
      const { host, collection, collectionContract } = await sources();
      await store(host, heldDecision("ns-1"), hostContract);
      await store(host, heldDecision("ns-2"), hostContract);
      const held = await rowsOf(host);
      expect(held).toHaveLength(2);

      const outcome = await store(
        collection,
        collectionEntry(),
        collectionContract,
      );
      expect(outcome).toMatchObject({ status: "complete", inserted: false });
      expect(await rowsOf(collection)).toEqual([]);
      const parked = await onlyAttachment(collection);
      expect(parked).toMatchObject({
        hostWithdrawnAt: null,
        hostDecisionId: null,
        matchBasis: HELD_DECISION_MATCH_BASIS.ECLI,
      });
      expect([...parked.candidateDecisionIds].toSorted()).toEqual(
        held.map(({ id }) => id).toSorted(),
      );
      // No host gained the record's citation.
      for (const { id } of held) {
        expect(
          (await identifiersOf(id)).some(
            ({ type }) => type === DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
          ),
        ).toBe(false);
      }
    });

    test("a docket held only under another date parks the record for review, typed and listed", async () => {
      const {
        host,
        collection,
        collectionKey,
        declaration,
        collectionContract,
      } = await sources();
      // The held decision of the same court and docket, dated otherwise and
      // stating no ECLI the record's could reach.
      await store(
        host,
        observation({
          sourceDocumentId: "ns-other-date",
          decisionDate: "1999-06-30",
        }),
        hostContract,
      );
      const held = await onlyRow(host);
      const before = await onlyRow(host);

      const outcome = await store(
        collection,
        collectionEntry({ ecli: null }),
        collectionContract,
      );
      expect(outcome).toMatchObject({ status: "complete", inserted: false });
      expect(await rowsOf(collection)).toEqual([]);
      expect(await attachmentsOf(collection)).toMatchObject([
        {
          hostDecisionId: null,
          hostWithdrawnAt: null,
          matchBasis: HELD_DECISION_MATCH_BASIS.COURT_DOCKET_OTHER_DATE,
          candidateDecisionIds: [held.id],
        },
      ]);
      // Nothing of the held decision moved, and it declares no citation.
      expect(await onlyRow(host)).toEqual(before);
      expect(
        (await identifiersOf(held.id)).some(
          ({ type }) => type === DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
        ),
      ).toBe(false);

      const census = await db.transaction(
        async (tx) =>
          await readHeldDecisionAttachmentCensus(tx, [
            [collectionKey, declaration],
          ]),
      );
      expect(census.at(0)?.review).toEqual({
        [HELD_DECISION_REVIEW.SEVERAL_HELD]: { count: 0, sample: [] },
        [HELD_DECISION_REVIEW.SOURCE_POLICY]: { count: 0, sample: [] },
        [HELD_DECISION_REVIEW.DOCKET_HELD_OTHER_DATE]: {
          count: 1,
          sample: [
            {
              sourceDocumentId: "9586",
              matchBasis: HELD_DECISION_MATCH_BASIS.COURT_DOCKET_OTHER_DATE,
              candidateDecisionIds: [held.id],
            },
          ],
        },
      });
    });

    test("a source that writes such a record as its own does so", async () => {
      const { host, collection, declaration } = await sources();
      const [hostKey] = declaration.hostAdapterKeys;
      await store(
        host,
        observation({
          sourceDocumentId: "ns-other-date",
          decisionDate: "1999-06-30",
        }),
        hostContract,
      );
      const outcome = await store(collection, collectionEntry({ ecli: null }), {
        ...baseContract,
        heldDecisionAttachment: declarationFor(hostKey, "own-row"),
      });
      expect(outcome.inserted).toBe(true);
      expect((await onlyRow(collection)).sourceDocumentId).toBe("9586");
      expect(await attachmentsOf(collection)).toEqual([]);
    });

    test("the census types a several-held park apart from a docket under another date", async () => {
      const {
        host,
        collection,
        collectionKey,
        declaration,
        collectionContract,
      } = await sources();
      await store(host, heldDecision("ns-1"), hostContract);
      await store(host, heldDecision("ns-2"), hostContract);
      await store(collection, collectionEntry(), collectionContract);
      const census = await db.transaction(
        async (tx) =>
          await readHeldDecisionAttachmentCensus(tx, [
            [collectionKey, declaration],
          ]),
      );
      expect(
        census.at(0)?.review[HELD_DECISION_REVIEW.SEVERAL_HELD].count,
      ).toBe(1);
      expect(
        census.at(0)?.review[HELD_DECISION_REVIEW.DOCKET_HELD_OTHER_DATE].count,
      ).toBe(0);
    });

    test("replay is a fixed point and a stale observation cannot overwrite", async () => {
      const { host, collection, collectionContract } = await sources();
      await store(host, heldDecision(), hostContract);
      const held = await onlyRow(host);

      await store(collection, collectionEntry(), collectionContract, 10);
      const first = await onlyAttachment(collection);
      // The same record again, later: nothing changes.
      await store(collection, collectionEntry(), collectionContract, 11);
      expect(await onlyAttachment(collection)).toEqual(first);

      // A changed record with a later order updates the attachment and moves
      // the declared citation.
      await store(
        collection,
        collectionEntry({ legalSentence: "Nová věta.", reporter: "R 10/1971" }),
        collectionContract,
        20,
      );
      const changed = await onlyAttachment(collection);
      expect(changed.metadata).toEqual({
        number: 9,
        year: 1971,
        legalSentence: "Nová věta.",
      });
      expect(changed.observationOrder).toBe(20n);
      const reporters = (await identifiersOf(held.id)).filter(
        ({ type }) => type === DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
      );
      expect(reporters).toEqual([
        {
          type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
          value: "R 10/1971",
          declared: true,
        },
      ]);

      // An older observation finishing late leaves the newer state.
      await store(collection, collectionEntry(), collectionContract, 15);
      expect(await onlyAttachment(collection)).toEqual(changed);
      expect(
        (await identifiersOf(held.id)).filter(
          ({ type }) => type === DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
        ),
      ).toEqual(reporters);
      expect(await onlyRow(host)).toEqual(held);
    });

    test("a host refresh keeps the declared citation", async () => {
      const { host, collection, collectionContract } = await sources();
      await store(host, heldDecision(), hostContract);
      const held = await onlyRow(host);
      await store(collection, collectionEntry(), collectionContract);

      await store(
        host,
        observation({
          sourceDocumentId: "ns-1",
          ecli: HELD_ECLI,
          text: "Decision ns-1, corrected",
        }),
        hostContract,
      );
      const refreshed = await onlyRow(host);
      expect(refreshed.id).toBe(held.id);
      expect(refreshed.sourceHash).not.toBe(held.sourceHash);
      expect(await identifiersOf(held.id)).toContainEqual({
        type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
        value: REPORTER,
        declared: true,
      });
    });

    test("an attached record counts as held by its source", async () => {
      const { host, collection, collectionContract } = await sources();
      await store(host, heldDecision(), hostContract);
      const held = await onlyRow(host);
      await store(collection, collectionEntry(), collectionContract);

      // What the reconciler's listing walk reads as held.
      const heldIds = await db.transaction(
        async (tx) =>
          await selectAttachmentDocumentIds(tx, {
            sourceId: collection,
            documentIds: ["9586", "unlisted"],
          }),
      );
      expect([...heldIds]).toEqual(["9586"]);

      // What the completeness census counts as stored, with its text.
      const stored = await db.transaction(
        async (tx) =>
          await readStoredListingIdentities({
            tx,
            sourceId: collection,
            identities: [{ type: "document", sourceDocumentId: "9586" }],
          }),
      );
      expect(stored.flatMap(({ decisions }) => decisions)).toEqual([
        { id: held.id, withText: true },
      ]);
    });

    test("an erased host parks the record instead of writing it again", async () => {
      const { host, collection, collectionContract } = await sources();
      await store(host, heldDecision(), hostContract);
      const held = await onlyRow(host);
      await store(collection, collectionEntry(), collectionContract);
      await db
        .update(caseLawDecisions)
        .set(REDACTED)
        .where(eq(caseLawDecisions.id, held.id));

      await store(
        collection,
        collectionEntry({ legalSentence: "Po výmazu." }),
        collectionContract,
      );
      expect(await rowsOf(collection)).toEqual([]);
      expect(await onlyAttachment(collection)).toMatchObject({
        hostWithdrawnAt: expect.any(Date),
        hostDecisionId: held.id,
        metadata: null,
        sourceRawS3Key: null,
      });
      // Parked for good: a later observation does not re-create it.
      await store(
        collection,
        collectionEntry({ legalSentence: "Znovu." }),
        collectionContract,
      );
      expect(await rowsOf(collection)).toEqual([]);
    });

    test("a record first matched to a redacted host is parked, never written", async () => {
      const { host, collection, collectionContract } = await sources();
      await store(host, heldDecision(), hostContract);
      const held = await onlyRow(host);
      await db
        .update(caseLawDecisions)
        .set(REDACTED)
        .where(eq(caseLawDecisions.id, held.id));
      await store(collection, collectionEntry(), collectionContract);
      expect(await rowsOf(collection)).toEqual([]);
      expect(await onlyAttachment(collection)).toMatchObject({
        hostDecisionId: held.id,
        hostWithdrawnAt: expect.any(Date),
        metadata: null,
      });
    });

    test("a record with a row of its own stays one when its host arrives", async () => {
      const {
        host,
        collection,
        collectionKey,
        declaration,
        collectionContract,
      } = await sources();
      await store(collection, collectionEntry(), collectionContract);
      const own = await onlyRow(collection);
      await store(host, heldDecision("ns-1", COLLECTION_ECLI), hostContract);

      await store(
        collection,
        collectionEntry({ legalSentence: "Změna." }),
        collectionContract,
      );
      expect((await onlyRow(collection)).id).toBe(own.id);
      expect(await attachmentsOf(collection)).toEqual([]);

      // The census names the duplicate the attach step could not prevent.
      const census = await db.transaction(
        async (tx) =>
          await readHeldDecisionAttachmentCensus(tx, [
            [collectionKey, declaration],
          ]),
      );
      expect(census).toEqual([
        {
          adapterKey: collectionKey,
          hostVanished: { count: 0, sample: [] },
          unreadDetail: { count: 0 },
          courtUnrecognized: { waiting: 0, stored: 0 },
          unmatched: { count: 0 },
          ownRowsMatchingHost: {
            count: 1,
            sample: [
              {
                decisionId: own.id,
                hostDecisionId: (await onlyRow(host)).id,
              },
            ],
          },
          review: {
            [HELD_DECISION_REVIEW.SEVERAL_HELD]: { count: 0, sample: [] },
            [HELD_DECISION_REVIEW.SOURCE_POLICY]: { count: 0, sample: [] },
            [HELD_DECISION_REVIEW.DOCKET_HELD_OTHER_DATE]: {
              count: 0,
              sample: [],
            },
          },
        },
      ]);
    });

    test("the census names an attached record whose host vanished", async () => {
      const {
        host,
        collection,
        collectionKey,
        declaration,
        collectionContract,
      } = await sources();
      await store(host, heldDecision(), hostContract);
      const held = await onlyRow(host);
      await store(collection, collectionEntry(), collectionContract);
      // A host deleted outside the erasure path, which would have parked it.
      await db.delete(caseLawDecisions).where(eq(caseLawDecisions.id, held.id));
      const census = await db.transaction(
        async (tx) =>
          await readHeldDecisionAttachmentCensus(tx, [
            [collectionKey, declaration],
          ]),
      );
      expect(census.at(0)?.hostVanished).toEqual({
        count: 1,
        sample: [{ sourceDocumentId: "9586", hostDecisionId: held.id }],
      });
    });

    test("two workers attaching the same record converge on one attachment", async () => {
      const { host, collection, collectionContract } = await sources();
      await store(host, heldDecision(), hostContract);
      const held = await onlyRow(host);
      order += 1;
      const at = order;
      await Promise.all(
        [0, 1].map(
          async () =>
            await store(collection, collectionEntry(), collectionContract, at),
        ),
      );
      expect(await rowsOf(collection)).toEqual([]);
      expect(await onlyAttachment(collection)).toMatchObject({
        hostDecisionId: held.id,
        hostWithdrawnAt: null,
      });
      const reporters = await db
        .select({ value: caseLawDecisionIdentifiers.value })
        .from(caseLawDecisionIdentifiers)
        .where(
          and(
            eq(caseLawDecisionIdentifiers.decisionId, held.id),
            inArray(caseLawDecisionIdentifiers.type, [
              DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
            ]),
          ),
        );
      expect(reporters).toEqual([{ value: REPORTER }]);
    });
  });
}
