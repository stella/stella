/**
 * An observation refreshes only its own source's decisions. A republication
 * link points one source's publisher identity at a decision another source
 * owns; observing that publication again must leave the other source's row
 * as its source wrote it and park the observation instead. Every case runs
 * the shared pipeline against PGlite.
 */
import { panic, Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, asc, count, eq, isNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";
import * as v from "valibot";

import { directoryCourtIdentities } from "@stll/api-contract/court-identity";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  CORRECTABLE_DECISION_FIELDS,
  decisionFields,
  EMPTY_AST,
} from "@stll/case-law-ingestion-core/ingestion-types";
import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import {
  RTF_RESIDUE_RULE_ID,
  SHARED_TEXT_RULE_CURRENT_EPOCH,
  SHARED_TEXT_RULE_CURRENT_VERSIONS,
} from "@stll/case-law-ingestion-core/shared-text-rule-identity";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import type { DecisionIdentifiers } from "@stll/legal-ast/decision-identifier";
import { assertProperty } from "@stll/property-testing";
import { createSha256 } from "@stll/sha256/node";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  CASE_LAW_CORPUS_MIRROR_STATUS,
  CASE_LAW_DECISION_ALIAS_PAIR_KIND,
  caseLawCitations,
  caseLawDecisionAliases,
  caseLawDecisionAliasMovedIdentities,
  type CaseLawDecisionAliasPairKind,
  caseLawDecisionIdentifiers,
  caseLawDecisionMassime,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawDecisionSupplements,
  caseLawFailureEvidenceRetryRecords,
  caseLawHeldDecisionAttachments,
  caseLawIngestionFailureEvidence,
  caseLawIngestionFailures,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { buildCzNsSbirkaDecision } from "@/api/handlers/case-law/ingestion/adapters/cz-ns-sbirka";
import {
  buildItalianDecision as uncheckedBuildItalianDecision,
  itConstitutionalAdapter,
} from "@/api/handlers/case-law/ingestion/adapters/it-constitutional";
import { parseDatabaseCitationSourceKey } from "@/api/handlers/case-law/ingestion/citation-extractor";
import {
  processDecision,
  processRecoveredDecision,
  processStoredDecision,
} from "@/api/handlers/case-law/ingestion/pipeline/decision";
import { resolveExistingDecisionPolicy } from "@/api/handlers/case-law/ingestion/pipeline/decision-existing";
import {
  DECISION_IDENTITY_OUTCOME,
  observeDecision,
  resolveDecisionIdentityTx,
} from "@/api/handlers/case-law/ingestion/pipeline/decision-identity";
import { writeDecisionMassime } from "@/api/handlers/case-law/ingestion/pipeline/decision-massime";
import { planDecisionWrite } from "@/api/handlers/case-law/ingestion/pipeline/decision-plan";
import { writeDecisionRowWithSlug } from "@/api/handlers/case-law/ingestion/pipeline/decision-row";
import type { DecisionRowWrite } from "@/api/handlers/case-law/ingestion/pipeline/decision-row-context";
import {
  CASE_LAW_JUDGE_DEPENDENCIES,
  type CaseLawCorpusDependencies,
} from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import { parkIngestionFailureTx } from "@/api/handlers/case-law/ingestion/pipeline/failure-evidence-persistence";
import { classifyObservation } from "@/api/handlers/case-law/ingestion/pipeline/observation-shape";
import {
  PROCESS_DECISION_KEPT,
  PROCESS_DECISION_RETRY_REASON,
  PROCESS_DECISION_STATUS,
} from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import { decisionRecoveryRowFingerprint } from "@/api/handlers/case-law/ingestion/pipeline/recovery-fence";
import {
  languageIdentityForAdapter,
  type SourceContract,
  sourceContractForAdapter,
} from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import { storedObservationPrecedes } from "@/api/handlers/case-law/ingestion/pipeline/source-observation";
import {
  DECISION_REFRESH,
  DECISION_ROW_WRITE_STATUS,
  FOREIGN_OWNER,
} from "@/api/handlers/case-law/ingestion/pipeline/types";
import {
  CASE_LAW_REPLAY_SCOPE,
  replayCaseLawSource,
} from "@/api/handlers/case-law/ingestion/replay";
import {
  DOCUMENT_REMOVAL,
  withdrawCaseLawDecisionDocument,
} from "@/api/handlers/case-law/withdraw-document";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { DECISION_DATE_OBSERVATION_METADATA_KEY } from "@/api/lib/case-law/decision-date-observation-metadata";
import {
  absentDecisionTextFields,
  presentTextField,
  readDecisionTextMetadata,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { EVIDENCE_RETRY_CLASS } from "@/api/lib/case-law/failure-evidence-retry-values";
import { parkAttachmentsOfErasedDecisionTx } from "@/api/lib/case-law/held-attachment-erasure";
import { INGESTION_PARK_KIND } from "@/api/lib/case-law/ingestion-failure-identity";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { keepsRulingIdentity } from "@/api/lib/case-law/ruling-identity-match";
import { lockCaseLawDecisionRows } from "@/api/lib/db/aggregate-lock";
import { caseLawSearchableText } from "@/api/lib/legal-search/case-law-searchable-text";
import { acquireCaseLawSourceIngestionLease } from "@/api/lib/legal-search/case-law-source-ingestion-lease";
import { readCaseLawMaterialIdentifiersTx } from "@/api/lib/legal-search/corpus-index-projection-materials";
import type { HeldDecisionAttachment } from "@/api/lib/legal-search/held-decision-attachment";
import { openRawSourceWriteWindow } from "@/api/lib/legal-search/raw-source-storage";
import {
  CZ_NS_SBIRKA_RECORDINGS,
  czNsSbirkaRecordedPage,
  italianConstitutionalFixture,
} from "@/api/tests/helpers/case-law-enrolled-fixtures";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  createIngestionRoleScopedDb,
  createTestPglite,
} from "@/api/tests/pglite-test-db";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;

// timeout: booting the full PGlite schema can exceed the default hook budget.
beforeAll(
  async () => {
    client = await createTestPglite();
    db = drizzle({ client, relations: { ...relations, ...authRelationsPart } });
    scopedDb = async (callback) =>
      await db.transaction(async (tx) => await callback(testTransaction(tx)));
  },
  { timeout: 120_000 },
);

afterAll(async () => {
  await client.close();
});

const buildItalianDecision = guardParser(uncheckedBuildItalianDecision);

const corpus = {
  mode: "off",
  transfer: {
    layout: "packs",
    writeObjects: refuseObjectWrites,
    putPacks: () => {
      throw new TypeError("an inline decision must not transfer packs");
    },
  },
} satisfies CaseLawCorpusDependencies;

const COURT =
  directoryCourtIdentities("CZE").find(({ name }) => name === "Nejvyšší soud")
    ?.name ?? panic("The court directory must name the Supreme Court");
const DOCKET = "30 Cdo 2417/2025";
const DECISION_DATE = "2025-09-16";
const HOST_ORDER = 5;

/** Stated here apart from the code: rows in the ledger carry these keys. */
const parkIdentity = (kind: string, decisionId: string, document: string) =>
  `${kind}:${decisionId}:${createSha256().update(document).digest("hex")}`;

const COLLECTION_METADATA_KEY = "collectionEntry";
const HELD_DOCKET = "2 Cdon 1548/97";
const HELD_DATE = "1999-05-20";
const HELD_ECLI = "ECLI:CZ:NS:1999:2.CDON.1548.97.1";
const COLLECTION_ECLI = "ECLI:CZ:NS:1999:2.CDON.1548.1997.1";

type ObservationOptions = {
  sourceDocumentId: string;
  court?: string;
  caseNumber?: string;
  decisionDate?: string;
  text?: string;
  ecli?: string | undefined;
  metadata?: Record<string, unknown>;
  identifiers?: DecisionIdentifiers;
  sourceDocumentIdAliases?: readonly string[];
};

const observation = ({
  sourceDocumentId,
  court = COURT,
  caseNumber = DOCKET,
  decisionDate = DECISION_DATE,
  text = `Rozsudek ${sourceDocumentId}`,
  ecli,
  metadata = {},
  identifiers,
  sourceDocumentIdAliases,
}: ObservationOptions): IngestionResult =>
  plainTextIngestionResult({
    caseNumber,
    sourceDocumentId,
    ...(sourceDocumentIdAliases === undefined
      ? {}
      : { sourceDocumentIdAliases }),
    ...(ecli === undefined ? {} : { ecli }),
    court,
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
        `${sourceDocumentId}\u0000${caseNumber}\u0000${decisionDate}\u0000${text}\u0000${JSON.stringify(metadata)}`,
      )
      .digest("hex"),
    documentAst: EMPTY_AST,
  });

const contractFor = (
  declaration: HeldDecisionAttachment<string> | null,
): SourceContract => ({
  ...sourceContractForAdapter("cz-ns"),
  heldDecisionAttachment: declaration,
});

const createSource = async (label: string, contract?: SourceContract) => {
  const adapterKey = contract?.adapterKey ?? `owner-${Bun.randomUUIDv7()}`;
  if (contract) {
    // A previous reading under the same adapter must not supply a host.
    await db
      .delete(caseLawSources)
      .where(eq(caseLawSources.adapterKey, adapterKey));
  }
  const [source] = await db
    .insert(caseLawSources)
    .values({ adapterKey, name: `Owner ${label}`, enabled: false })
    .returning({ id: caseLawSources.id });
  return {
    id: source?.id ?? panic("The source row must be inserted"),
    adapterKey,
  };
};

type StoreOptions = {
  sourceId: SafeId<"caseLawSource">;
  input: IngestionResult;
  order: number;
  declaration?: HeldDecisionAttachment<string> | null;
  db?: ScopedDb;
};

const store = async ({
  sourceId,
  input,
  order,
  declaration = null,
  db: writeDb = scopedDb,
}: StoreOptions) =>
  (
    await processDecision(
      {
        input,
        sourceId,
        scopedDb: writeDb,
        observedAt: new Date(Date.UTC(2026, 10, 2, 9, 0, order)),
        observationOrder: BigInt(order),
        corpus,
      },
      async () => await Promise.resolve(contractFor(declaration)),
    )
  ).unwrap();

const rowsOf = async (sourceId: SafeId<"caseLawSource">) =>
  await db
    .select()
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.sourceId, sourceId))
    .orderBy(asc(caseLawDecisions.id));

const onlyRow = async (sourceId: SafeId<"caseLawSource">) => {
  const rows = await rowsOf(sourceId);
  expect(rows).toHaveLength(1);
  return rows.at(0) ?? panic("The source must hold one decision");
};

const failureKindsOf = async (sourceId: SafeId<"caseLawSource">) =>
  (
    await db
      .select({ errorType: caseLawIngestionFailures.errorType })
      .from(caseLawIngestionFailures)
      .where(eq(caseLawIngestionFailures.sourceId, sourceId))
  ).map(({ errorType }) => errorType);

const failuresOf = async (sourceId: SafeId<"caseLawSource">) =>
  await db
    .select({
      errorType: caseLawIngestionFailures.errorType,
      recordIdentity: caseLawIngestionFailures.recordIdentity,
    })
    .from(caseLawIngestionFailures)
    .where(eq(caseLawIngestionFailures.sourceId, sourceId));

const evidenceOrdersOf = async (sourceId: SafeId<"caseLawSource">) =>
  (
    await db
      .select({ order: caseLawIngestionFailureEvidence.observationOrder })
      .from(caseLawIngestionFailureEvidence)
      .where(eq(caseLawIngestionFailureEvidence.sourceId, sourceId))
  ).map(({ order }) => order);

const identityOwner = async (
  sourceId: SafeId<"caseLawSource">,
  sourceDocumentId: string,
) =>
  (
    await db
      .select({ decisionId: caseLawDecisionSourceIdentities.decisionId })
      .from(caseLawDecisionSourceIdentities)
      .where(
        and(
          eq(caseLawDecisionSourceIdentities.sourceId, sourceId),
          eq(
            caseLawDecisionSourceIdentities.sourceDocumentId,
            sourceDocumentId,
          ),
        ),
      )
  ).map(({ decisionId }) => decisionId);

/**
 * Point the retired decision's publisher identities at the canonical one, as
 * a link made earlier left them. Written directly: the link script refuses a
 * pair that no longer matches, and these cases are about such pairs too.
 */
const linkRepublished = async (
  retiredId: SafeId<"caseLawDecision">,
  canonicalId: SafeId<"caseLawDecision">,
  pairKind: CaseLawDecisionAliasPairKind = CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
) => {
  await db.transaction(async (tx) => {
    const moved = await tx
      .update(caseLawDecisionSourceIdentities)
      .set({ decisionId: canonicalId })
      .where(eq(caseLawDecisionSourceIdentities.decisionId, retiredId))
      .returning({
        sourceId: caseLawDecisionSourceIdentities.sourceId,
        sourceDocumentId: caseLawDecisionSourceIdentities.sourceDocumentId,
      });
    expect(moved.length).toBeGreaterThan(0);
    await tx.insert(caseLawDecisionAliases).values({
      retiredDecisionId: retiredId,
      canonicalDecisionId: canonicalId,
      pairKind,
    });
    await tx.insert(caseLawDecisionAliasMovedIdentities).values(
      moved.map((identity) => ({
        ...identity,
        retiredDecisionId: retiredId,
      })),
    );
  });
};

const PUBLICATION_ID = "republished-1";
const HOST_DOCUMENT_ID = "court-1";

/**
 * A court decision and the same decision as another source republished it,
 * linked so the republished publication's identity names the court's row.
 */
const aliasedPublication = async () => {
  const host = await createSource("court");
  const republisher = await createSource("republisher");
  await store({
    sourceId: host.id,
    input: observation({
      sourceDocumentId: HOST_DOCUMENT_ID,
      text: "Úřední znění rozsudku Nejvyššího soudu.",
    }),
    order: HOST_ORDER,
  });
  await store({
    sourceId: republisher.id,
    input: observation({
      sourceDocumentId: PUBLICATION_ID,
      text: "Znění rozsudku převzaté do sbírky.",
    }),
    order: 1,
  });
  const hostRow = await onlyRow(host.id);
  await linkRepublished((await onlyRow(republisher.id)).id, hostRow.id);
  expect(await identityOwner(republisher.id, PUBLICATION_ID)).toEqual([
    hostRow.id,
  ]);
  // The link retires the republished row; later writes must leave it so.
  const publicationRow = await onlyRow(republisher.id);
  expect(publicationRow.retiredAt).not.toBeNull();
  return { host, republisher, hostRow, publicationRow };
};

/** The republished publication as its source serves it later, changed. */
const changedPublication = () =>
  observation({
    sourceDocumentId: PUBLICATION_ID,
    caseNumber: "30 Cdo 2418/2025",
    decisionDate: "2025-09-17",
    text: "Pozdější znění ze sbírky, které úřední rozsudek nesmí přepsat.",
  });

const resolutionOf = async (
  sourceId: SafeId<"caseLawSource">,
  input: IngestionResult,
) => {
  const observed = observeDecision({ input, sourceId }).unwrap();
  return await scopedDb(
    async (tx) =>
      await resolveDecisionIdentityTx(tx, {
        ...observed,
        sourceId,
        statedEcliIdentity: contractFor(null).statedEcliIdentity,
        proposedDecisionId: createSafeId<"caseLawDecision">(),
      }),
  );
};

test("an older shared rule cannot replace content proved by a newer epoch", async () => {
  const { id: sourceId } = await createSource("shared-rule-fence");
  const sourceDocumentId = `rule-fence-${sourceId}`;
  const input = observation({ sourceDocumentId });
  expect((await store({ sourceId, input, order: HOST_ORDER })).status).toBe(
    PROCESS_DECISION_STATUS.COMPLETE,
  );
  const before = await onlyRow(sourceId);
  const sourceRawS3Key = "case-law/raw/shared-rule-fence";
  const newerEpoch = SHARED_TEXT_RULE_CURRENT_EPOCH + 1;
  await db
    .update(caseLawDecisions)
    .set({ sourceRawS3Key, sharedTextRuleEpoch: newerEpoch })
    .where(eq(caseLawDecisions.id, before.id));

  const olderOutput = observation({
    sourceDocumentId,
    text: "Older rule output",
  });
  const result = await processStoredDecision(
    {
      sourceId,
      input: { ...olderOutput, rawHash: input.rawHash },
      decisionId: before.id,
      sourceRawS3Key,
      scopedDb,
      corpus,
      observedAt: new Date("2026-11-02T11:00:00Z"),
      observationOrder: BigInt(HOST_ORDER + 1),
    },
    async () => sourceContractForAdapter("cz-ns"),
  );
  expect(result.unwrap()).toMatchObject({
    status: PROCESS_DECISION_STATUS.COMPLETE,
    inserted: false,
  });
  const after = await onlyRow(sourceId);
  expect(after.fulltext).toBe(before.fulltext);
  expect(after.sourceObservationOrder).toBe(before.sourceObservationOrder);
  expect(after.sharedTextRuleEpoch).toBe(newerEpoch);
});

test("an older parser cannot replace what a newer parser of the source read", async () => {
  const { id: sourceId } = await createSource("newer-parser");
  const sourceDocumentId = "newer-parser";
  const readByNewer = {
    ...observation({ sourceDocumentId }),
    parserVersion: 23,
  };
  await store({ sourceId, input: readByNewer, order: HOST_ORDER });
  const before = await onlyRow(sourceId);
  expect(before.parserVersion).toBe(23);

  // A lagging worker's parser reads a changed publisher input: the page
  // waits for a worker whose parser is at least the row's.
  const changedByOlder = {
    ...observation({ sourceDocumentId, text: "Updated judgment" }),
    parserVersion: 21,
  };
  expect(
    await store({ sourceId, input: changedByOlder, order: HOST_ORDER + 1 }),
  ).toMatchObject({
    status: PROCESS_DECISION_STATUS.RETRYABLE,
    reason: PROCESS_DECISION_RETRY_REASON.NEWER_PARSER_VERSION,
  });
  expect(await onlyRow(sourceId)).toEqual(before);

  // The same publisher input read again by the lagging parser leaves the
  // row as the newer parser stored it.
  expect(
    await store({
      sourceId,
      input: { ...readByNewer, parserVersion: 21 },
      order: HOST_ORDER + 2,
    }),
  ).toMatchObject({ status: PROCESS_DECISION_STATUS.COMPLETE });
  // Forced past the unchanged-input skip, the fence turns the write away
  // and the attempt settles instead of planning again.
  expect(
    (
      await processDecision(
        {
          sourceId,
          input: { ...readByNewer, parserVersion: 21 },
          scopedDb,
          corpus,
          observedAt: new Date(Date.UTC(2026, 10, 2, 9, 0, HOST_ORDER + 3)),
          observationOrder: BigInt(HOST_ORDER + 3),
          refresh: DECISION_REFRESH.ALWAYS,
        },
        async () => await Promise.resolve(contractFor(null)),
      )
    ).unwrap(),
  ).toMatchObject({ status: PROCESS_DECISION_STATUS.COMPLETE });
  const after = await onlyRow(sourceId);
  expect(after.parserVersion).toBe(23);
  expect(after.fulltext).toBe(before.fulltext);
  expect(after.metadata).toEqual(before.metadata);

  // A worker at the row's parser writes the changed input.
  expect(
    await store({
      sourceId,
      input: { ...changedByOlder, parserVersion: 23 },
      order: HOST_ORDER + 4,
    }),
  ).toMatchObject({ status: PROCESS_DECISION_STATUS.COMPLETE });
  const updated = await onlyRow(sourceId);
  expect(updated.parserVersion).toBe(23);
  expect(updated.sourceHash).toBe(changedByOlder.rawHash);

  // The same bytes, which the lagging parser reads differently: what it
  // would write is the pipeline's own judgement, so the page waits for a
  // parser that can judge it.
  const sameBytesReadDifferently = {
    ...observation({
      sourceDocumentId,
      text: "Read differently",
      ecli: "ECLI:CZ:NS:2025:21.CDO.1.2025.1",
    }),
    rawHash: changedByOlder.rawHash,
    parserVersion: 21,
  };
  expect(
    (
      await processDecision(
        {
          sourceId,
          input: sameBytesReadDifferently,
          scopedDb,
          corpus,
          observedAt: new Date(Date.UTC(2026, 10, 2, 9, 0, HOST_ORDER + 5)),
          observationOrder: BigInt(HOST_ORDER + 5),
          refresh: DECISION_REFRESH.ALWAYS,
        },
        async () => await Promise.resolve(contractFor(null)),
      )
    ).unwrap(),
  ).toMatchObject({
    status: PROCESS_DECISION_STATUS.RETRYABLE,
    reason: PROCESS_DECISION_RETRY_REASON.NEWER_PARSER_VERSION,
  });
  expect(await onlyRow(sourceId)).toEqual(updated);

  // A result that states no parser version is not held for a worker that
  // may never come; it is written, and the row keeps its parser.
  const unstamped = observation({ sourceDocumentId, text: "Unstamped" });
  expect(unstamped.parserVersion).toBeUndefined();
  expect(
    await store({ sourceId, input: unstamped, order: HOST_ORDER + 6 }),
  ).toMatchObject({ status: PROCESS_DECISION_STATUS.COMPLETE });
  const afterUnstamped = await onlyRow(sourceId);
  expect(afterUnstamped.sourceHash).toBe(unstamped.rawHash);
  expect(afterUnstamped.parserVersion).toBe(23);
});

test("an older parser waits on a pending row a newer parser read; its partial observation does not", async () => {
  const { id: sourceId } = await createSource("newer-parser-pending");
  const sourceDocumentId = "newer-parser-pending";
  const readByNewer = {
    ...observation({ sourceDocumentId }),
    parserVersion: 23,
  };
  await store({ sourceId, input: readByNewer, order: HOST_ORDER });
  const stored = await onlyRow(sourceId);
  // The newer parser's write left the row's mirror to be repaired.
  await db
    .update(caseLawDecisions)
    .set({ corpusMirrorStatus: CASE_LAW_CORPUS_MIRROR_STATUS.PENDING })
    .where(eq(caseLawDecisions.id, stored.id));
  const pending = await onlyRow(sourceId);

  // The lagging parser cannot repair what the newer one read: the page
  // waits for a compatible worker, and no corpus write failed.
  expect(
    (
      await processDecision(
        {
          sourceId,
          input: { ...readByNewer, parserVersion: 21 },
          scopedDb,
          corpus,
          observedAt: new Date(Date.UTC(2026, 10, 2, 9, 0, HOST_ORDER + 1)),
          observationOrder: BigInt(HOST_ORDER + 1),
          refresh: DECISION_REFRESH.ALWAYS,
        },
        async () => await Promise.resolve(contractFor(null)),
      )
    ).unwrap(),
  ).toMatchObject({
    status: PROCESS_DECISION_STATUS.RETRYABLE,
    reason: PROCESS_DECISION_RETRY_REASON.NEWER_PARSER_VERSION,
  });
  expect(await onlyRow(sourceId)).toEqual(pending);

  // A partial observation records no parser and keeps the row's detail, so
  // it is not held: it moves the row's watermark.
  const partial = {
    ...readByNewer,
    sourceDocumentId: "canonical",
    sourceDocumentIdAliases: [sourceDocumentId],
    decisionDate: HELD_DATE,
    caseNumberIsPlaceholder: true,
    parserVersion: 21,
  };
  expect(
    classifyObservation({ result: partial, existing: pending })
      .preservesExistingDetail,
  ).toBe(true);
  expect(
    await store({ sourceId, input: partial, order: HOST_ORDER + 2 }),
  ).toMatchObject({ status: PROCESS_DECISION_STATUS.COMPLETE });
  const afterPartial = await onlyRow(sourceId);
  expect(afterPartial.sourceObservationOrder).toBe(BigInt(HOST_ORDER + 2));
  expect(afterPartial.sourceDocumentId).toBe("canonical");
  expect(afterPartial.parserVersion).toBe(23);
});

test("a newer publisher input holds the page when the worker cannot apply the stored rule epoch", async () => {
  const { id: sourceId } = await createSource("shared-rule-new-input");
  const sourceDocumentId = "shared-rule-new-input";
  const input = observation({ sourceDocumentId });
  await store({ sourceId, input, order: HOST_ORDER });
  const original = await onlyRow(sourceId);
  await db
    .update(caseLawDecisions)
    .set({ sharedTextRuleEpoch: SHARED_TEXT_RULE_CURRENT_EPOCH + 1 })
    .where(eq(caseLawDecisions.id, original.id));
  const before = await onlyRow(sourceId);

  const replacement = observation({
    sourceDocumentId,
    text: "Updated judgment",
  });
  const sameHashChangedDetail = {
    ...observation({
      sourceDocumentId,
      text: "Updated detail",
      metadata: {
        ingestion: { sourceTier: "detail", detailHash: "replacement-detail" },
      },
    }),
    rawHash: input.rawHash,
  };
  const newlyStatedEcli = observation({
    sourceDocumentId,
    ecli: "ECLI:CZ:NS:2025:FIXTURE.1",
  });
  expect(newlyStatedEcli.rawHash).toBe(input.rawHash);
  for (const candidate of [
    replacement,
    sameHashChangedDetail,
    newlyStatedEcli,
  ]) {
    expect(
      await store({ sourceId, input: candidate, order: HOST_ORDER + 1 }),
    ).toMatchObject({
      status: PROCESS_DECISION_STATUS.RETRYABLE,
      reason: PROCESS_DECISION_RETRY_REASON.NEWER_RULE_EPOCH,
    });
  }
  expect(
    await store({ sourceId, input: replacement, order: HOST_ORDER - 1 }),
  ).toMatchObject({ status: PROCESS_DECISION_STATUS.COMPLETE });
  expect(await onlyRow(sourceId)).toEqual(before);
});

test("a superseded retained claim cannot advance a partial observation watermark", async () => {
  const { id: sourceId } = await createSource("superseded-partial-claim");
  const sourceDocumentId = "superseded-partial-claim";
  const input = observation({ sourceDocumentId });
  await store({ sourceId, input, order: HOST_ORDER });
  const before = await onlyRow(sourceId);
  const partial = { ...input, caseNumberIsPlaceholder: true };
  expect(
    classifyObservation({ result: partial, existing: before })
      .preservesExistingDetail,
  ).toBe(true);
  const order = BigInt(HOST_ORDER + 1);

  const result = await processDecision(
    {
      sourceId,
      input: partial,
      scopedDb,
      corpus,
      observedAt: new Date("2026-11-02T11:00:00Z"),
      observationOrder: order,
      refresh: DECISION_REFRESH.ALWAYS,
      retainedEvidenceClaim: {
        sourceId,
        claimId: "superseded",
        recordIdentity: sourceDocumentId,
        payloadHash: partial.rawHash,
        errorType: "parse-exception",
        observationOrder: order,
        retryClass: EVIDENCE_RETRY_CLASS.INTERNAL,
        targetRuleVersion: null,
        retryRuleVersion: null,
        attempt: 1,
        readmissions: 0,
      },
    },
    async () => contractFor(null),
  );
  expect(result.unwrap()).toMatchObject({
    status: PROCESS_DECISION_STATUS.COMPLETE,
  });
  expect(await onlyRow(sourceId)).toEqual(before);
});

test("replacing a retained input clears the previous input's shared rule proof", async () => {
  const { id: sourceId } = await createSource("shared-rule-replacement");
  const sourceDocumentId = "shared-rule-replacement";
  await store({
    sourceId,
    input: observation({ sourceDocumentId }),
    order: HOST_ORDER,
  });
  const before = await onlyRow(sourceId);
  await db
    .update(caseLawDecisions)
    .set({
      sourceRawS3Key: "case-law/raw/shared-rule-previous",
      sharedTextRuleEpoch: SHARED_TEXT_RULE_CURRENT_EPOCH,
      sharedTextRuleVersions: SHARED_TEXT_RULE_CURRENT_VERSIONS,
      sharedTextRuleEvidence: { [RTF_RESIDUE_RULE_ID]: "absent" },
    })
    .where(eq(caseLawDecisions.id, before.id));

  const replacement = observation({
    sourceDocumentId,
    text: "Updated judgment",
  });
  expect(
    (await store({ sourceId, input: replacement, order: HOST_ORDER + 1 }))
      .status,
  ).toBe(PROCESS_DECISION_STATUS.COMPLETE);
  expect(await onlyRow(sourceId)).toMatchObject({
    sourceHash: replacement.rawHash,
    sourceRawS3Key: null,
    sharedTextRuleEpoch: null,
    sharedTextRuleVersions: null,
    sharedTextRuleEvidence: null,
  });
});

test("a newer shared rule winner keeps its pending mirror retryable", async () => {
  const { id: sourceId } = await createSource("shared-rule-mirror");
  const sourceDocumentId = "shared-rule-mirror";
  await store({
    sourceId,
    input: observation({ sourceDocumentId }),
    order: HOST_ORDER,
  });
  const before = await onlyRow(sourceId);
  const winnerOrder = BigInt(HOST_ORDER + 2);
  const newerEpoch = SHARED_TEXT_RULE_CURRENT_EPOCH + 1;
  const outcome = await processDecision(
    {
      sourceId,
      input: observation({ sourceDocumentId, text: "Older rule output" }),
      scopedDb,
      corpus,
      observedAt: new Date("2026-11-02T10:00:00Z"),
      observationOrder: BigInt(HOST_ORDER + 1),
      graphTurn: async (write) => {
        await db
          .update(caseLawDecisions)
          .set({
            sourceObservationOrder: winnerOrder,
            corpusMirrorStatus: CASE_LAW_CORPUS_MIRROR_STATUS.PENDING,
            sharedTextRuleEpoch: newerEpoch,
            textS3Key: null,
            normalizedS3Key: null,
            astS3Key: null,
            contentHash: null,
          })
          .where(eq(caseLawDecisions.id, before.id));
        return await write();
      },
    },
    async () => contractFor(null),
  );
  expect(outcome.unwrap()).toMatchObject({
    status: PROCESS_DECISION_STATUS.RETRYABLE,
    reason: PROCESS_DECISION_RETRY_REASON.CORPUS_WRITE,
  });
  expect(await onlyRow(sourceId)).toMatchObject({
    sourceObservationOrder: winnerOrder,
    corpusMirrorStatus: CASE_LAW_CORPUS_MIRROR_STATUS.PENDING,
    sharedTextRuleEpoch: newerEpoch,
    fulltext: before.fulltext,
  });
});

describe("an observation of a document retired into its twin", () => {
  const TWIN_DOCUMENT_ID = "court-1-again";

  const OLDER_TWIN_DOCUMENT_ID = "court-1-again-before-rekey";

  /**
   * One source's two documents of one ruling, the second retired. With
   * `rekeyed`, the second document was re-keyed before the link: its row is
   * stored under its current id, and the publisher's earlier id still names
   * it, so the link moves both identities.
   */
  const linkedTwins = async ({ rekeyed = false } = {}) => {
    const source = await createSource("twins");
    await store({
      sourceId: source.id,
      input: observation({ sourceDocumentId: HOST_DOCUMENT_ID }),
      order: HOST_ORDER,
    });
    const canonical = await onlyRow(source.id);
    await store({
      sourceId: source.id,
      input: observation({
        sourceDocumentId: TWIN_DOCUMENT_ID,
        caseNumber: "30 Cdo 2418/2025",
      }),
      order: HOST_ORDER,
    });
    const twin =
      (await rowsOf(source.id)).find(({ id }) => id !== canonical.id) ??
      panic("The second document must have its own decision");
    if (rekeyed) {
      await db.insert(caseLawDecisionSourceIdentities).values({
        sourceId: source.id,
        sourceDocumentId: OLDER_TWIN_DOCUMENT_ID,
        decisionId: twin.id,
      });
    }
    await linkRepublished(
      twin.id,
      canonical.id,
      CASE_LAW_DECISION_ALIAS_PAIR_KIND.sourceTwin,
    );
    expect(await identityOwner(source.id, TWIN_DOCUMENT_ID)).toEqual([
      canonical.id,
    ]);
    return { source, canonical, twin, linked: await rowsOf(source.id) };
  };

  const changedTwin = () =>
    observation({
      sourceDocumentId: TWIN_DOCUMENT_ID,
      caseNumber: "30 Cdo 2418/2025",
      text: "Pozdější znění druhého dokumentu, které první nesmí přepsat.",
    });

  test("leaves both decisions as they were, observed or parsed again", async () => {
    const { canonical, linked, source, twin } = await linkedTwins();
    expect(await resolutionOf(source.id, changedTwin())).toMatchObject({
      type: DECISION_IDENTITY_OUTCOME.ABSORBED,
    });
    expect(
      await store({
        sourceId: source.id,
        input: changedTwin(),
        order: HOST_ORDER + 3,
      }),
    ).toMatchObject({
      status: PROCESS_DECISION_STATUS.COMPLETE,
      inserted: false,
    });
    expect(await rowsOf(source.id)).toEqual(linked);

    for (const decisionId of [canonical.id, twin.id]) {
      const replayed = await processStoredDecision(
        {
          sourceId: source.id,
          input: changedTwin(),
          decisionId,
          sourceRawS3Key: `raw/${TWIN_DOCUMENT_ID}`,
          scopedDb,
          corpus,
          observedAt: new Date("2026-11-02T11:00:00Z"),
          observationOrder: BigInt(HOST_ORDER + 4),
        },
        async () => await Promise.resolve(contractFor(null)),
      );
      expect(replayed.unwrap()).toMatchObject({ inserted: false });
      expect(await rowsOf(source.id)).toEqual(linked);
    }
    expect(await failureKindsOf(source.id)).toEqual([]);
  });

  test("an older identity of the twin, moved by the link, writes nothing either", async () => {
    const { canonical, linked, source } = await linkedTwins({ rekeyed: true });
    expect(await identityOwner(source.id, OLDER_TWIN_DOCUMENT_ID)).toEqual([
      canonical.id,
    ]);

    const olderTwin = observation({
      sourceDocumentId: OLDER_TWIN_DOCUMENT_ID,
      caseNumber: "30 Cdo 2418/2025",
      text: "Znění pod dřívějším číslem, které první dokument nesmí přepsat.",
    });
    expect(await resolutionOf(source.id, olderTwin)).toMatchObject({
      type: DECISION_IDENTITY_OUTCOME.ABSORBED,
      decisionId: canonical.id,
    });
    expect(
      await store({
        sourceId: source.id,
        input: olderTwin,
        order: HOST_ORDER + 3,
      }),
    ).toMatchObject({
      status: PROCESS_DECISION_STATUS.COMPLETE,
      inserted: false,
    });
    expect(await rowsOf(source.id)).toEqual(linked);
    expect(await failureKindsOf(source.id)).toEqual([]);

    // The decision that stays still takes its own document.
    await store({
      sourceId: source.id,
      input: observation({
        sourceDocumentId: HOST_DOCUMENT_ID,
        text: "Opravené úřední znění rozsudku.",
      }),
      order: HOST_ORDER + 4,
    });
    expect(
      (await rowsOf(source.id)).find(({ id }) => id === canonical.id)?.fulltext,
    ).toContain("Opravené úřední znění");
  });

  test("the twin under a new id, listing its old one, writes nothing either", async () => {
    const { canonical, linked, source } = await linkedTwins();
    const renamedTwin = observation({
      sourceDocumentId: "court-1-again-renamed",
      sourceDocumentIdAliases: [TWIN_DOCUMENT_ID],
      caseNumber: "30 Cdo 2418/2025",
      text: "Znění pod novým číslem, které první dokument nesmí přepsat.",
    });
    expect(await resolutionOf(source.id, renamedTwin)).toMatchObject({
      type: DECISION_IDENTITY_OUTCOME.ABSORBED,
      decisionId: canonical.id,
    });
    await store({
      sourceId: source.id,
      input: renamedTwin,
      order: HOST_ORDER + 3,
    });
    expect(await rowsOf(source.id)).toEqual(linked);
    expect(await identityOwner(source.id, "court-1-again-renamed")).toEqual([]);

    // The document that stays, under a new id listing its old one, is
    // still its decision's.
    const renamedHost = observation({
      sourceDocumentId: "court-1-renamed",
      sourceDocumentIdAliases: [HOST_DOCUMENT_ID],
      text: "Opravené úřední znění pod novým číslem.",
    });
    expect(await resolutionOf(source.id, renamedHost)).not.toMatchObject({
      type: DECISION_IDENTITY_OUTCOME.ABSORBED,
    });
    await store({
      sourceId: source.id,
      input: renamedHost,
      order: HOST_ORDER + 4,
    });
    expect(
      (await rowsOf(source.id)).find(({ id }) => id === canonical.id)?.fulltext,
    ).toContain("pod novým číslem");
  });

  test("the document that stays is still refreshed", async () => {
    const { canonical, source, twin } = await linkedTwins();
    await store({
      sourceId: source.id,
      input: observation({
        sourceDocumentId: HOST_DOCUMENT_ID,
        text: "Opravené úřední znění rozsudku.",
      }),
      order: HOST_ORDER + 1,
    });
    const rows = await rowsOf(source.id);
    expect(rows.find(({ id }) => id === canonical.id)?.fulltext).toContain(
      "Opravené úřední znění",
    );
    expect(rows.find(({ id }) => id === twin.id)?.fulltext).toBe(twin.fulltext);
  });
});

describe("an observation reaching another source's decision", () => {
  test("leaves the decision as its source wrote it and parks the observation", async () => {
    const { host, republisher, hostRow, publicationRow } =
      await aliasedPublication();
    const later = changedPublication();
    // The fixture reaches the fault: the observation is newer than the row's
    // own order and says something else than the row holds.
    expect(hostRow.sourceObservationOrder).toBe(BigInt(HOST_ORDER));
    expect(hostRow.fulltext).not.toContain("Pozdější znění");

    expect(await resolutionOf(republisher.id, later)).toEqual({
      type: DECISION_IDENTITY_OUTCOME.FOREIGN_OWNER,
      decisionId: hostRow.id,
      ownerSourceId: host.id,
      redactedAt: null,
    });

    const outcome = await store({
      sourceId: republisher.id,
      input: later,
      order: HOST_ORDER + 3,
    });
    expect(outcome).toEqual({
      status: PROCESS_DECISION_STATUS.COMPLETE,
      inserted: false,
      kept: PROCESS_DECISION_KEPT.NOTHING,
      searchVectorFailed: false,
    });
    expect(await onlyRow(host.id)).toEqual(hostRow);
    expect(await onlyRow(republisher.id)).toEqual(publicationRow);
    expect(await failuresOf(republisher.id)).toEqual([
      {
        errorType: INGESTION_PARK_KIND.FOREIGN_OWNER,
        recordIdentity: parkIdentity(
          INGESTION_PARK_KIND.FOREIGN_OWNER,
          hostRow.id,
          PUBLICATION_ID,
        ),
      },
    ]);
    // The latest input is retained for review, and the identity still names
    // the decision the link chose.
    expect(await evidenceOrdersOf(republisher.id)).toEqual([
      BigInt(HOST_ORDER + 3),
    ]);
    expect(await identityOwner(republisher.id, PUBLICATION_ID)).toEqual([
      hostRow.id,
    ]);

    // A replay of the same observation converges on the same state.
    await store({ sourceId: republisher.id, input: later, order: 9 });
    expect(await onlyRow(host.id)).toEqual(hostRow);
    expect(await failureKindsOf(republisher.id)).toEqual([
      INGESTION_PARK_KIND.FOREIGN_OWNER,
    ]);
    expect(await evidenceOrdersOf(republisher.id)).toEqual([9n]);
  });

  test("parks one row per linked decision, keeping only the latest input", async () => {
    const { republisher, hostRow } = await aliasedPublication();
    // The park's key does not follow the payload, which a keyless record
    // would otherwise fall back to.
    const payloads = ["Znění A.", "Znění B.", "Znění C."].map((text) =>
      observation({ sourceDocumentId: PUBLICATION_ID, text }),
    );
    expect(new Set(payloads.map(({ rawHash }) => rawHash)).size).toBe(3);
    for (const [index, input] of payloads.entries()) {
      await store({ sourceId: republisher.id, input, order: 10 + index });
    }
    // A late replay of an earlier payload does not bring it back.
    await store({
      sourceId: republisher.id,
      input: payloads.at(0) ?? panic("The first payload must exist"),
      order: 9,
    });
    expect(await failuresOf(republisher.id)).toEqual([
      {
        errorType: INGESTION_PARK_KIND.FOREIGN_OWNER,
        recordIdentity: parkIdentity(
          INGESTION_PARK_KIND.FOREIGN_OWNER,
          hostRow.id,
          PUBLICATION_ID,
        ),
      },
    ]);
    expect(await evidenceOrdersOf(republisher.id)).toEqual([12n]);
  });

  test("an erased decision of another source completes without a park", async () => {
    const { host, republisher, hostRow } = await aliasedPublication();
    await db
      .update(caseLawDecisions)
      // What a takedown leaves of a row, as the erasure fence writes it.
      .set({
        redactedAt: new Date("2026-11-20T10:00:00.000Z"),
        fulltext: null,
        sections: null,
        documentAst: null,
        contentHash: null,
        sourceRaw: null,
      })
      .where(eq(caseLawDecisions.id, hostRow.id));
    const erased = await onlyRow(host.id);
    const outcome = await store({
      sourceId: republisher.id,
      input: changedPublication(),
      order: HOST_ORDER + 3,
    });
    expect(outcome).toEqual({
      status: PROCESS_DECISION_STATUS.COMPLETE,
      inserted: false,
      kept: PROCESS_DECISION_KEPT.TAKEN_DOWN,
      searchVectorFailed: false,
    });
    expect(await onlyRow(host.id)).toEqual(erased);
    expect(await failureKindsOf(republisher.id)).toEqual([]);
  });

  test("a source still refreshes its own decision", async () => {
    const { host, hostRow } = await aliasedPublication();
    const outcome = await store({
      sourceId: host.id,
      input: observation({
        sourceDocumentId: HOST_DOCUMENT_ID,
        text: "Opravené úřední znění rozsudku.",
      }),
      order: HOST_ORDER + 1,
    });
    expect(outcome.status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
    const refreshed = await onlyRow(host.id);
    expect(refreshed.id).toBe(hostRow.id);
    expect(refreshed.fulltext).toContain("Opravené úřední znění");
    expect(refreshed.sourceObservationOrder).toBe(BigInt(HOST_ORDER + 1));
    expect(await failureKindsOf(host.id)).toEqual([]);
  });

  test("the row update refuses a write planned against another source's row", async () => {
    const host = await createSource("court");
    const foreign = await createSource("republisher");
    await store({
      sourceId: host.id,
      input: observation({ sourceDocumentId: HOST_DOCUMENT_ID }),
      order: HOST_ORDER,
    });
    const before = await onlyRow(host.id);
    const input = observation({
      sourceDocumentId: HOST_DOCUMENT_ID,
      text: "Znění, které k rozhodnutí patří jinému zdroji.",
    });
    // Planned as the owner would plan it, then written as another source:
    // only the update's own predicate stands between the two.
    const observed = observeDecision({ input, sourceId: host.id }).unwrap();
    const resolution = await resolutionOf(host.id, input);
    const identity =
      resolution.type === DECISION_IDENTITY_OUTCOME.RESOLVED
        ? resolution
        : panic("The owner resolves its own decision");
    const existing =
      identity.existing ?? panic("The owner's decision must be stored");
    const plan = (
      await planDecisionWrite({
        adapterKey: parseDatabaseCitationSourceKey(
          foreign.adapterKey,
          "decision-owner.db.test",
        ),
        languageIdentity: languageIdentityForAdapter(foreign.adapterKey),
        result: observed.observed,
        existing,
        decisionId: existing.id,
        sourceId: foreign.id,
        scopedDb,
        corpus,
        incomingCarriesDocument: true,
        polarityRules: undefined,
      })
    ).unwrap();
    if ("status" in plan) {
      panic("The refresh must produce a write plan");
    }
    const write: DecisionRowWrite = {
      existing,
      composition: identity.composition,
      persistedSourceDocumentId: identity.persistedSourceDocumentId,
      ecliIdentity: identity.ecliIdentity,
      decisionId: existing.id,
      sourceId: foreign.id,
      result: observed.observed,
      printedCaseNumber: observed.printedCaseNumber,
      persistedDecisionDate: observed.persistedDecisionDate,
      storageIdentity: observed.storageIdentity,
      composedSupplements: [],
      observedAt: new Date("2026-11-02T10:00:00Z"),
      observationOrder: BigInt(HOST_ORDER + 3),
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
    expect((await writeDecisionRowWithSlug(scopedDb, write)).unwrap()).toBe(
      DECISION_ROW_WRITE_STATUS.FOREIGN_OWNER,
    );
    expect(await onlyRow(host.id)).toEqual(before);

    // An unchanged observation only advances the watermark; that update
    // carries the same predicate.
    const unchanged = observeDecision({
      input: observation({ sourceDocumentId: HOST_DOCUMENT_ID }),
      sourceId: host.id,
    }).unwrap().observed;
    expect(
      await resolveExistingDecisionPolicy({
        scopedDb,
        sourceId: foreign.id,
        existing,
        result: unchanged,
        shape: classifyObservation({ result: unchanged, existing }),
        observedAt: new Date("2026-11-02T11:00:00Z"),
        observationOrder: BigInt(HOST_ORDER + 4),
        refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
        sourceFingerprintVersion: existing.sourceHashVersion,
        sourceFingerprintFromStoredRaw: async () =>
          await Promise.resolve(Result.ok(unchanged.rawHash)),
      }),
    ).toEqual({
      status: FOREIGN_OWNER,
      decisionId: existing.id,
      ownerSourceId: host.id,
    });
    expect(await onlyRow(host.id)).toEqual(before);
  });

  // timeout: each generated case seeds two sources and runs up to four
  // pipeline writes and a republication link against PGlite.
  test("no observation changes a decision another source owns", async () => {
    await assertProperty(
      "no observation changes a decision another source owns",
      fc.property(
        fc.record({
          observer: fc.constantFrom("court", "republisher"),
          linked: fc.boolean(),
          sourceDocumentId: fc.constantFrom(HOST_DOCUMENT_ID, PUBLICATION_ID),
          docketChanged: fc.boolean(),
          dateChanged: fc.boolean(),
          textChanged: fc.boolean(),
          order: fc.integer({ min: 1, max: 12 }),
        }),
        async ({
          observer,
          linked,
          sourceDocumentId,
          docketChanged,
          dateChanged,
          textChanged,
          order,
        }) => {
          const host = await createSource("court");
          const republisher = await createSource("republisher");
          await store({
            sourceId: host.id,
            input: observation({ sourceDocumentId: HOST_DOCUMENT_ID }),
            order: HOST_ORDER,
          });
          await store({
            sourceId: republisher.id,
            input: observation({ sourceDocumentId: PUBLICATION_ID }),
            order: 1,
          });
          const hostRow = await onlyRow(host.id);
          if (linked) {
            await linkRepublished(
              (await onlyRow(republisher.id)).id,
              hostRow.id,
            );
          }
          const observing = observer === "court" ? host : republisher;
          const other = observer === "court" ? republisher : host;
          const otherRows = await rowsOf(other.id);
          const input = observation({
            sourceDocumentId,
            ...(docketChanged ? { caseNumber: "30 Cdo 2418/2025" } : {}),
            ...(dateChanged ? { decisionDate: "2025-09-17" } : {}),
            ...(textChanged ? { text: "Pozměněné znění rozhodnutí." } : {}),
          });
          const reachesOtherSource =
            linked &&
            observer === "republisher" &&
            sourceDocumentId === PUBLICATION_ID;
          const resolution = await resolutionOf(observing.id, input);
          expect(resolution.type).toBe(
            reachesOtherSource
              ? DECISION_IDENTITY_OUTCOME.FOREIGN_OWNER
              : DECISION_IDENTITY_OUTCOME.RESOLVED,
          );

          await store({ sourceId: observing.id, input, order });

          expect(await rowsOf(other.id)).toEqual(otherRows);
          expect(
            (await failureKindsOf(observing.id)).includes(
              INGESTION_PARK_KIND.FOREIGN_OWNER,
            ),
          ).toBe(reachesOtherSource);
        },
      ),
      { numRuns: 16 },
    );
  }, 240_000);
});

describe("a record that declares a held-decision attachment", () => {
  const declarationFor = (hostKey: string): HeldDecisionAttachment<string> => ({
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

  const collectionEntry = (sourceDocumentId: string, caseNumber: string) =>
    observation({
      sourceDocumentId,
      caseNumber,
      decisionDate: HELD_DATE,
      ecli: caseNumber === HELD_DOCKET ? COLLECTION_ECLI : undefined,
      text: `Sbírkový text ${sourceDocumentId}`,
      metadata: {
        [COLLECTION_METADATA_KEY]: {
          number: 9,
          year: 1971,
          legalSentence: "Právní věta.",
        },
      },
      identifiers: [
        { type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER, value: caseNumber },
        {
          type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
          value: "R 9/1971",
        },
      ],
    });

  const heldSources = async (
    docket = HELD_DOCKET,
    fields: Partial<ObservationOptions> = {},
  ) => {
    const host = await createSource("court");
    const collection = await createSource("collection");
    await store({
      sourceId: host.id,
      input: observation({
        sourceDocumentId: HOST_DOCUMENT_ID,
        caseNumber: docket,
        decisionDate: HELD_DATE,
        ecli: docket === HELD_DOCKET ? HELD_ECLI : undefined,
        ...fields,
      }),
      order: HOST_ORDER,
    });
    return {
      host,
      collection,
      declaration: declarationFor(host.adapterKey),
      hostRow: await onlyRow(host.id),
    };
  };

  test("attached refresh compares the date retained by the source policy", async () => {
    const caseNumber = "2 Cdon 7042/1997";
    const { host, collection, declaration, hostRow } =
      await heldSources(caseNumber);
    await store({
      sourceId: collection.id,
      input: collectionEntry("7042", caseNumber),
      order: 1,
      declaration,
    });
    const attachments = await db
      .select({ hostDecisionId: caseLawHeldDecisionAttachments.hostDecisionId })
      .from(caseLawHeldDecisionAttachments)
      .where(eq(caseLawHeldDecisionAttachments.sourceId, collection.id));
    expect(attachments).toEqual([{ hostDecisionId: hostRow.id }]);
    const candidateDate = "1999-05-21";
    const result = await processDecision(
      {
        sourceId: host.id,
        input: observation({
          sourceDocumentId: HOST_DOCUMENT_ID,
          caseNumber,
          decisionDate: candidateDate,
        }),
        scopedDb,
        corpus,
        observedAt: new Date("2026-11-02T10:00:00Z"),
        observationOrder: 20n,
      },
      async () => sourceContractForAdapter("hu-bhgy"),
    );
    expect(result.unwrap().status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
    const after = await onlyRow(host.id);
    expect(after.id).toBe(hostRow.id);
    expect(after.decisionDate).toBe(HELD_DATE);
    expect(
      after.metadata?.[DECISION_DATE_OBSERVATION_METADATA_KEY],
    ).toMatchObject({ type: "stored-date-disagrees", candidateDate });
  });

  const branch = "Krajský soud v Hradci Králové, pobočka Pardubice";
  const official = "Krajský soud v Hradci Králové – pobočka v Pardubicích";
  const supreme = "Najvyšší súd Slovenskej republiky";
  test.each([
    ["SVK", "Najvyšší súd", supreme, DOCKET, DOCKET],
    ["CZE", branch, official, DOCKET, DOCKET],
    ["EU", "Court", "Court", "120/78", "C-120/78"],
  ])(
    "recognises equivalent ruling references in %s",
    (country, court, name, caseNumber, next) => {
      const stored = { country, court, caseNumber, decisionDate: null };
      const incoming = { country, court: name, caseNumber: next };
      expect(keepsRulingIdentity(stored, incoming)).toBe(true);
    },
  );

  test.each([
    ["1 Cdo 1/2003, 1 Cdo 2/2003", "1 Cdo 1/2003", true],
    ["1 Cdo 1/2003", "1 Cdo 1/2003, 1 Cdo 2/2003", true],
    ["1 Cdo 1/2003, 1 Cdo 2/2003", "1 Cdo 3/2003", false],
    ["8 To 90/03-24", "8 To 90/2003-24", true],
    ["8 To 90/2003", "8 To 90/03-24", true],
    ["8 To 90/03-24", "8 To 91/2003-24", false],
    ["8 To 90/03-24", "8 To 90/1903-24", false],
  ])("compares the dockets %s and %s", (caseNumber, next, same) => {
    const stored = {
      country: "CZE",
      court: COURT,
      caseNumber,
      decisionDate: "2004-01-02",
    };
    expect(keepsRulingIdentity(stored, { ...stored, caseNumber: next })).toBe(
      same,
    );
    // The first date a decision gets reads the filing year the same way.
    expect(
      keepsRulingIdentity(
        { ...stored, decisionDate: null },
        { ...stored, caseNumber: next },
        { decisionDate: stored.decisionDate },
      ),
    ).toBe(same);
  });

  const ruling = (country: string, caseNumber: string) => ({
    country,
    court: COURT,
    caseNumber,
    decisionDate: "2021-06-10",
  });

  test.each([
    ["SVK", "7C&#x2F;221/1991", "7C/221/1991"],
    ["CZE", "2021-34", "6 Tdo 1/2021 - II."],
  ])(
    "only replay can prove the older spelling in %s",
    (country, prior, next) => {
      const stored = ruling(country, prior);
      const incoming = { ...stored, caseNumber: next, legacyCaseNumber: prior };
      expect(keepsRulingIdentity(stored, incoming)).toBe(false);
      expect(
        keepsRulingIdentity(stored, incoming, { replayCaseNumber: prior }),
      ).toBe(true);
      expect(
        keepsRulingIdentity(stored, incoming, { replayCaseNumber: next }),
      ).toBe(false);
    },
  );

  test.each([
    ["CZE", "22 Cdo 120/2026", "ECLI:CZ:NS:2026:22.CDO.120.2026"],
    ["SVK", "32Ps/10/2026", "ECLI:SK:OSGA:2026:2326201348"],
  ])("checks the ECLI ordinal in %s", (country, docket, base) => {
    const bare = ruling(country, docket);
    const stored = { ...bare, ecli: `${base}.1` };
    const other = { ...bare, ecli: `${base}.2` };
    expect(keepsRulingIdentity(stored, other)).toBe(false);
    expect(keepsRulingIdentity(stored, { ...other, legacyEcli: base })).toBe(
      false,
    );
    expect(
      keepsRulingIdentity(stored, { ...bare, ecli: stored.ecli.toLowerCase() }),
    ).toBe(true);
    expect(keepsRulingIdentity(stored, bare)).toBe(true);
    expect(keepsRulingIdentity(bare, other)).toBe(true);
    expect(
      keepsRulingIdentity(stored, {
        ...bare,
        ecli: base,
        legacyEcli: stored.ecli,
      }),
    ).toBe(true);
  });

  test.each([
    ["CZE", "6 Tdo 1/2021"],
    ["SVK", "5Obo/1/2021"],
  ])("retains the part but ignores the sheet in %s", (country, docket) => {
    const part = ruling(country, `${docket} - I.`);
    expect(keepsRulingIdentity(part, ruling(country, `${docket} - II.`))).toBe(
      false,
    );
    expect(keepsRulingIdentity(part, ruling(country, docket))).toBe(true);
    expect(keepsRulingIdentity(ruling(country, docket), part)).toBe(true);
    expect(
      keepsRulingIdentity(part, ruling(country, `${docket} - II.`), {
        replayCaseNumber: part.caseNumber,
      }),
    ).toBe(false);
    expect(
      keepsRulingIdentity(
        ruling(country, `${docket}-32`),
        ruling(country, `${docket}-33`),
      ),
    ).toBe(true);
  });

  test.each([
    ["CZE", "1 Cdo 1/2003", "1 Cdo 2/2003"],
    ["SVK", "5Obo/1/2020", "5Obo/2/2020"],
  ])("a list cannot bridge two leading dockets in %s", (country, one, two) => {
    const first = ruling(country, one);
    const both = ruling(country, `${one}, ${two}`);
    expect(keepsRulingIdentity(first, both)).toBe(true);
    expect(keepsRulingIdentity(both, first)).toBe(true);
    expect(keepsRulingIdentity(both, ruling(country, two))).toBe(false);
    expect(
      keepsRulingIdentity(both, ruling(country, two), {
        replayCaseNumber: both.caseNumber,
      }),
    ).toBe(false);
    expect(keepsRulingIdentity(both, ruling(country, `${two}; ${one}`))).toBe(
      false,
    );
  });

  test("replay cannot move a docket behind an unreadable leader", () => {
    const stored = ruling("CZE", "1 Cdo 1/2003");
    expect(
      keepsRulingIdentity(
        stored,
        ruling("CZE", `2021-34, ${stored.caseNumber}`),
        { replayCaseNumber: stored.caseNumber },
      ),
    ).toBe(false);
  });

  test.each(["", "- I."])(
    "replay also checks a separately listed second docket %s",
    (suffix) => {
      const stored = ruling("CZE", "1 Cdo 1/2003");
      expect(
        keepsRulingIdentity(
          stored,
          {
            ...stored,
            caseNumber: "2021-34",
            metadata: { additionalCaseNumbers: [stored.caseNumber + suffix] },
          },
          { replayCaseNumber: stored.caseNumber },
        ),
      ).toBe(false);
    },
  );

  test("three dockets can share a year", () => {
    expect(
      keepsRulingIdentity(
        ruling("CZE", "25 Co 498, 499, 500/97"),
        ruling("CZE", "25 Co 498/97, 25 Co 499/97, 25 Co 500/97"),
      ),
    ).toBe(true);
  });

  test("the shared year belongs to the leading Czech docket", () => {
    const joined = ruling("CZE", "25 Co 498, 499/97");
    expect(
      keepsRulingIdentity(joined, ruling("CZE", "25 Co 498/97, 25 Co 499/97")),
    ).toBe(true);
    expect(keepsRulingIdentity(joined, ruling("CZE", "25 Co 499/97"))).toBe(
      false,
    );
  });

  test.each([
    ["USA", "21-123", "21-456"],
    ["CZE", "2021-12", "2021-34"],
    ["SVK", "2021-12", "2021-34"],
  ])(
    "keeps trailing digits outside a sheet grammar in %s",
    (country, one, two) => {
      expect(
        keepsRulingIdentity(ruling(country, one), ruling(country, two)),
      ).toBe(false);
    },
  );

  test("a grouping comma is not a list of dockets", () => {
    const stored = {
      country: "USA",
      court: "Supreme Court of the United States",
      caseNumber: "No. 12,345; No. 21-111",
      decisionDate: null,
    };
    const next = { ...stored, courtId: "scotus", caseNumber: "No. 12" };
    expect(keepsRulingIdentity(stored, next)).toBe(false);
    // The first court id of a row stored by name is not another court.
    expect(
      keepsRulingIdentity(stored, { ...next, caseNumber: stored.caseNumber }),
    ).toBe(true);
  });

  let ordinal = 6000;
  const corrections = ["alone", "supplement"];
  const compatible = [
    "same-part",
    "unknown-part",
    "same",
    "sheet",
    "year",
    "empty",
  ];
  const conflicts = [
    "ecli",
    "court",
    "date",
    "century",
    "alias",
    "attached",
    "rekey",
    "other-part",
    "printed-part",
    "identifier-ecli",
  ];
  test.each([...corrections, ...compatible, ...conflicts])(
    "protects only attached ruling identity (%s)",
    async (kind) => {
      const docket = `2 Cdon ${++ordinal}/1997`;
      const ecliBase = `ECLI:CZ:NS:1999:2.CDON.${ordinal}.1997`;
      const { host, collection, declaration, hostRow } = await heldSources(
        docket,
        {
          ...(kind.endsWith("-part") && { caseNumber: `${docket} - I.` }),
          ...(kind === "printed-part" && {
            metadata: { caseNumber: `${docket} - I.` },
          }),
          ...(kind === "identifier-ecli" && { ecli: `${ecliBase}.1` }),
        },
      );
      const sourceDocumentId = HOST_DOCUMENT_ID;
      const original = observation({
        sourceDocumentId,
        caseNumber: docket,
        decisionDate: HELD_DATE,
      });
      if (!corrections.includes(kind)) {
        const input = collectionEntry("9586", docket);
        await store({ sourceId: collection.id, input, order: 1, declaration });
      }
      let sourceId = host.id;
      if (kind === "alias") {
        sourceId = (await createSource("canonical")).id;
        await store({ sourceId, input: original, order: HOST_ORDER });
        await linkRepublished(hostRow.id, (await onlyRow(sourceId)).id);
      }
      if (kind === "attached") {
        sourceId = collection.id;
        const first = { ...original, sourceDocumentId: "9586" };
        const renamed = { ...original, sourceDocumentIdAliases: ["9586"] };
        await store({ sourceId, input: first, order: HOST_ORDER });
        await store({ sourceId, input: renamed, order: 6 });
      }
      if (kind === "supplement") {
        await db.insert(caseLawDecisionSupplements).values({
          sourceId: host.id,
          sourceDocumentId: "reasons",
          kind: "reasons",
          court: COURT,
          caseNumber: hostRow.caseNumber,
          language: "cs",
          judgmentDecisionTypes: ["judgment"],
          documentAst: EMPTY_AST,
          metadata: {},
          sourceHash: "reasons",
          mergedSourceHash: "reasons",
          decisionId: hostRow.id,
          observedAt: new Date("2026-11-02T09:00:00Z"),
        });
      }
      const sourceRawS3Key = "case-law/raw/held-ruling";
      const empty = { court: "", courtId: null, decisionDate: null };
      await db
        .update(caseLawDecisions)
        .set({
          sourceRawS3Key,
          ...(kind === "empty" && empty),
          ...(kind === "identifier-ecli" && { ecli: null }),
          ...((kind === "same-part" || kind === "other-part") && {
            caseNumber: `${docket} - I.`,
          }),
          ...(kind === "ecli" && { ecli: `${ecliBase}.1` }),
        })
        .where(eq(caseLawDecisions.sourceId, sourceId));
      const before = await onlyRow(sourceId);
      expect(before.sourceDocumentId).toBe(HOST_DOCUMENT_ID);
      const spellings: Record<string, string> = {
        "same-part": `${docket} - I.`,
        "other-part": `${docket} - II.`,
        "printed-part": `${docket} - II.`,
        "unknown-part": `${docket} - II.`,
        "identifier-ecli": docket,
        ecli: docket,
        same: docket,
        empty: docket,
        date: docket,
        court: docket,
        sheet: `${docket}-32`,
        year: docket.replace("/1997", "/97"),
        century: docket.replace("/1997", "/2097"),
      };
      const caseNumber = spellings[kind] ?? DOCKET;
      const rename = {
        sourceDocumentId: "new",
        sourceDocumentIdAliases: [sourceDocumentId],
      };
      const input = observation({
        sourceDocumentId,
        caseNumber,
        ...(kind === "rekey" && rename),
        ecli:
          kind === "ecli" || kind === "identifier-ecli"
            ? `${ecliBase}.2`
            : undefined,
        court: kind === "court" ? "Krajský soud v Brně" : COURT,
        decisionDate: kind === "date" ? DECISION_DATE : HELD_DATE,
        text: "Nové znění rozhodnutí.",
      });
      if (kind === "court") {
        const replay = await processStoredDecision(
          {
            sourceId,
            decisionId: before.id,
            input,
            sourceRawS3Key,
            scopedDb,
            corpus,
            observedAt: new Date("2026-11-02T11:00:00Z"),
            observationOrder: 20n,
          },
          async () => await Promise.resolve(contractFor(null)),
        );
        // The same stored input ends here every time, so a replay is done with it.
        expect(replay.unwrap()).toEqual({
          status: PROCESS_DECISION_STATUS.IDENTITY_CONFLICT,
          inserted: false,
          sourceDocumentId: HOST_DOCUMENT_ID,
          attached: true,
        });
      } else {
        await store({ sourceId, input, order: 20 });
      }
      const after = await onlyRow(sourceId);
      if (!conflicts.includes(kind)) {
        expect(after).toMatchObject({
          court: COURT,
          decisionDate: HELD_DATE,
          caseNumber: kind.endsWith("-part") ? docket : caseNumber,
          sourceObservationOrder: 20n,
        });
        return;
      }
      expect(await failureKindsOf(sourceId)).toEqual([
        INGESTION_PARK_KIND.HELD_IDENTITY_CONFLICT,
      ]);
      expect(after).toEqual(before);
      expect(await identityOwner(sourceId, "new")).toEqual([]);
      const next = observation({ sourceDocumentId: "next" });
      await store({ sourceId, input: next, order: 21 });
      expect(await rowsOf(sourceId)).toHaveLength(2);
    },
  );

  test.each([
    { sourceDocumentId: HOST_DOCUMENT_ID, erased: "before the input" },
    { sourceDocumentId: "new", erased: "before the input" },
    { sourceDocumentId: HOST_DOCUMENT_ID, erased: "after its identity" },
    { sourceDocumentId: "new", erased: "after its identity" },
  ])(
    "a ruling erased $erased keeps nothing of $sourceDocumentId",
    async ({ sourceDocumentId, erased }) => {
      const docket = `2 Cdon ${++ordinal}/1997`;
      const { host, collection, declaration, hostRow } =
        await heldSources(docket);
      await store({
        sourceId: collection.id,
        input: collectionEntry("9586", docket),
        order: 1,
        declaration,
      });
      let erasures = 0;
      const erase = async () => {
        erasures += 1;
        await db
          .update(caseLawDecisions)
          .set({
            redactedAt: new Date("2026-11-20T10:00:00.000Z"),
            fulltext: null,
            sections: null,
            documentAst: null,
            contentHash: null,
            sourceRaw: null,
          })
          .where(eq(caseLawDecisions.id, hostRow.id));
      };
      if (erased === "before the input") {
        await erase();
      }
      const outcome = await store({
        sourceId: host.id,
        // The identity's transaction is the first the attempt opens.
        db: async (callback) => {
          const answer = await scopedDb(callback);
          if (erasures === 0) {
            await erase();
          }
          return answer;
        },
        input: observation({
          sourceDocumentId,
          sourceDocumentIdAliases: [HOST_DOCUMENT_ID],
          court: "Krajský soud v Brně",
          text: "Nové znění rozhodnutí.",
        }),
        order: 20,
      });
      expect(outcome).toMatchObject({
        status: PROCESS_DECISION_STATUS.COMPLETE,
        kept: PROCESS_DECISION_KEPT.TAKEN_DOWN,
      });
      expect(erasures).toBe(1);
      expect((await onlyRow(host.id)).fulltext).toBeNull();
      expect(await failureKindsOf(host.id)).toEqual([]);
      expect(await evidenceOrdersOf(host.id)).toEqual([]);
    },
  );

  test.each([
    { taken: "is free", owner: "none" },
    { taken: "names a decision of its own", owner: "decision" },
    { taken: "is attached to another ruling", owner: "attachment" },
  ])(
    "an erasure removes what was parked for the ruling under an id that $taken",
    async ({ owner }) => {
      const docket = `2 Cdon ${++ordinal}/1997`;
      const { host, collection, declaration, hostRow } =
        await heldSources(docket);
      await store({
        sourceId: collection.id,
        input: collectionEntry("9586", docket),
        order: 1,
        declaration,
      });
      const refused = observation({
        sourceDocumentId: "new",
        caseNumber: docket,
        court: "Krajský soud v Brně",
        text: "Nové znění rozhodnutí.",
      });
      const parkEarlier = async (order: bigint) =>
        await scopedDb(
          async (tx) =>
            await parkIngestionFailureTx(tx, {
              sourceId: host.id,
              input: refused,
              observation: { order, observedAt: new Date("2026-11-02") },
              errorType: "earlier-refusal",
              errorMessage: "An earlier refusal of the same document",
            }),
        );
      expect((await parkEarlier(19n)).isOk()).toBe(true);
      await store({
        sourceId: host.id,
        input: {
          ...refused,
          sourceDocumentIdAliases: [HOST_DOCUMENT_ID],
        },
        order: 20,
      });
      const parkedFor = async () =>
        await db
          .select({
            errorType: caseLawIngestionFailureEvidence.errorType,
            recordIdentity: caseLawIngestionFailureEvidence.recordIdentity,
          })
          .from(caseLawIngestionFailureEvidence)
          .where(eq(caseLawIngestionFailureEvidence.sourceId, host.id))
          .orderBy(asc(caseLawIngestionFailureEvidence.errorType));
      const earlier = { errorType: "earlier-refusal", recordIdentity: "new" };
      expect(await parkedFor()).toEqual([
        earlier,
        {
          errorType: INGESTION_PARK_KIND.HELD_IDENTITY_CONFLICT,
          recordIdentity: parkIdentity(
            INGESTION_PARK_KIND.HELD_IDENTITY_CONFLICT,
            hostRow.id,
            "new",
          ),
        },
      ]);
      if (owner === "decision") {
        await store({
          sourceId: host.id,
          input: observation({ sourceDocumentId: "new" }),
          order: 21,
        });
      }
      if (owner === "attachment") {
        const other = await createSource("other court");
        await store({
          sourceId: other.id,
          input: observation({ sourceDocumentId: "other" }),
          order: 21,
        });
        const [attachment = panic("The collection entry is attached")] =
          await db
            .select()
            .from(caseLawHeldDecisionAttachments)
            .where(eq(caseLawHeldDecisionAttachments.sourceId, collection.id));
        await db.insert(caseLawHeldDecisionAttachments).values({
          ...attachment,
          sourceId: host.id,
          sourceDocumentId: "new",
          hostDecisionId: (await onlyRow(other.id)).id,
        });
      }
      await scopedDb(async (tx) => {
        await lockCaseLawDecisionRows({ tx, decisionIds: [hostRow.id] });
        await parkAttachmentsOfErasedDecisionTx(tx, hostRow.id);
      });
      const isFree = owner === "none";
      expect(await parkedFor()).toEqual(isFree ? [] : [earlier]);
      const denied = await db
        .select({ order: caseLawFailureEvidenceRetryRecords.observationOrder })
        .from(caseLawFailureEvidenceRetryRecords)
        .where(
          and(
            eq(caseLawFailureEvidenceRetryRecords.sourceId, host.id),
            eq(
              caseLawFailureEvidenceRetryRecords.recordKey,
              createSha256().update("new").digest("hex"),
            ),
            eq(caseLawFailureEvidenceRetryRecords.holdReason, "withdrawn"),
          ),
        );
      expect(denied).toHaveLength(isFree ? 1 : 0);
    },
  );

  test("two documents parked for one ruling are two records, and one takedown removes both", async () => {
    const docket = `2 Cdon ${++ordinal}/1997`;
    const { host, collection, declaration, hostRow } =
      await heldSources(docket);
    await store({
      sourceId: collection.id,
      input: collectionEntry("9586", docket),
      order: 1,
      declaration,
    });
    // As long as a publisher id may be: the key's own length must not follow it.
    const documents = ["first", "second".padEnd(256, "x")];
    for (const [index, sourceDocumentId] of documents.entries()) {
      await store({
        sourceId: host.id,
        input: observation({
          sourceDocumentId,
          sourceDocumentIdAliases: [HOST_DOCUMENT_ID],
          caseNumber: docket,
          court: "Krajský soud v Brně",
          text: `Jiné znění ${index}.`,
        }),
        order: 20 + index,
      });
    }
    // A park that names no document, as a record without a publisher id has.
    const bare = `${INGESTION_PARK_KIND.FOREIGN_OWNER}:${hostRow.id}`;
    const { sourceDocumentId: _named, ...unnamed } = observation({
      sourceDocumentId: "unnamed",
    });
    const keyless = await scopedDb(
      async (tx) =>
        await parkIngestionFailureTx(tx, {
          sourceId: host.id,
          input: unnamed,
          observation: { order: 22n, observedAt: new Date("2026-11-02") },
          errorType: INGESTION_PARK_KIND.FOREIGN_OWNER,
          errorMessage: "A record without a publisher id",
          recordIdentity: bare,
        }),
    );
    expect(keyless.isOk()).toBe(true);

    expect(await failureKindsOf(host.id)).toHaveLength(3);
    const parked = await db
      .select({
        document: caseLawIngestionFailureEvidence.sourceDocumentId,
        identity: caseLawIngestionFailureEvidence.recordIdentity,
        payloadHash: caseLawIngestionFailureEvidence.payloadHash,
      })
      .from(caseLawIngestionFailureEvidence)
      .where(eq(caseLawIngestionFailureEvidence.sourceId, host.id));
    expect(new Set(parked.map(({ document }) => document))).toEqual(
      new Set([...documents, null]),
    );
    const records = async () =>
      await db
        .select({
          recordKey: caseLawFailureEvidenceRetryRecords.recordKey,
          payloadHash: caseLawFailureEvidenceRetryRecords.payloadHash,
          holdReason: caseLawFailureEvidenceRetryRecords.holdReason,
        })
        .from(caseLawFailureEvidenceRetryRecords)
        .where(eq(caseLawFailureEvidenceRetryRecords.sourceId, host.id));
    // Each input is the current one of its own record.
    expect(new Set((await records()).map((row) => row.payloadHash))).toEqual(
      new Set(parked.map(({ payloadHash }) => payloadHash)),
    );

    await scopedDb(async (tx) => {
      await lockCaseLawDecisionRows({ tx, decisionIds: [hostRow.id] });
      await parkAttachmentsOfErasedDecisionTx(tx, hostRow.id);
    });
    expect(await evidenceOrdersOf(host.id)).toEqual([]);
    const after = new Map(
      (await records()).map((row) => [row.recordKey, row] as const),
    );
    for (const { identity } of parked) {
      expect(
        after.get(createSha256().update(identity).digest("hex")),
      ).toMatchObject({ payloadHash: null, holdReason: "withdrawn" });
    }
  });

  test.each([
    { withdrawn: "before the replay" },
    { withdrawn: "after its identity" },
  ])(
    "an attached ruling withdrawn $withdrawn stands without a conflict",
    async ({ withdrawn }) => {
      const docket = `2 Cdon ${++ordinal}/1997`;
      const { host, collection, declaration, hostRow } =
        await heldSources(docket);
      await store({
        sourceId: collection.id,
        input: collectionEntry("9586", docket),
        order: 1,
        declaration,
      });
      const sourceRawS3Key = "case-law/raw/withdrawn-attached";
      await db
        .update(caseLawDecisions)
        .set({ sourceRawS3Key })
        .where(eq(caseLawDecisions.id, hostRow.id));
      let withdrawals = 0;
      const withdraw = async () => {
        withdrawals += 1;
        await db
          .update(caseLawDecisions)
          .set({ textWithdrawnAt: new Date("2026-11-20T10:00:00.000Z") })
          .where(eq(caseLawDecisions.id, hostRow.id));
      };
      if (withdrawn === "before the replay") {
        await withdraw();
      }
      const replayed = await processStoredDecision(
        {
          sourceId: host.id,
          decisionId: hostRow.id,
          input: observation({
            sourceDocumentId: HOST_DOCUMENT_ID,
            caseNumber: docket,
            decisionDate: HELD_DATE,
            court: "Krajský soud v Brně",
            text: "Nové znění rozhodnutí.",
          }),
          sourceRawS3Key,
          scopedDb: async (callback) => {
            const answer = await scopedDb(callback);
            if (withdrawals === 0) {
              await withdraw();
            }
            return answer;
          },
          corpus,
          observedAt: new Date("2026-11-02T11:00:00Z"),
          observationOrder: 20n,
        },
        async () => await Promise.resolve(contractFor(null)),
      );
      expect(replayed.unwrap()).toMatchObject({
        status: PROCESS_DECISION_STATUS.COMPLETE,
        inserted: false,
        kept: PROCESS_DECISION_KEPT.NOTHING,
      });
      expect(withdrawals).toBe(1);
      expect((await onlyRow(host.id)).fulltext).toBe(hostRow.fulltext);
      expect(await failureKindsOf(host.id)).toEqual([]);
      expect(await evidenceOrdersOf(host.id)).toEqual([]);
    },
  );

  test("still attaches to the decision it names without writing that row", async () => {
    const { host, collection, declaration, hostRow } =
      await heldSources(HELD_DOCKET);
    const outcome = await store({
      sourceId: collection.id,
      input: collectionEntry("9586", HELD_DOCKET),
      order: 1,
      declaration,
    });
    expect(outcome.status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
    expect(await rowsOf(collection.id)).toEqual([]);
    const attachments = await db
      .select({ hostDecisionId: caseLawHeldDecisionAttachments.hostDecisionId })
      .from(caseLawHeldDecisionAttachments)
      .where(eq(caseLawHeldDecisionAttachments.sourceId, collection.id));
    expect(attachments).toEqual([{ hostDecisionId: hostRow.id }]);
    expect(await onlyRow(host.id)).toEqual(hostRow);
  });

  test("still parks an aliased record its host no longer matches", async () => {
    const { host, collection, declaration, hostRow } =
      await heldSources("3 Cdon 201/98");
    await store({
      sourceId: collection.id,
      input: collectionEntry("9587", "3 Cdon 200/98"),
      order: 1,
      declaration,
    });
    await linkRepublished((await onlyRow(collection.id)).id, hostRow.id);
    const ownRow = await onlyRow(collection.id);
    expect(ownRow.retiredAt).not.toBeNull();

    const outcome = await store({
      sourceId: collection.id,
      input: {
        ...collectionEntry("9587", "3 Cdon 200/98"),
        // A date the decision the link chose does not carry.
        decisionDate: "2004-10-01",
        fulltext: "Sbírkový text, který úřední rozsudek nesmí přepsat.",
        rawHash: "changed-collection-entry",
      },
      order: 2,
      declaration,
    });
    expect(outcome.status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
    expect(await onlyRow(host.id)).toEqual(hostRow);
    expect(await onlyRow(collection.id)).toEqual(ownRow);
    expect(await failureKindsOf(collection.id)).toEqual([
      INGESTION_PARK_KIND.HELD_IDENTITY_CONFLICT,
    ]);
  });
});

describe("source-declared date observations", () => {
  test("the no-policy watermark compiles to the unchanged baseline SQL and bind order", async () => {
    const source = await createSource("date-watermark-sql");
    const input = observation({ sourceDocumentId: `watermark-${source.id}` });
    await store({ sourceId: source.id, input, order: HOST_ORDER });
    const resolution = await resolutionOf(source.id, input);
    if (
      resolution.type !== DECISION_IDENTITY_OUTCOME.RESOLVED ||
      !resolution.existing
    ) {
      panic("The stored observation must resolve");
    }
    const existing = resolution.existing;
    const result = observeDecision({ input, sourceId: source.id }).unwrap()
      .observed;
    const observedAt = new Date("2026-11-02T10:00:00Z");
    const observationOrder = 20n;
    // Frozen no-read-outcome statement from 6e253b98, before the optional
    // date fence, returning whether the write changed the metadata, plus the
    // withdrawal as read (none here). Compare the real owner's compiled
    // UPDATE, including every parameter and its order, rather than only
    // testing a predicate helper.
    const write = replayWrite(caseLawDecisions, {
      sourceObservedAt: observedAt,
      sourceObservationOrder: observationOrder,
      sourceObservationHash: result.rawHash,
      sourceHash: result.rawHash,
      sourceHashVersion: existing.sourceHashVersion,
      metadata: undefined,
      updatedAt: sql`${caseLawDecisions.updatedAt}`,
    });
    const baseline = db
      .update(caseLawDecisions)
      .set(write.set)
      .where(
        and(
          write.setWhere,
          eq(caseLawDecisions.id, existing.id),
          eq(caseLawDecisions.sourceId, source.id),
          storedObservationPrecedes({ order: observationOrder }),
          isNull(caseLawDecisions.redactedAt),
          isNull(caseLawDecisions.textWithdrawnAt),
          sql`${caseLawDecisions.sourceHash} IS NOT DISTINCT FROM ${existing.sourceHash}`,
          eq(caseLawDecisions.sourceHashVersion, existing.sourceHashVersion),
          eq(caseLawDecisions.caseNumber, existing.caseNumber),
          eq(caseLawDecisions.caseNumberType, existing.caseNumberType),
          sql`${caseLawDecisions.metadata} IS NOT DISTINCT FROM ${JSON.stringify(existing.metadata)}::text::jsonb`,
        ),
      )
      .returning({
        id: caseLawDecisions.id,
        metadataChanged: sql<boolean>`old."metadata" IS DISTINCT FROM new."metadata"`,
        citationExtractionVersion: caseLawDecisions.citationExtractionVersion,
        reviewExtractionVersion: caseLawDecisions.reviewExtractionVersion,
      })
      .toSQL();
    const evidenceQueries: string[] = [];
    const updates: { sql: string; params: unknown[] }[] = [];
    const recorded = drizzle({
      client,
      relations: { ...relations, ...authRelationsPart },
      logger: {
        logQuery(query, params) {
          if (
            query.includes("case_law_ingestion_failure_evidence") ||
            query.includes("pg_advisory_xact_lock")
          ) {
            evidenceQueries.push(query);
          }
          if (query.startsWith("update ")) {
            updates.push({ sql: query, params });
          }
        },
      },
    });
    const recordingDb: ScopedDb = async (work) =>
      await recorded.transaction(async (tx) => await work(testTransaction(tx)));
    const outcome = await resolveExistingDecisionPolicy({
      scopedDb: recordingDb,
      sourceId: source.id,
      existing,
      result,
      shape: classifyObservation({ result, existing }),
      observedAt,
      observationOrder,
      refresh: DECISION_REFRESH.WHEN_SOURCE_CHANGED,
      sourceFingerprintVersion: existing.sourceHashVersion,
      sourceFingerprintFromStoredRaw: async () => Result.ok(result.rawHash),
    });
    expect(outcome).toEqual({
      status: PROCESS_DECISION_STATUS.COMPLETE,
      inserted: false,
      kept: PROCESS_DECISION_KEPT.OBSERVATION,
      changed: false,
      // The watermark leaves the row's derivations as stored.
      derived: {
        citationExtractionVersion: existing.citationExtractionVersion,
        reviewExtractionVersion: existing.reviewExtractionVersion,
      },
      rederived: false,
      searchVectorFailed: false,
    });
    expect(updates).toEqual([{ sql: baseline.sql, params: baseline.params }]);
    expect(evidenceQueries).toEqual([
      expect.stringMatching(/^select .*case_law_ingestion_failure_evidence/iu),
    ]);
  });

  const dateContract = async () => sourceContractForAdapter("hu-bhgy");
  const candidateDate = "2025-09-18";
  const concurrentDate = "2025-09-19";

  test.each([
    { kind: "valid", date: candidateDate, expected: candidateDate },
    { kind: "absent", date: undefined, expected: DECISION_DATE },
    { kind: "unusable", date: "not-a-date", expected: null },
  ])(
    "an undeclared source retains the existing $kind date outcome",
    async ({ kind, date, expected }) => {
      const source = await createSource("date-default");
      const sourceDocumentId = `date-${kind}-${source.id}`;
      await store({
        sourceId: source.id,
        input: observation({ sourceDocumentId }),
        order: HOST_ORDER,
      });
      const input = {
        ...observation({
          sourceDocumentId,
          text: "A fresh complete source observation.",
        }),
        decisionDate: date,
      };
      expect(
        (await store({ sourceId: source.id, input, order: 20 })).status,
      ).toBe(PROCESS_DECISION_STATUS.COMPLETE);
      expect((await onlyRow(source.id)).decisionDate).toBe(expected);
    },
  );

  test.each(["fresh-fetch", "stored-raw-reparse"] as const)(
    "%s retains a stored date and records the source's candidate",
    async (kind) => {
      const source = await createSource(
        kind === "fresh-fetch" ? "date-new" : "date-raw",
      );
      const sourceDocumentId = `date-${kind}`;
      await store({
        sourceId: source.id,
        input: observation({ sourceDocumentId }),
        order: HOST_ORDER,
      });
      const before = await onlyRow(source.id);
      const sourceRawS3Key = "case-law/raw/date-policy/example";
      await db
        .update(caseLawDecisions)
        .set({ sourceRawS3Key })
        .where(eq(caseLawDecisions.id, before.id));
      const options = {
        sourceId: source.id,
        input: observation({ sourceDocumentId, decisionDate: candidateDate }),
        scopedDb,
        corpus,
        observedAt: new Date("2026-11-02T10:00:00Z"),
        observationOrder: 20n,
      };
      const outcome =
        kind === "fresh-fetch"
          ? await processDecision(options, dateContract)
          : await processStoredDecision(
              { ...options, sourceRawS3Key, decisionId: before.id },
              dateContract,
            );
      expect(outcome.unwrap().status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
      const after = await onlyRow(source.id);
      expect(after.decisionDate).toBe(DECISION_DATE);
      expect(
        after.metadata?.[DECISION_DATE_OBSERVATION_METADATA_KEY],
      ).toMatchObject({
        type: "stored-date-disagrees",
        candidateDate,
        closingClass: "not-projected",
        boundDocket: null,
      });
    },
  );

  test("a new signal survives an unchanged raw fingerprint and a repeat stays unchanged", async () => {
    const source = await createSource("date-signal");
    const sourceDocumentId = `date-signal-${source.id}`;
    const initial = observation({ sourceDocumentId });
    expect(
      (
        await processDecision(
          {
            sourceId: source.id,
            input: initial,
            scopedDb,
            corpus,
            observedAt: new Date("2026-11-02T09:00:00Z"),
            observationOrder: BigInt(HOST_ORDER),
          },
          dateContract,
        )
      ).unwrap().status,
    ).toBe(PROCESS_DECISION_STATUS.COMPLETE);
    // The retained publisher bytes stay identical while the parser observes
    // a different date. Seed through the owner, not a fingerprint mutation.
    const input = {
      ...observation({ sourceDocumentId, decisionDate: candidateDate }),
      rawHash: initial.rawHash,
    };
    const before = await onlyRow(source.id);
    expect(before.sourceHash).toBe(input.rawHash);
    expect(before.sourceHashVersion).toBe(
      sourceContractForAdapter("hu-bhgy").sourceFingerprintVersion,
    );
    const options = {
      sourceId: source.id,
      input,
      scopedDb,
      corpus,
      observedAt: new Date("2026-11-02T10:00:00Z"),
      observationOrder: 20n,
    };
    await db
      .update(caseLawDecisions)
      .set({ sharedTextRuleEpoch: SHARED_TEXT_RULE_CURRENT_EPOCH + 1 })
      .where(eq(caseLawDecisions.id, before.id));
    expect(
      (await processDecision(options, dateContract)).unwrap(),
    ).toMatchObject({
      status: PROCESS_DECISION_STATUS.RETRYABLE,
      reason: PROCESS_DECISION_RETRY_REASON.NEWER_RULE_EPOCH,
    });
    expect(await onlyRow(source.id)).toMatchObject({
      metadata: before.metadata,
      sourceObservationOrder: before.sourceObservationOrder,
    });
    // Restore the fixture to the running worker's epoch for the normal write.
    await db
      .update(caseLawDecisions)
      .set({ sharedTextRuleEpoch: before.sharedTextRuleEpoch })
      .where(eq(caseLawDecisions.id, before.id));
    expect((await processDecision(options, dateContract)).unwrap().status).toBe(
      PROCESS_DECISION_STATUS.COMPLETE,
    );
    const signalled = await onlyRow(source.id);
    expect(signalled.decisionDate).toBe(DECISION_DATE);
    expect(
      signalled.metadata?.[DECISION_DATE_OBSERVATION_METADATA_KEY],
    ).toMatchObject({
      type: "stored-date-disagrees",
      candidateDate,
    });
    expect(
      (
        await processDecision(
          { ...options, observationOrder: 21n },
          dateContract,
        )
      ).unwrap().status,
    ).toBe(PROCESS_DECISION_STATUS.COMPLETE);
    const repeated = await onlyRow(source.id);
    expect(repeated.metadata).toEqual(signalled.metadata);
    expect(repeated.updatedAt).toEqual(signalled.updatedAt);
    expect(repeated.sourceObservationOrder).toBe(21n);
    // A settled no-policy observation supplies the baseline for the same
    // stored-replay -> fresh-crawl sequence. Do not prescribe replay's
    // timestamp semantics: the stored-input entry deliberately refreshes.
    const control = await createSource("date-control");
    const controlInput = observation({
      sourceDocumentId: `date-control-${control.id}`,
      decisionDate: candidateDate,
    });
    expect(
      (
        await store({
          sourceId: control.id,
          input: controlInput,
          order: HOST_ORDER,
        })
      ).status,
    ).toBe(PROCESS_DECISION_STATUS.COMPLETE);
    const controlBefore = await onlyRow(control.id);
    const controlRawKey = "case-law/raw/date-policy/control";
    // Give both routes the same prior content timestamp so timer precision
    // cannot make a deliberate refresh look unchanged on one route only.
    const timestampBasis = new Date("2026-11-02T09:00:00Z");
    await db
      .update(caseLawDecisions)
      .set({
        sourceRawS3Key: controlRawKey,
        updatedAt: timestampBasis,
      })
      .where(eq(caseLawDecisions.id, controlBefore.id));
    const controlOptions = {
      sourceId: control.id,
      input: controlInput,
      scopedDb,
      corpus,
      observedAt: new Date("2026-11-02T11:00:00Z"),
      observationOrder: 22n,
    };
    expect(
      (
        await processStoredDecision(
          {
            ...controlOptions,
            sourceRawS3Key: controlRawKey,
            decisionId: controlBefore.id,
          },
          async () => sourceContractForAdapter("cz-ns"),
        )
      ).unwrap().status,
    ).toBe(PROCESS_DECISION_STATUS.COMPLETE);
    const controlReplayed = await onlyRow(control.id);
    expect(
      (
        await processDecision(
          {
            ...controlOptions,
            observationOrder: 23n,
            observedAt: new Date("2026-11-02T12:00:00Z"),
          },
          async () => sourceContractForAdapter("cz-ns"),
        )
      ).unwrap().status,
    ).toBe(PROCESS_DECISION_STATUS.COMPLETE);
    const controlCrawled = await onlyRow(control.id);
    expect(JSON.stringify(controlReplayed.metadata)).toBe(
      JSON.stringify(controlBefore.metadata),
    );
    expect(JSON.stringify(controlCrawled.metadata)).toBe(
      JSON.stringify(controlBefore.metadata),
    );

    const sourceRawS3Key = "case-law/raw/date-policy/repeat";
    await db
      .update(caseLawDecisions)
      .set({ sourceRawS3Key, updatedAt: timestampBasis })
      .where(eq(caseLawDecisions.id, repeated.id));
    expect(
      (
        await processStoredDecision(
          {
            ...options,
            sourceRawS3Key,
            decisionId: repeated.id,
            observationOrder: 22n,
            observedAt: new Date("2026-11-02T11:00:00Z"),
          },
          dateContract,
        )
      ).unwrap().status,
    ).toBe(PROCESS_DECISION_STATUS.COMPLETE);
    const replayed = await onlyRow(source.id);
    expect(JSON.stringify(replayed.metadata)).toBe(
      JSON.stringify(signalled.metadata),
    );
    expect(replayed.updatedAt.getTime() !== timestampBasis.getTime()).toBe(
      controlReplayed.updatedAt.getTime() !== timestampBasis.getTime(),
    );
    expect(replayed.sourceObservationOrder).toBe(22n);
    expect(replayed.sourceObservedAt).toEqual(new Date("2026-11-02T11:00:00Z"));
    expect(
      (
        await processDecision(
          {
            ...options,
            observationOrder: 23n,
            observedAt: new Date("2026-11-02T12:00:00Z"),
          },
          dateContract,
        )
      ).unwrap().status,
    ).toBe(PROCESS_DECISION_STATUS.COMPLETE);
    const crawled = await onlyRow(source.id);
    expect(JSON.stringify(crawled.metadata)).toBe(
      JSON.stringify(signalled.metadata),
    );
    for (const row of [replayed, crawled]) {
      expect(
        JSON.stringify(row.metadata?.[DECISION_DATE_OBSERVATION_METADATA_KEY]),
      ).toBe(
        JSON.stringify(
          signalled.metadata?.[DECISION_DATE_OBSERVATION_METADATA_KEY],
        ),
      );
    }
    expect(crawled.updatedAt.getTime() !== replayed.updatedAt.getTime()).toBe(
      controlCrawled.updatedAt.getTime() !==
        controlReplayed.updatedAt.getTime(),
    );
    expect(crawled.sourceObservationOrder).toBe(23n);
    expect(crawled.sourceObservedAt).toEqual(new Date("2026-11-02T12:00:00Z"));
    // The same bytes now yield the stored date: retire the prior candidate
    // projection instead of leaving a stale disagreement behind a raw skip.
    expect(
      (
        await processDecision(
          {
            ...options,
            input: initial,
            observationOrder: 24n,
          },
          dateContract,
        )
      ).unwrap().status,
    ).toBe(PROCESS_DECISION_STATUS.COMPLETE);
    const matching = await onlyRow(source.id);
    expect(matching.decisionDate).toBe(DECISION_DATE);
    expect(
      matching.metadata?.[DECISION_DATE_OBSERVATION_METADATA_KEY],
    ).toBeUndefined();
  });

  test("a recovered observation uses the same source policy after its fence", async () => {
    const source = await createSource("date-recover");
    const sourceDocumentId = `date-recover-${source.id}`;
    await store({
      sourceId: source.id,
      input: observation({ sourceDocumentId }),
      order: HOST_ORDER,
    });
    const before = await onlyRow(source.id);
    const fingerprint =
      (
        await db
          .select({ value: decisionRecoveryRowFingerprint() })
          .from(caseLawDecisions)
          .where(eq(caseLawDecisions.id, before.id))
      ).at(0)?.value ?? panic("The recovery fixture must exist");
    const outcome = await processRecoveredDecision(
      {
        sourceId: source.id,
        input: observation({ sourceDocumentId, decisionDate: candidateDate }),
        scopedDb,
        corpus,
        observedAt: new Date("2026-11-02T10:00:00Z"),
        observationOrder: 20n,
        fence: {
          decisionId: before.id,
          sourceDocumentId,
          sourceHash: before.sourceHash,
          sourceHashVersion: before.sourceHashVersion,
          sourceRawS3Key: before.sourceRawS3Key,
          sourceObservationOrder: before.sourceObservationOrder,
          rowFingerprint: fingerprint,
        },
      },
      dateContract,
    );
    expect(outcome.unwrap().status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
    const after = await onlyRow(source.id);
    expect(after.decisionDate).toBe(DECISION_DATE);
    expect(
      after.metadata?.[DECISION_DATE_OBSERVATION_METADATA_KEY],
    ).toMatchObject({
      type: "stored-date-disagrees",
      candidateDate,
    });
  });

  test("an insert losing canonical identity replans against the dated winner", async () => {
    const source = await createSource("date-insert");
    const sourceDocumentId = `date-insert-${source.id}`;
    let turns = 0;
    const outcome = await processDecision(
      {
        sourceId: source.id,
        input: observation({ sourceDocumentId, decisionDate: candidateDate }),
        scopedDb,
        corpus,
        observedAt: new Date("2026-11-02T10:00:00Z"),
        observationOrder: 20n,
        graphTurn: async (write) => {
          turns += 1;
          if (turns === 1) {
            await store({
              sourceId: source.id,
              input: observation({
                sourceDocumentId,
                decisionDate: concurrentDate,
              }),
              order: HOST_ORDER,
            });
          }
          return await write();
        },
      },
      dateContract,
    );
    expect(outcome.unwrap().status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
    expect(turns).toBe(2);
    const after = await onlyRow(source.id);
    expect(after.decisionDate).toBe(concurrentDate);
    expect(
      after.metadata?.[DECISION_DATE_OBSERVATION_METADATA_KEY],
    ).toMatchObject({
      type: "stored-date-disagrees",
      candidateDate,
    });
  });

  test.each([null, candidateDate])(
    "an unchanged observation replans after canonical date %s changes",
    async (plannedDate) => {
      const source = await createSource("date-watermark-race");
      const sourceDocumentId = `date-watermark-${source.id}`;
      const input = observation({
        sourceDocumentId,
        decisionDate: candidateDate,
      });
      const seeded = await processDecision(
        {
          sourceId: source.id,
          input,
          scopedDb,
          corpus,
          observedAt: new Date("2026-11-02T09:00:00Z"),
          observationOrder: BigInt(HOST_ORDER),
        },
        dateContract,
      );
      expect(seeded.unwrap().status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
      const before = await onlyRow(source.id);
      await db
        .update(caseLawDecisions)
        .set({
          decisionDate: plannedDate,
          sourceRawS3Key: "case-law/raw/date-watermark/race",
        })
        .where(eq(caseLawDecisions.id, before.id));
      let comparisons = 0;
      const outcome = await processDecision(
        {
          sourceId: source.id,
          input,
          scopedDb,
          corpus,
          observedAt: new Date("2026-11-02T10:00:00Z"),
          observationOrder: 20n,
          sourceFingerprintFromStoredRaw: async () => {
            // This read is after identity and before the unchanged watermark
            // UPDATE. Commit only a date correction: every old skip fence
            // (hash, reference and metadata) still matches.
            comparisons += 1;
            if (comparisons === 1) {
              await db
                .update(caseLawDecisions)
                .set({ decisionDate: concurrentDate })
                .where(eq(caseLawDecisions.id, before.id));
            }
            return input.rawHash;
          },
        },
        async () => ({
          ...(await dateContract()),
          sourceFingerprintVersion: before.sourceHashVersion + 1,
        }),
      );
      expect(outcome.unwrap().status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
      expect(comparisons).toBe(1);
      const after = await onlyRow(source.id);
      expect(after.decisionDate).toBe(concurrentDate);
      expect(after.sourceObservationOrder).toBe(20n);
      expect(
        after.metadata?.[DECISION_DATE_OBSERVATION_METADATA_KEY],
      ).toMatchObject({ type: "stored-date-disagrees", candidateDate });
    },
  );

  test.each([
    {
      plannedDate: null,
      changedDate: concurrentDate,
      expectedDate: concurrentDate,
    },
    {
      plannedDate: DECISION_DATE,
      changedDate: null,
      expectedDate: candidateDate,
    },
    {
      plannedDate: DECISION_DATE,
      changedDate: concurrentDate,
      expectedDate: concurrentDate,
    },
  ])(
    "replans when a locked date differs from the planning basis: %j",
    async ({ plannedDate, changedDate, expectedDate }) => {
      const source = await createSource("date-race");
      const sourceDocumentId = `date-race-${source.id}`;
      await store({
        sourceId: source.id,
        input: observation({ sourceDocumentId }),
        order: HOST_ORDER,
      });
      const before = await onlyRow(source.id);
      await db
        .update(caseLawDecisions)
        .set({ decisionDate: plannedDate })
        .where(eq(caseLawDecisions.id, before.id));
      let turns = 0;
      const outcome = await processDecision(
        {
          sourceId: source.id,
          input: observation({ sourceDocumentId, decisionDate: candidateDate }),
          scopedDb,
          corpus,
          observedAt: new Date("2026-11-02T10:00:00Z"),
          observationOrder: 20n,
          graphTurn: async (write) => {
            turns += 1;
            if (turns === 1) {
              // A separate committed write after planning, before the final
              // transaction takes the row lock. Neither date nor source input
              // fingerprint was part of the old planning fence.
              await db
                .update(caseLawDecisions)
                .set({ decisionDate: changedDate })
                .where(eq(caseLawDecisions.id, before.id));
            }
            return await write();
          },
        },
        dateContract,
      );
      expect(outcome.unwrap().status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
      expect(turns).toBe(2);
      const after = await onlyRow(source.id);
      expect(after.decisionDate).toBe(expectedDate);
      if (changedDate === null) {
        expect(
          after.metadata?.[DECISION_DATE_OBSERVATION_METADATA_KEY],
        ).toBeUndefined();
      } else {
        expect(
          after.metadata?.[DECISION_DATE_OBSERVATION_METADATA_KEY],
        ).toMatchObject({
          type: "stored-date-disagrees",
          candidateDate,
        });
      }
    },
  );
});

/** The ids of the rows a relational read returned. */
const rowIdsOf = (rows: unknown): unknown[] =>
  (Array.isArray(rows) ? rows : [rows]).flatMap((row: unknown) =>
    typeof row === "object" && row !== null && "id" in row ? [row.id] : [],
  );

/**
 * A row stored before publisher ids: none on the row, none reserved. A writer
 * of it locks no identity an observation holds, so only the row lock orders
 * the two.
 */
const storeLegacyRow = async (label: string) => {
  const { id: sourceId } = await createSource(label);
  const sourceDocumentId = `${label}-${sourceId}`;
  const input = observation({
    sourceDocumentId,
    ecli: "ECLI:CZ:NS:2025:30.CDO.2417.2025.1",
  });
  expect((await store({ sourceId, input, order: HOST_ORDER })).status).toBe(
    PROCESS_DECISION_STATUS.COMPLETE,
  );
  const legacy = await onlyRow(sourceId);
  await db
    .update(caseLawDecisions)
    .set({ sourceDocumentId: null })
    .where(eq(caseLawDecisions.id, legacy.id));
  await db
    .delete(caseLawDecisionSourceIdentities)
    .where(eq(caseLawDecisionSourceIdentities.sourceId, sourceId));
  return { sourceId, sourceDocumentId, input, legacy };
};

/**
 * Resolve an observation while another writer's `write` commits right after
 * resolution first read `rowId` without a lock.
 */
const resolveWithWriteAfterRead = async ({
  sourceId,
  input,
  rowId,
  write,
  storedDecisionId,
}: {
  sourceId: SafeId<"caseLawSource">;
  input: IngestionResult;
  rowId: SafeId<"caseLawDecision">;
  write: (tx: Transaction) => Promise<void>;
  storedDecisionId?: SafeId<"caseLawDecision">;
}) => {
  const observed = observeDecision({ input, sourceId }).unwrap();
  const proposedDecisionId = createSafeId<"caseLawDecision">();
  let writes = 0;

  const resolution = await scopedDb(async (tx) => {
    const removeAfterRead = async (rows: unknown): Promise<unknown> => {
      if (writes === 0 && rowIdsOf(rows).includes(rowId)) {
        writes += 1;
        await write(tx);
      }
      return rows;
    };
    const decisions = new Proxy(tx.query.caseLawDecisions, {
      get(target, property) {
        const value: unknown = Reflect.get(target, property);
        if (typeof value !== "function") {
          return value;
        }
        const bound: unknown = value.bind(target);
        return property === "findFirst" || property === "findMany"
          ? async (...args: unknown[]): Promise<unknown> => {
              const rows: unknown = await Reflect.apply(value, target, args);
              return await removeAfterRead(rows);
            }
          : bound;
      },
    });
    const query = new Proxy(tx.query, {
      get: (target, property): unknown =>
        property === "caseLawDecisions"
          ? decisions
          : Reflect.get(target, property),
    });
    const racing = new Proxy(tx, {
      get(target, property) {
        if (property === "query") {
          return query;
        }
        const value: unknown = Reflect.get(target, property);
        if (typeof value !== "function") {
          return value;
        }
        const bound: unknown = value.bind(target);
        return bound;
      },
    });
    return await resolveDecisionIdentityTx(racing, {
      ...observed,
      sourceId,
      statedEcliIdentity: contractFor(null).statedEcliIdentity,
      proposedDecisionId,
      storedDecisionId,
    });
  });
  return { resolution, proposedDecisionId, writes };
};

test("a row removed after identity resolution read it is resolved again", async () => {
  const { sourceId, sourceDocumentId, input, legacy } =
    await storeLegacyRow("removed-after-read");
  const { resolution, proposedDecisionId, writes } =
    await resolveWithWriteAfterRead({
      sourceId,
      input,
      rowId: legacy.id,
      write: async (tx) => {
        await tx
          .delete(caseLawDecisions)
          .where(eq(caseLawDecisions.id, legacy.id));
      },
    });

  expect(writes).toBe(1);
  expect(resolution).toMatchObject({
    type: DECISION_IDENTITY_OUTCOME.RESOLVED,
    decisionId: proposedDecisionId,
    existing: undefined,
  });
  expect(await identityOwner(sourceId, sourceDocumentId)).toEqual([
    proposedDecisionId,
  ]);
});

test("a row bound by another writer after resolution read it is never bound from the stale read", async () => {
  const { sourceId, input, legacy } = await storeLegacyRow("bound-after-read");
  const boundElsewhere = `bound-elsewhere-${sourceId}`;
  const { resolution, writes } = await resolveWithWriteAfterRead({
    sourceId,
    input,
    rowId: legacy.id,
    write: async (tx) => {
      await tx
        .update(caseLawDecisions)
        .set({ sourceDocumentId: boundElsewhere })
        .where(eq(caseLawDecisions.id, legacy.id));
    },
  });

  expect(writes).toBe(1);
  if (resolution.type !== DECISION_IDENTITY_OUTCOME.RESOLVED) {
    throw new TypeError("the observation names its own source's decision");
  }
  // The read that found the row saw no publisher id; whatever resolution
  // decided, it decided from the row as the other writer left it.
  expect(resolution.existing?.sourceDocumentId).not.toBeNull();
});

test("a stored input whose row is gone reserves no identity for it", async () => {
  const { id: sourceId } = await createSource("stored-row-gone");
  const sourceDocumentId = `stored-row-gone-${sourceId}`;
  const input = observation({ sourceDocumentId });
  expect((await store({ sourceId, input, order: HOST_ORDER })).status).toBe(
    PROCESS_DECISION_STATUS.COMPLETE,
  );
  const removed = await onlyRow(sourceId);
  await db
    .delete(caseLawDecisionSourceIdentities)
    .where(eq(caseLawDecisionSourceIdentities.sourceId, sourceId));
  await db.delete(caseLawDecisions).where(eq(caseLawDecisions.id, removed.id));

  const { resolution } = await resolveWithWriteAfterRead({
    sourceId,
    input,
    rowId: removed.id,
    write: async () => {
      await Promise.resolve();
    },
    storedDecisionId: removed.id,
  });

  expect(resolution).toMatchObject({
    type: DECISION_IDENTITY_OUTCOME.RESOLVED,
    decisionId: removed.id,
    existing: undefined,
  });
  expect(await identityOwner(sourceId, sourceDocumentId)).toEqual([]);
});

test.each(["old first", "new first"])(
  "Italian archive delivery order protects the later text and withdrawal (%s)",
  async (order) => {
    const ingestionDb = createIngestionRoleScopedDb(db);
    const fake = startFakeS3();
    try {
      const { id: sourceId } = await createSource(
        "Italian delivery",
        sourceContractForAdapter(ADAPTER_KEYS.IT_CONSTITUTIONAL),
      );
      const fields = italianConstitutionalFixture().rawFieldValues;
      const xml = fields?.["decisionXml"];
      const massimeXml = fields?.["massimeXml"];
      if (typeof xml !== "string" || typeof massimeXml !== "string") {
        panic("Missing Italian recording");
      }
      const delivery = (pronunce: number, massime: number, visible: boolean) =>
        buildItalianDecision({
          period: "1956_1980",
          asOf: "2026-12-19",
          massimeXml,
          decisionXml: xml.replace("</dispositivo>", () =>
            visible
              ? " Nominativo visibile. Sentenza n. 2 del 1956.</dispositivo>"
              : " [omesso]</dispositivo>",
          ),
          retrieval: {
            retrievedAt: "2026-12-30T12:00:00.000Z",
            pronunceSha256: (visible ? "a" : "b").repeat(64),
            massimeSha256: "c".repeat(64),
            modifiedAt: { pronunce, massime },
          },
        }).unwrap();
      let sequence = 0;
      const read = async (input: IngestionResult) => {
        sequence++;
        (
          await processDecision({
            input,
            sourceId,
            scopedDb: ingestionDb,
            corpus,
            observedAt: new Date(Date.UTC(2026, 11, 30, 12, 0, sequence)),
            observationOrder: BigInt(sequence),
          })
        ).unwrap();
        return await onlyRow(sourceId);
      };
      const old = delivery(1, 1, true);
      const newer = delivery(2, 2, false);
      if (order === "old first") {
        expect((await read(old)).fulltext).toContain("Nominativo visibile");
      }
      const hidden = await read(newer);
      expect(hidden.fulltext).toContain("[omesso]");
      for (const candidate of [
        old,
        newer,
        delivery(2, 2, true),
        delivery(3, 1, true),
        delivery(1, 3, true),
      ]) {
        const stored = await read(candidate);
        expect(stored.fulltext).toBe(hidden.fulltext);
        expect(stored.metadata).toMatchObject({
          italianArchive: {
            source: { retrieval: { modifiedAt: { pronunce: 2, massime: 2 } } },
          },
        });
      }
      // Updating the clock must not depend on a change to this decision's XML.
      const advanced = await read(delivery(4, 4, false));
      expect(advanced.metadata).toMatchObject({
        italianArchive: {
          source: { retrieval: { modifiedAt: { pronunce: 4, massime: 4 } } },
        },
      });
      expect((await read(delivery(3, 3, true))).fulltext).toBe(hidden.fulltext);
      const originalKey =
        advanced.sourceRawS3Key ?? panic("Missing original archive object");
      const withdrawn = (
        await withdrawCaseLawDecisionDocument({
          scopedDb: ingestionDb,
          decisionId: hidden.id,
          reason: "Publication withdrawn",
          removal: DOCUMENT_REMOVAL.SUPPLEMENT_ERASED,
        })
      ).unwrap();
      expect(withdrawn.type).toBe("withdrawn");
      const empty = await onlyRow(sourceId);
      expect(empty.textWithdrawnAt).not.toBeNull();
      expect(empty.fulltext).toBeNull();
      const checkRemoved = async (stored: typeof empty) => {
        expect(stored.textWithdrawnAt).toEqual(empty.textWithdrawnAt);
        expect(stored.fulltext).toBeNull();
        expect(stored.documentAst).toEqual(empty.documentAst);
        expect(stored.sections).toEqual(empty.sections);
        expect(stored.sourceRawS3Key).toEqual(empty.sourceRawS3Key);
        expect(
          await db
            .select()
            .from(caseLawDecisionMassime)
            .where(eq(caseLawDecisionMassime.decisionId, hidden.id)),
        ).toEqual([]);
        expect(
          await db
            .select()
            .from(caseLawCitations)
            .where(eq(caseLawCitations.citingDecisionId, hidden.id)),
        ).toEqual([]);
        expect(stored.metadata?.["italianArchive"]).toEqual({
          source: {
            retrieval: {
              retrievedAt: "2026-12-30T12:00:00.000Z",
              modifiedAt: { pronunce: 4, massime: 4 },
              pronunceSha256: "b".repeat(64),
              massimeSha256: "c".repeat(64),
            },
          },
        });
      };
      for (const candidate of [
        old,
        delivery(5, 5, true),
        delivery(4, 4, false),
        delivery(4, 4, false),
      ]) {
        const stored = await read(candidate);
        await checkRemoved(stored);
      }
      const sourceLease = await acquireCaseLawSourceIngestionLease({
        scopedDb: ingestionDb,
        sourceId,
      });
      if (!sourceLease) {
        panic("Expected archive lease");
      }
      try {
        const replayed = await replayCaseLawSource({
          adapter: itConstitutionalAdapter,
          scopedDb: ingestionDb,
          sourceId,
          sourceLease,
          fieldPreview: false,
          scope: CASE_LAW_REPLAY_SCOPE.SOURCE,
          bound: { type: "all" },
          pageSize: 10,
          readStoredRaw: async (key) => {
            expect(key).toBe(originalKey);
            return await Promise.resolve(
              new TextEncoder().encode(newer.sourceRaw),
            );
          },
        });
        expect(replayed.type).toBe("ran");
        await checkRemoved(await onlyRow(sourceId));
      } finally {
        await sourceLease.release();
      }
      // A worker might already hold the original when withdrawal clears the
      // pointer. Submit that re-parsed payload as well as running the real walk.
      const reparse =
        itConstitutionalAdapter.reparseStoredRaw ?? panic("Missing replay");
      const raw = await reparse({
        raw: new TextEncoder().encode(old.sourceRaw),
        contentType: old.sourceRawContentType ?? null,
        sourceDocumentId: old.sourceDocumentId ?? null,
        caseNumber: old.caseNumber,
        language: old.language,
        court: old.court,
        ecli: old.ecli ?? null,
        decisionDate: old.decisionDate ?? null,
        decisionType: old.decisionType ?? null,
        sourceUrl: old.sourceUrl ?? null,
        documentUrl: old.documentUrl ?? null,
        metadata: old.metadata,
      });
      if (raw.type !== "parsed") {
        panic("Expected the archived Italian decision");
      }
      await checkRemoved(await read(raw.result));
    } finally {
      fake.stop();
    }
  },
);

test("the owning Italian decision replaces only its linked massime under the observation fence", async () => {
  const { id: sourceId } = await createSource(
    "Italian archive",
    sourceContractForAdapter(ADAPTER_KEYS.IT_CONSTITUTIONAL),
  );
  const fixture = italianConstitutionalFixture();
  const decisionXml = fixture.rawFieldValues?.["decisionXml"];
  if (typeof decisionXml !== "string") {
    panic("Expected the recorded decision XML");
  }
  const first = await fixture.buildDecision();
  const cleared = buildItalianDecision({
    decisionXml,
    massimeXml: "",
    period: "1956_1980",
    asOf: "2026-12-19",
  }).unwrap();
  // This suite exercises the row transaction without an object store.
  const apply = async (
    {
      sourceRaw: _raw,
      sourceRawContentType: _contentType,
      ...input
    }: IngestionResult,
    order: number,
  ) =>
    (
      await processDecision({
        input,
        sourceId,
        scopedDb,
        corpus,
        refresh: DECISION_REFRESH.ALWAYS,
        observedAt: new Date(Date.UTC(2026, 11, 19, 9, 0, order)),
        observationOrder: BigInt(order),
      })
    ).unwrap();

  await apply(first, 1);
  const host = await onlyRow(sourceId);
  const rows = async () =>
    await db
      .select()
      .from(caseLawDecisionMassime)
      .where(eq(caseLawDecisionMassime.decisionId, host.id));
  const stored = await rows();
  expect(host.metadata).not.toHaveProperty("italianArchive.massime");
  expect(stored).toMatchObject([
    {
      decisionId: host.id,
      massimaId: "1",
      payload: {
        headerIndex: 0,
        testo: { status: "present" },
      },
    },
  ]);
  expect(host.fulltext).toBe(
    (first.fulltext ?? panic("Missing recorded Italian decision text")).replace(
      /[ \t]+/gu,
      " ",
    ),
  );
  await apply(first, 2);
  expect(await rows()).toEqual(stored);
  const children = Array.from({ length: 21_847 }, (_, position) => ({
    headerIndex: 0,
    massimaId: String(position + 1),
    position,
  }));
  await scopedDb(
    async (tx) => await writeDecisionMassime(tx, children, host.id),
  );
  expect(
    await db
      .select({ total: count() })
      .from(caseLawDecisionMassime)
      .where(eq(caseLawDecisionMassime.decisionId, host.id)),
  ).toEqual([{ total: children.length }]);
  await apply(cleared, 4);
  expect(await rows()).toEqual([]);
  await apply(first, 3);
  expect(await rows()).toEqual([]);
  expect((await onlyRow(sourceId)).fulltext).toBe(host.fulltext);

  // An empty publisher headnote group stores 0 rows and accepts later headnotes on a subsequent run.
  const emptyGroupXml =
    "<corte_costituzionale_archiviomassime><pronuncia><pronuncia_testata><anno_pronuncia>1956</anno_pronuncia><numero_pronuncia>1</numero_pronuncia><tipologia_pronuncia>S</tipologia_pronuncia><data_decisione>05/06/1956</data_decisione><data_deposito>14/06/1956</data_deposito><tipologia_giudizio/></pronuncia_testata><massime/></pronuncia></corte_costituzionale_archiviomassime>";
  const pendingHeadnotes = buildItalianDecision({
    decisionXml,
    massimeXml: emptyGroupXml,
    period: "1956_1980",
    asOf: "2026-12-19",
  }).unwrap();
  await apply(pendingHeadnotes, 5);
  expect(await rows()).toEqual([]);
  expect((await onlyRow(sourceId)).metadata).toMatchObject({
    italianArchive: {
      headnotesAvailability: {
        status: "publisher-states-none",
        count: 0,
        emptyGroups: 1,
      },
    },
  });
  await apply(first, 6);
  expect(await rows()).toEqual(stored);
  expect((await onlyRow(sourceId)).metadata).toMatchObject({
    italianArchive: {
      headnotesAvailability: {
        status: "present",
        count: 1,
        emptyGroups: 0,
      },
    },
  });
});

// Frozen output of the v4 builder (parent of 48f01eaed7c1) on the enrolled
// pages, without raw bytes or runtime evidence. Rebuilding the old inputs
// with today's parser would hide a newly omitted field on both sides.
const collectionV4 = async (
  postId: (typeof CZ_NS_SBIRKA_RECORDINGS)[number],
) => {
  const bytes = await Bun.file(
    new URL("cz-ns-sbirka-v4.json.gz", import.meta.url),
  ).bytes();
  const inputs: Parameters<typeof plainTextIngestionResult>[0][] = JSON.parse(
    new TextDecoder().decode(Bun.gunzipSync(bytes)),
  );
  const prior =
    inputs.find((entry) => entry.sourceDocumentId === postId) ??
    panic("Missing previous collection output");
  return plainTextIngestionResult(prior);
};

const identifiersOf = async (id: SafeId<"caseLawDecision">) =>
  await db
    .select({
      type: caseLawDecisionIdentifiers.type,
      value: caseLawDecisionIdentifiers.value,
      normalizedValue: caseLawDecisionIdentifiers.normalizedValue,
      claims: caseLawDecisionIdentifiers.independentClaims,
    })
    .from(caseLawDecisionIdentifiers)
    .where(eq(caseLawDecisionIdentifiers.decisionId, id))
    .orderBy(
      asc(caseLawDecisionIdentifiers.type),
      asc(caseLawDecisionIdentifiers.normalizedValue),
    );

const collectionContract = async () =>
  sourceContractForAdapter(ADAPTER_KEYS.CZ_NS_SBIRKA);

const collectionWrite = (sourceId: SafeId<"caseLawSource">) => ({
  sourceId,
  scopedDb,
  corpus,
  observedAt: new Date("2026-11-02T11:00:00Z"),
  observationOrder: 1n,
  heldDecisionPayloadWriter: async () =>
    Result.ok(`case-law/collection/${sourceId}`),
});

const courtContract = async () => sourceContractForAdapter(ADAPTER_KEYS.CZ_NS);

type ReplayEntryOptions = {
  contract: () => Promise<SourceContract>;
  old: IngestionResult;
  input: IngestionResult;
  mode?: "own" | "shared" | "withdrawn";
};

const replayEntry = async ({
  contract,
  old,
  input,
  mode = "own",
}: ReplayEntryOptions) => {
  const { id: sourceId } = await createSource(
    "collection-replay",
    await contract(),
  );
  const options = collectionWrite(sourceId);
  expect(
    (await processDecision({ ...options, input: old }, contract)).unwrap()
      .inserted,
  ).toBe(true);
  const before = await onlyRow(sourceId);
  const sourceRawS3Key = `case-law/raw/collection/${before.id}`;
  await db
    .update(caseLawDecisions)
    .set({
      sourceRawS3Key,
      ...(mode === "withdrawn" ? { textWithdrawnAt: options.observedAt } : {}),
    })
    .where(eq(caseLawDecisions.id, before.id));
  if (mode === "shared") {
    const other = await createSource("other-publisher");
    const identifier =
      (await identifiersOf(before.id)).find(
        (row) => row.type === DECISION_IDENTIFIER_TYPES.ECLI,
      ) ?? panic("Expected an ECLI");
    await db.insert(caseLawHeldDecisionAttachments).values({
      sourceId: other.id,
      sourceDocumentId: "other-entry",
      hostDecisionId: before.id,
      matchBasis: "ecli",
      declaredIdentifiers: [
        {
          type: identifier.type,
          value: identifier.value,
          normalizedValue: identifier.normalizedValue,
        },
      ],
      sourceHash: old.rawHash,
      observedAt: options.observedAt,
      observationOrder: 1n,
    });
  }
  const next = { ...options, input, observationOrder: 2n };
  const outcome = await processStoredDecision(
    { ...next, decisionId: before.id, sourceRawS3Key },
    contract,
  );
  expect(outcome.unwrap().status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
  return await onlyRow(sourceId);
};

// Only the generated owner, pointers, counters and clocks differ between
// independent ingestions. Compare every other column and identifier claim.
const collectionContent = async ({
  id,
  sourceId,
  languageGroupKey,
  slug: _slug,
  createdAt: _created,
  updatedAt: _updated,
  contentChangedAt: _time,
  sourceRawS3Key: _raw,
  sourceObservationOrder: _order,
  projectionEpoch: _epoch,
  ...content
}: Awaited<ReturnType<typeof onlyRow>>) => ({
  ...content,
  languageGroupKey: languageGroupKey?.replace(sourceId, "owner"),
  identifiers: await identifiersOf(id),
});

const collectionInputs = async (
  postId: (typeof CZ_NS_SBIRKA_RECORDINGS)[number],
) => {
  const old = await collectionV4(postId);
  const {
    sourceRaw: _raw,
    sourceRawContentType: _type,
    ...input
  } = buildCzNsSbirkaDecision({
    postId,
    detailHtml: czNsSbirkaRecordedPage(postId),
  }) ?? panic("Missing collection entry");
  return { old, input };
};

test.each(CZ_NS_SBIRKA_RECORDINGS)(
  "collection %s converges from v4 to a fresh row",
  async (postId) => {
    const { old, input } = await collectionInputs(postId);
    const replayed = await replayEntry({
      contract: collectionContract,
      old,
      input,
    });
    if (postId === "14098") {
      expect(replayed.court).toBe("Vrchní soud v Praze");
      expect(replayed.ecli).toBeNull();
      const material = await scopedDb(
        async (tx) => await readCaseLawMaterialIdentifiersTx(tx, [replayed.id]),
      );
      expect(
        caseLawSearchableText({
          ...replayed,
          identifiers: material.map((row) => row.value),
          text: replayed.fulltext ?? "",
        }),
      ).not.toContain("ECLI:CZ:NS:2003:8.TO.90.1903.1");
    }
    const replayContent = await collectionContent(replayed);
    const { id: sourceId } = await createSource(
      "collection-fresh",
      await collectionContract(),
    );
    expect(
      (
        await processDecision(
          { ...collectionWrite(sourceId), input, observationOrder: 2n },
          collectionContract,
        )
      ).unwrap().inserted,
    ).toBe(true);
    const fresh = await onlyRow(sourceId);
    expect(replayContent).toEqual(await collectionContent(fresh));
  },
);

const REFRESH_ECLI = "ECLI:CZ:NS:2025:30.CDO.2417.2025.1";

test("a missing ECLI retains the primary value", async () => {
  const old = observation({ sourceDocumentId: "omitted", ecli: REFRESH_ECLI });
  const after = await replayEntry({
    contract: courtContract,
    old,
    input: { ...old, ecli: undefined },
  });
  expect(after.ecli).toBe(REFRESH_ECLI);
});

test("a refuted collection ECLI retains another publisher's claim alone", async () => {
  const { old, input } = await collectionInputs("14098");
  const after = await replayEntry({
    contract: collectionContract,
    old,
    input: { ...input, court: old.court },
    mode: "shared",
  });
  expect(after.ecli).toBeNull();
  expect(await identifiersOf(after.id)).toContainEqual(
    expect.objectContaining({ value: old.ecli, claims: [] }),
  );
});

test("a stored correction cannot rewrite a withdrawn decision", async () => {
  const { old, input } = await collectionInputs("14098");
  const after = await replayEntry({
    contract: collectionContract,
    old,
    input,
    mode: "withdrawn",
  });
  expect(after.ecli).toBe(old.ecli ?? panic("Expected prior ECLI"));
  expect(after.textWithdrawnAt).not.toBeNull();
});

const courtCorrections = ["14085", "14095", "14098", "14102"] as const;

test.each(CZ_NS_SBIRKA_RECORDINGS)(
  "fresh collection read of %s over v4",
  async (postId) => {
    const { old, input } = await collectionInputs(postId);
    const { id: sourceId } = await createSource(
      "collection-refresh",
      await collectionContract(),
    );
    const options = collectionWrite(sourceId);
    expect(
      (
        await processDecision({ ...options, input: old }, collectionContract)
      ).unwrap().inserted,
    ).toBe(true);
    const before = await onlyRow(sourceId);
    const bindings = await db
      .select({
        host: caseLawHeldDecisionAttachments.hostDecisionId,
        post: caseLawHeldDecisionAttachments.sourceDocumentId,
      })
      .from(caseLawHeldDecisionAttachments)
      .where(eq(caseLawHeldDecisionAttachments.sourceId, sourceId));
    expect(bindings).toEqual([{ host: before.id, post: postId }]);
    if (postId === "14098") {
      expect(before).toMatchObject({
        court: COURT,
        ecli: "ECLI:CZ:NS:2003:8.TO.90.1903.1",
        parserVersion: 4,
      });
    }
    const outcome = await processDecision(
      { ...options, input, observationOrder: 2n },
      collectionContract,
    );
    expect(outcome.unwrap().status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
    const after = await onlyRow(sourceId);
    const failures = await failureKindsOf(sourceId);
    expect(failures).toEqual([]);
    expect(after.id).toBe(before.id);
    expect(after.court).toBe(input.court);
    expect(after.ecli).toBe(input.ecli ?? null);
    if (courtCorrections.some((id) => id === postId)) {
      expect(old.court).not.toBe(input.court);
    }
    if (old.court !== input.court) {
      expect(
        (
          await processDecision(
            { ...options, input, observationOrder: 3n },
            collectionContract,
          )
        ).unwrap(),
      ).toMatchObject({ kept: PROCESS_DECISION_KEPT.OBSERVATION });
      expect(await failureKindsOf(sourceId)).toEqual([]);
      const fresh = await collectionContent(after);
      const replayed = await replayEntry({
        contract: collectionContract,
        old,
        input,
      });
      expect(await collectionContent(replayed)).toEqual(fresh);
    }
  },
);

test.each(
  [
    ...courtCorrections.map((postId) => ({ postId, kind: "foreign" })),
    ...[
      "other-document",
      "rename",
      "docket",
      "unread",
      "incoming-joined",
      "identifier",
      "metadata",
      "joined",
      "unread-refuted-date",
      "unread-date",
      "unknown-host",
      "date",
      "host",
      "erased",
    ].map((kind) => ({ kind, postId: "14098" as const })),
  ].flatMap((entry) => ["fresh", "replay"].map((path) => ({ ...entry, path }))),
)(
  "collection correction $postId ($kind, $path)",
  async ({ postId, kind, path }) => {
    const { old, input } = await collectionInputs(postId);
    const { id: sourceId } = await createSource(
      "closed",
      await collectionContract(),
    );
    const options = collectionWrite(sourceId);
    const second = "8 To 91/03";
    const joined = "8 To 90/03, 8 To 91/03";
    const initial = plainTextIngestionResult({
      ...old,
      ...(kind === "joined" && { caseNumber: joined }),
      ...(kind === "metadata" && {
        metadata: { ...old.metadata, caseNumber: second },
      }),
      ...(kind === "identifier" && {
        identifiers: [
          ...(old.identifiers ?? []),
          { type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER, value: second },
        ],
      }),
    });
    expect(
      (
        await processDecision(
          { ...options, input: initial },
          collectionContract,
        )
      ).unwrap().inserted,
    ).toBe(true);
    const row = await onlyRow(sourceId);
    const sourceRawS3Key = "case-law/raw/closed";
    await db
      .update(caseLawDecisions)
      .set({
        sourceRawS3Key,
        ...(kind === "erased" && {
          redactedAt: options.observedAt,
          fulltext: null,
          sections: null,
          documentAst: null,
          contentHash: null,
          sourceRawS3Key: null,
        }),
      })
      .where(eq(caseLawDecisions.id, row.id));
    if (kind === "foreign" || kind === "other-document") {
      await db.insert(caseLawHeldDecisionAttachments).values({
        sourceId:
          kind === "foreign" ? (await createSource("foreign")).id : sourceId,
        sourceDocumentId: kind === "foreign" ? postId : "another",
        hostDecisionId: row.id,
        matchBasis: "court-docket-date",
        declaredIdentifiers: [],
        sourceHash: old.rawHash,
        observedAt: options.observedAt,
        observationOrder: 1n,
      });
    }
    const host =
      kind === "host" || kind === "unknown-host"
        ? await createSource(
            "competitor",
            kind === "host" ? await courtContract() : undefined,
          )
        : undefined;
    if (host) {
      await store({
        sourceId: host.id,
        input: observation({
          sourceDocumentId: "competitor",
          court: input.court,
          caseNumber: input.caseNumber,
          decisionDate: input.decisionDate ?? panic("Expected collection date"),
        }),
        order: 1,
      });
    }
    const before = await onlyRow(sourceId);
    const next = {
      ...options,
      observationOrder: 2n,
      input: plainTextIngestionResult({
        ...input,
        ...(kind === "rename" && {
          sourceDocumentId: "5555",
          sourceDocumentIdAliases: [postId],
        }),
        ...(kind === "docket" && { caseNumber: "8 To 91/03" }),
        ...(kind === "incoming-joined" && { caseNumber: joined }),
        ...(kind === "joined" && { caseNumber: "8 To 91/2003, 8 To 90/03" }),
        ...(kind === "unread" && { caseNumber: "???" }),
        ...(kind === "date" && { decisionDate: "2003-08-07" }),
        // The collection requires an ECLI when the date cannot form a tuple.
        ...((kind === "unread-date" || kind === "unread-refuted-date") && {
          decisionDate: "2003-02-31",
          ecli: "ECLI:CZ:VSPH:2003:8.TO.90.2003.1",
          refutedFields: [
            ...(input.refutedFields ?? []).filter((field) => field !== "ecli"),
            ...(kind === "unread-refuted-date"
              ? ["decisionDate" as const]
              : []),
          ],
        }),
      }),
    };
    if (kind === "unread-refuted-date") {
      const read = observeDecision({ sourceId, input: next.input }).unwrap();
      expect(read.persistedDecisionDate).toBeNull();
      expect(read.observed.refutedFields ?? []).not.toContain("decisionDate");
    }
    expect(await failureKindsOf(sourceId)).toEqual([]);
    const outcome =
      path === "fresh"
        ? await processDecision(next, collectionContract)
        : await processStoredDecision(
            { ...next, decisionId: row.id, sourceRawS3Key },
            collectionContract,
          );
    const parked = kind !== "erased" && kind !== "joined";
    expect(outcome.unwrap().status).toBe(
      path === "replay" && parked
        ? PROCESS_DECISION_STATUS.IDENTITY_CONFLICT
        : PROCESS_DECISION_STATUS.COMPLETE,
    );
    expect(await failureKindsOf(sourceId)).toEqual(
      parked ? [INGESTION_PARK_KIND.HELD_IDENTITY_CONFLICT] : [],
    );
    const after = await onlyRow(sourceId);
    if (kind === "joined") {
      expect(after.court).toBe(input.court);
      expect(after.id).toBe(before.id);
    } else {
      expect(after).toEqual(before);
    }
    if (kind === "erased") {
      expect(await evidenceOrdersOf(sourceId)).toEqual([]);
    }
    if (host) {
      await db.delete(caseLawSources).where(eq(caseLawSources.id, host.id));
    }
  },
);

test("listing-only refresh cannot refute a listing value", async () => {
  const { id: sourceId } = await createSource("listing");
  const old = plainTextIngestionResult({
    ...observation({ sourceDocumentId: "listing", ecli: REFRESH_ECLI }),
    isListingOnly: true,
    fulltext: undefined,
  });
  await store({ sourceId, input: old, order: 1 });
  expect((await onlyRow(sourceId)).ecli).toBe(REFRESH_ECLI);
  await store({
    sourceId,
    input: plainTextIngestionResult({
      ...old,
      ...decisionFields({ ecli: null }),
      rawHash: "changed-listing",
    }),
    order: 2,
  });
  expect((await onlyRow(sourceId)).ecli).toBe(REFRESH_ECLI);
});

const cleared = {
  ecli: null,
  sheetNumber: null,
  decisionDate: null,
  decisionType: null,
  sourceUrl: null,
  documentUrl: null,
} satisfies Record<(typeof CORRECTABLE_DECISION_FIELDS)[number], null>;
const refutations = decisionFields(cleared);
const stated = {
  ecli: REFRESH_ECLI,
  sheetNumber: "12",
  decisionDate: DECISION_DATE,
  decisionType: "judgment",
  sourceUrl: "https://sbirka.nsoud.cz/sbirka/14098/",
  documentUrl: "https://sbirka.nsoud.cz/sbirka/14098/",
} satisfies Record<(typeof CORRECTABLE_DECISION_FIELDS)[number], string>;

test("stated publisher values supersede refutations", async () => {
  const old = observation({ sourceDocumentId: "stated" });
  const input = plainTextIngestionResult({ ...old, ...refutations, ...stated });
  const after = await replayEntry({ contract: courtContract, old, input });
  expect(after).toMatchObject(stated);
  expect(await identifiersOf(after.id)).toContainEqual(
    expect.objectContaining({ value: REFRESH_ECLI }),
  );
  expect(after.languageGroupKey).toContain(REFRESH_ECLI);
});

test("a repeated correction keeps the unchanged observation", async () => {
  const { id: sourceId } = await createSource("repeated");
  const old = plainTextIngestionResult({
    ...observation({ sourceDocumentId: "repeated" }),
    ...stated,
  });
  const input = plainTextIngestionResult({ ...old, ...refutations });
  await store({ sourceId, input: old, order: 1 });
  await store({ sourceId, input, order: 2 });
  const after = await onlyRow(sourceId);
  expect(after).toMatchObject(cleared);
  expect(await store({ sourceId, input, order: 3 })).toMatchObject({
    kept: PROCESS_DECISION_KEPT.OBSERVATION,
  });
});

test("a complete observation may refute every optional publisher column", async () => {
  const old = plainTextIngestionResult({
    ...observation({ sourceDocumentId: "corrections" }),
    ...stated,
    textFields: {
      abstract: presentTextField("Dřívější anotace"),
      headnote: presentTextField("Dřívější záhlaví"),
      legalSentence: presentTextField("Dřívější právní věta"),
      summary: presentTextField("Dřívější shrnutí"),
    },
    metadata: { previousReading: "previous" },
  });
  const input = plainTextIngestionResult({
    ...old,
    metadata: {},
    ...decisionFields({
      textFields: {
        abstract: null,
        headnote: null,
        legalSentence: null,
        summary: null,
      },
      ...cleared,
    }),
  });
  expect(input.refutedFields).toEqual(CORRECTABLE_DECISION_FIELDS);
  const after = await replayEntry({ contract: courtContract, old, input });
  const stored = readDecisionTextMetadata(after.metadata);
  expect(stored.textFields).toEqual(
    absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
  );
  expect(stored.metadata).not.toHaveProperty("previousReading");
  expect(after).toMatchObject(cleared);
});
