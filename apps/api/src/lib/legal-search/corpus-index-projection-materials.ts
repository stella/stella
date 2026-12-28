import { panic } from "better-result";
import { and, asc, eq, inArray, lte, sql } from "drizzle-orm";

import type { DecisionIdentifier } from "@stll/legal-ast/decision-identifier";

import {
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawSources,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
  legislationDocuments,
  legislationSources,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  type CaseLawPayloadOwner,
  caseLawPayloadOwnerFromRow,
} from "@/api/lib/case-law/payload-read-admission";
import { readCaseLawJurisdictionVacatedTx } from "@/api/lib/legal-search/corpus-index-jurisdiction-serving-store";
import type { CorpusIndexManifest } from "@/api/lib/legal-search/corpus-index-manifest";
import {
  CORPUS_PROJECTION_IDENTIFIER_READ_PER_DECISION,
  type CorpusProjectionCanonicalInvalid,
  groupCaseLawIdentifiersByDecision,
} from "@/api/lib/legal-search/corpus-index-projection-canonical-invalid";
import { readCaseLawCourtSentences } from "@/api/lib/legal-search/corpus-index-projection-court-sentences";
import type {
  CaseLawProjectionInput,
  CorpusIndexProjectionInput,
  LegislationV2ProjectionInput,
} from "@/api/lib/legal-search/corpus-index-projection-descriptor";
import {
  caseLawProjectionRow,
  LEGISLATION_PROJECTION_CANONICAL_COLUMNS,
  legislationProjectionRow,
  readActiveCorpusProjectionManifest,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { readCaseLawProvisionKeys } from "@/api/lib/legal-search/corpus-index-projection-provision-keys";
import { readCaseLawRankingSignals } from "@/api/lib/legal-search/corpus-index-projection-ranking-signals";
import {
  type CorpusProjectionRowOutcome,
  deriveCorpusProjectionRow,
} from "@/api/lib/legal-search/corpus-index-projection-row";
import {
  CORPUS_PROJECTION_STORE_MAX_BATCH_SIZE,
  type CorpusProjectionIntentLease,
} from "@/api/lib/legal-search/corpus-index-projection-store";
import {
  brandPersistedCaseLawDecisionId,
  brandPersistedLegislationDocumentId,
} from "@/api/lib/safe-id-boundaries";

type CorpusProjectionMaterialBase = {
  lease: CorpusProjectionIntentLease;
  textS3Key: string;
};

export type CorpusProjectionMaterial =
  | (CorpusProjectionMaterialBase & {
      family: "case_law";
      manifest: Extract<CorpusIndexManifest, { family: "case_law" }>;
      input: CaseLawProjectionInput;
      /**
       * The decision's own epoch, read from the row the input is. The lease's
       * can trail it, because a change only another generation owes moves the
       * decision's alone.
       */
      projectionEpoch: bigint;
      payloadOwner: CaseLawPayloadOwner;
      astS3Key: string | null;
    })
  | (CorpusProjectionMaterialBase & {
      family: "legislation";
      manifest: Extract<CorpusIndexManifest, { family: "legislation" }>;
      input: LegislationV2ProjectionInput;
      /** The version's own epoch, for the case-law material's reason. */
      projectionEpoch: bigint;
      astS3Key: string | null;
    });

type CorpusProjectionMaterialRejection =
  | {
      lease: CorpusProjectionIntentLease;
      status:
        "lease_lost" | "stale" | "canonical_input_mismatch" | "unreadable";
      reason: string;
    }
  | ({
      lease: CorpusProjectionIntentLease;
      status: "canonical_invalid";
    } & CorpusProjectionCanonicalInvalid);

export type CorpusProjectionMaterialsResult = {
  ready: CorpusProjectionMaterial[];
  rejected: CorpusProjectionMaterialRejection[];
};

type ReadReservedCorpusProjectionMaterialsOptions = {
  leases: readonly CorpusProjectionIntentLease[];
};

const validateLeases = (
  leases: readonly CorpusProjectionIntentLease[],
): {
  family: CorpusProjectionIntentLease["family"];
  generation: string;
} => {
  const first = leases.at(0);
  if (
    first === undefined ||
    leases.length > CORPUS_PROJECTION_STORE_MAX_BATCH_SIZE
  ) {
    return panic("Corpus projection material batch is invalid");
  }
  const intentIds = new Set(leases.map(({ intentId }) => intentId));
  const entityIds = new Set(leases.map(({ entityId }) => entityId));
  if (
    intentIds.size !== leases.length ||
    entityIds.size !== leases.length ||
    leases.some(
      ({ family, generation }) =>
        family !== first.family || generation !== first.generation,
    )
  ) {
    return panic("Corpus projection material leases must be unique and scoped");
  }
  return { family: first.family, generation: first.generation };
};

type IntentSnapshot = Pick<
  typeof corpusIndexProjectionIntents.$inferSelect,
  | "id"
  | "family"
  | "generation"
  | "entityId"
  | "epoch"
  | "fingerprint"
  | "indexId"
  | "status"
  | "leaseToken"
>;

const intentMatchesLease = (
  intent: IntentSnapshot,
  lease: CorpusProjectionIntentLease,
): boolean =>
  intent.status === "reserved" &&
  intent.family === lease.family &&
  intent.generation === lease.generation &&
  intent.entityId === lease.entityId &&
  intent.epoch === lease.epoch &&
  intent.fingerprint === lease.fingerprint &&
  intent.indexId === lease.indexId &&
  intent.leaseToken === lease.leaseToken;

type StateSnapshot = Pick<
  typeof corpusIndexProjectionStates.$inferSelect,
  | "entityId"
  | "desiredAction"
  | "desiredEpoch"
  | "desiredFingerprint"
  | "desiredIndexId"
>;

const stateMatchesLease = (
  state: StateSnapshot,
  lease: CorpusProjectionIntentLease,
): boolean =>
  state.desiredAction === "upsert" &&
  state.desiredEpoch === lease.epoch &&
  state.desiredFingerprint === lease.fingerprint &&
  state.desiredIndexId === lease.indexId;

const upsertMatchesLease = (
  descriptor: { fingerprint: string; indexId: string },
  lease: CorpusProjectionIntentLease,
): boolean =>
  descriptor.fingerprint === lease.fingerprint &&
  descriptor.indexId === lease.indexId;

type ReadRejectionStatus = Exclude<
  CorpusProjectionMaterialRejection["status"],
  "canonical_invalid"
>;

const rejection = (
  lease: CorpusProjectionIntentLease,
  status: ReadRejectionStatus,
  reason: string,
): CorpusProjectionMaterialRejection => ({ lease, status, reason });

type MaterialRow = {
  documentId: string;
  textS3Key: string | null;
};

/**
 * How a family reads one of its rows: `outcome` is the row judged by the
 * shared rule (`deriveCorpusProjectionRow`), and `material` builds the ready
 * material of an upsert from its input.
 */
type ProjectedMaterialRow<TInput extends CorpusIndexProjectionInput> = {
  outcome: CorpusProjectionRowOutcome<TInput>;
  material: (
    lease: CorpusProjectionIntentLease,
    textS3Key: string,
    input: TInput,
  ) => CorpusProjectionMaterial;
};

// Every family sorts its leases the same way: a lease whose reservation moved
// is lost, and one whose desired state moved or disappeared is stale, since
// that newer desired state already queues its own work. A lease whose desired
// state still names it while its canonical row is gone or derives other
// content (another upsert, or none) is a canonical mismatch: nothing else
// moves that state, so settlement re-derives it
// (`settleRejectedCorpusProjectionMaterials`). One without a text pointer is
// unreadable. `project` derives a row's descriptor and material, and runs
// only for a lease whose reservation and desired state are still current.
//
// Currency is the generation's own: its desired state still names the
// lease's epoch, fingerprint and index, and the canonical row still derives
// that content. The canonical row's epoch is not compared, since another
// generation's change moves it without touching what this lease carries.
//
// A current lease whose row cannot become input is canonically invalid
// (`deriveCorpusProjectionRow`): that rejects the lease alone, so one row
// never fails the batch. `project` itself resolves the batch's lookups for
// the row, so a failure there, like a failure of the reads, fails the batch.
export const sortLeasesByReadiness = <
  Row extends MaterialRow,
  TInput extends CorpusIndexProjectionInput,
>(
  {
    leases,
    intents,
    states,
    rows,
  }: {
    leases: readonly CorpusProjectionIntentLease[];
    intents: ReadonlyMap<string, IntentSnapshot>;
    states: ReadonlyMap<string, StateSnapshot>;
    rows: readonly Row[];
  },
  project: (row: Row) => ProjectedMaterialRow<TInput>,
): CorpusProjectionMaterialsResult => {
  const byEntityId = new Map<string, Row>(
    rows.map((row) => [row.documentId, row]),
  );
  // Every lease gets exactly one typed outcome: its material, or the
  // rejection that says why not.
  const judge = (
    lease: CorpusProjectionIntentLease,
  ):
    | { type: "ready"; material: CorpusProjectionMaterial }
    | { type: "rejected"; rejection: CorpusProjectionMaterialRejection } => {
    const rejected = (status: ReadRejectionStatus, reason: string) => ({
      type: "rejected" as const,
      rejection: rejection(lease, status, reason),
    });
    const quarantined = (found: CorpusProjectionCanonicalInvalid) => ({
      type: "rejected" as const,
      rejection: {
        lease,
        status: "canonical_invalid" as const,
        ...found,
      },
    });
    const intent = intents.get(lease.intentId);
    if (intent === undefined || !intentMatchesLease(intent, lease)) {
      return rejected("lease_lost", "reservation changed");
    }
    const state = states.get(lease.entityId);
    if (state === undefined || !stateMatchesLease(state, lease)) {
      return rejected("stale", "desired state moved past the reservation");
    }
    const row = byEntityId.get(lease.entityId);
    if (row === undefined) {
      return rejected(
        "canonical_input_mismatch",
        "projection reservation rejected: its canonical row disappeared",
      );
    }
    const { outcome, material } = project(row);
    if (outcome.type === "invalid") {
      return quarantined(outcome.invalid);
    }
    // An erasure the row now owes is decided before its shape, so a lease of
    // a row that must leave the index is a mismatch settlement re-derives,
    // never a quarantine.
    if (
      outcome.type === "erase" ||
      !upsertMatchesLease(outcome.descriptor, lease)
    ) {
      return rejected(
        "canonical_input_mismatch",
        "projection reservation rejected: its canonical input differs",
      );
    }
    if (row.textS3Key === null) {
      return rejected("unreadable", "canonical text pointer is absent");
    }
    return {
      type: "ready",
      material: material(lease, row.textS3Key, outcome.input),
    };
  };
  const judged = leases.map(judge);
  return {
    ready: judged.flatMap((outcome) =>
      outcome.type === "ready" ? [outcome.material] : [],
    ),
    rejected: judged.flatMap((outcome) =>
      outcome.type === "rejected" ? [outcome.rejection] : [],
    ),
  };
};

type CaseLawMaterialIdentifier = {
  decisionId: string;
  type: DecisionIdentifier["type"];
  value: string;
};

/**
 * The batch's identifiers, bounded per decision rather than per batch, so a
 * decision over the cap is the only one it affects. Ordered by decision,
 * type and value: the order the projection input lists them in.
 */
export const readCaseLawMaterialIdentifiersTx = async (
  tx: Transaction,
  decisionIds: readonly ReturnType<typeof brandPersistedCaseLawDecisionId>[],
): Promise<CaseLawMaterialIdentifier[]> => {
  const ranked = tx
    .select({
      decisionId: caseLawDecisionIdentifiers.decisionId,
      type: caseLawDecisionIdentifiers.type,
      value: caseLawDecisionIdentifiers.value,
      rank: sql<number>`row_number() OVER (PARTITION BY ${caseLawDecisionIdentifiers.decisionId} ORDER BY ${caseLawDecisionIdentifiers.type}, ${caseLawDecisionIdentifiers.value})`.as(
        "identifier_rank",
      ),
    })
    .from(caseLawDecisionIdentifiers)
    .where(inArray(caseLawDecisionIdentifiers.decisionId, [...decisionIds]))
    .as("ranked_identifiers");
  const rows = await tx
    .select({
      decisionId: ranked.decisionId,
      type: ranked.type,
      value: ranked.value,
    })
    .from(ranked)
    .where(lte(ranked.rank, CORPUS_PROJECTION_IDENTIFIER_READ_PER_DECISION))
    .orderBy(asc(ranked.decisionId), asc(ranked.type), asc(ranked.value))
    .limit(decisionIds.length * CORPUS_PROJECTION_IDENTIFIER_READ_PER_DECISION);
  return rows.map(({ decisionId, type, value }) => ({
    decisionId: String(decisionId),
    type,
    value,
  }));
};

type ReadCaseLawMaterialsOptions = {
  tx: Transaction;
  leases: readonly CorpusProjectionIntentLease[];
  manifest: Extract<CorpusIndexManifest, { family: "case_law" }>;
  intents: ReadonlyMap<string, IntentSnapshot>;
  states: ReadonlyMap<string, StateSnapshot>;
};

const readCaseLawMaterials = async ({
  tx,
  leases,
  manifest,
  intents,
  states,
}: ReadCaseLawMaterialsOptions): Promise<CorpusProjectionMaterialsResult> => {
  const entityIds = leases.map(({ entityId }) =>
    brandPersistedCaseLawDecisionId(entityId),
  );
  const rows = await tx
    .select({
      documentId: caseLawDecisions.id,
      sourceId: caseLawDecisions.sourceId,
      jurisdiction: caseLawDecisions.country,
      language: caseLawDecisions.language,
      documentType: caseLawDecisions.decisionType,
      contentHash: caseLawDecisions.contentHash,
      redactedAt: caseLawDecisions.redactedAt,
      textWithdrawnAt: caseLawDecisions.textWithdrawnAt,
      retiredAt: caseLawDecisions.retiredAt,
      caseNumber: caseLawDecisions.caseNumber,
      caseNumberType: caseLawDecisions.caseNumberType,
      court: caseLawDecisions.court,
      courtId: caseLawDecisions.courtId,
      decisionDate: caseLawDecisions.decisionDate,
      ecli: caseLawDecisions.ecli,
      projectionEpoch: caseLawDecisions.projectionEpoch,
      // Read for `publisherSummaryOf` only. The decision's AST is not read
      // here: the builder already holds it, from the payload object this
      // transaction hands on a pointer to.
      metadata: caseLawDecisions.metadata,
      textS3Key: caseLawDecisions.textS3Key,
      astS3Key: caseLawDecisions.astS3Key,
      sourceDescriptor: caseLawSources.descriptor,
    })
    .from(caseLawDecisions)
    .innerJoin(caseLawSources, eq(caseLawSources.id, caseLawDecisions.sourceId))
    .where(inArray(caseLawDecisions.id, entityIds))
    .limit(entityIds.length);
  const { identifiersByDecision, invalid } = groupCaseLawIdentifiersByDecision(
    entityIds.map(String),
    await readCaseLawMaterialIdentifiersTx(tx, entityIds),
  );
  const provisionKeysByDecision = await readCaseLawProvisionKeys(
    tx,
    rows.map(({ documentId, jurisdiction }) => ({
      id: documentId,
      jurisdiction,
    })),
  );
  const courtSentencesByDecision = await readCaseLawCourtSentences(
    tx,
    rows.map(({ documentId, jurisdiction }) => ({
      id: documentId,
      jurisdiction,
    })),
  );
  const vacatedByJurisdiction = await readCaseLawJurisdictionVacatedTx(
    tx,
    rows.map(({ jurisdiction }) => jurisdiction),
  );
  const rankingSignalsByDecision = await readCaseLawRankingSignals(
    tx,
    rows.map(({ documentId }) => documentId),
  );
  // The rows were read without a lock, so one can disappear between the two
  // statements; its lease is then judged like any other vanished row.
  const signalled = rows.flatMap((row) => {
    const rankingSignals = rankingSignalsByDecision.get(row.documentId);
    return rankingSignals === undefined ? [] : [{ ...row, rankingSignals }];
  });
  return sortLeasesByReadiness(
    { leases, intents, states, rows: signalled },
    (row) => ({
      outcome: deriveCorpusProjectionRow(
        manifest,
        caseLawProjectionRow(
          {
            ...row,
            identifiers:
              identifiersByDecision.get(row.documentId) ??
              panic(
                `Corpus projection material lost identifiers: ${row.documentId}`,
              ),
            vacatedFrom: vacatedByJurisdiction.get(row.jurisdiction) ?? null,
            courtSentences:
              courtSentencesByDecision.get(row.documentId) ??
              panic(
                `Corpus projection material lost court sentences: ${row.documentId}`,
              ),
            provisionKeys:
              provisionKeysByDecision.get(row.documentId) ??
              panic(
                `Corpus projection material lost provision keys: ${row.documentId}`,
              ),
          },
          invalid.get(row.documentId),
        ),
      ),
      material: (lease, textS3Key, input: CaseLawProjectionInput) => ({
        family: "case_law",
        lease,
        manifest,
        input,
        projectionEpoch: row.projectionEpoch,
        textS3Key,
        astS3Key: row.astS3Key,
        payloadOwner: caseLawPayloadOwnerFromRow({
          decisionId: row.documentId,
          generation: lease.intentId,
          redactedAt: row.redactedAt,
          textWithdrawnAt: row.textWithdrawnAt,
        }),
      }),
    }),
  );
};

type ReadLegislationMaterialsOptions = {
  tx: Transaction;
  leases: readonly CorpusProjectionIntentLease[];
  manifest: Extract<CorpusIndexManifest, { family: "legislation" }>;
  intents: ReadonlyMap<string, IntentSnapshot>;
  states: ReadonlyMap<string, StateSnapshot>;
};

const readLegislationMaterials = async ({
  tx,
  leases,
  manifest,
  intents,
  states,
}: ReadLegislationMaterialsOptions): Promise<CorpusProjectionMaterialsResult> => {
  const entityIds = leases.map(({ entityId }) =>
    brandPersistedLegislationDocumentId(entityId),
  );
  const rows = await tx
    .select({
      ...LEGISLATION_PROJECTION_CANONICAL_COLUMNS,
      projectionEpoch: legislationDocuments.projectionEpoch,
      textS3Key: legislationDocuments.textS3Key,
      astS3Key: legislationDocuments.astS3Key,
      sourceDescriptor: legislationSources.descriptor,
    })
    .from(legislationDocuments)
    .innerJoin(
      legislationSources,
      eq(legislationSources.id, legislationDocuments.sourceId),
    )
    .where(inArray(legislationDocuments.id, entityIds))
    .limit(entityIds.length);
  return sortLeasesByReadiness({ leases, intents, states, rows }, (row) => ({
    outcome: deriveCorpusProjectionRow(manifest, legislationProjectionRow(row)),
    material: (lease, textS3Key, input: LegislationV2ProjectionInput) => ({
      family: "legislation",
      lease,
      manifest,
      input,
      projectionEpoch: row.projectionEpoch,
      textS3Key,
      astS3Key: row.astS3Key,
    }),
  }));
};

/**
 * Read only canonical metadata and pointers for exact live reservations.
 * Payload bytes are deliberately loaded after this transaction returns.
 */
export const readReservedCorpusProjectionMaterialsTx = async (
  tx: Transaction,
  { leases }: ReadReservedCorpusProjectionMaterialsOptions,
): Promise<CorpusProjectionMaterialsResult> => {
  const { family, generation } = validateLeases(leases);
  const manifest = await readActiveCorpusProjectionManifest(
    tx,
    family,
    generation,
  );
  const intentIds = leases.map(({ intentId }) => intentId);
  const entityIds = leases.map(({ entityId }) => entityId);
  const intentRows = await tx
    .select({
      id: corpusIndexProjectionIntents.id,
      family: corpusIndexProjectionIntents.family,
      generation: corpusIndexProjectionIntents.generation,
      entityId: corpusIndexProjectionIntents.entityId,
      epoch: corpusIndexProjectionIntents.epoch,
      fingerprint: corpusIndexProjectionIntents.fingerprint,
      indexId: corpusIndexProjectionIntents.indexId,
      status: corpusIndexProjectionIntents.status,
      leaseToken: corpusIndexProjectionIntents.leaseToken,
    })
    .from(corpusIndexProjectionIntents)
    .where(inArray(corpusIndexProjectionIntents.id, intentIds))
    .limit(intentIds.length);
  const readStates = async (ids: readonly string[]) =>
    await tx
      .select({
        entityId: corpusIndexProjectionStates.entityId,
        desiredAction: corpusIndexProjectionStates.desiredAction,
        desiredEpoch: corpusIndexProjectionStates.desiredEpoch,
        desiredFingerprint: corpusIndexProjectionStates.desiredFingerprint,
        desiredIndexId: corpusIndexProjectionStates.desiredIndexId,
      })
      .from(corpusIndexProjectionStates)
      .where(
        and(
          eq(corpusIndexProjectionStates.family, family),
          eq(corpusIndexProjectionStates.generation, generation),
          inArray(corpusIndexProjectionStates.entityId, [...ids]),
        ),
      )
      .limit(ids.length);
  const stateRows = await readStates(entityIds);
  const intents = new Map(intentRows.map((row) => [row.id, row]));
  const states = new Map(stateRows.map((row) => [row.entityId, row]));
  const materials = await (async () => {
    switch (family) {
      case "case_law": {
        if (manifest.family !== "case_law") {
          return panic("Case-law material manifest has another family");
        }
        return await readCaseLawMaterials({
          tx,
          leases,
          manifest,
          intents,
          states,
        });
      }
      case "legislation": {
        if (manifest.family !== "legislation") {
          return panic("Legislation material manifest has another family");
        }
        return await readLegislationMaterials({
          tx,
          leases,
          manifest,
          intents,
          states,
        });
      }
      default:
        family satisfies never;
        return panic(`Unhandled family: ${String(family)}`);
    }
  })();
  const mismatches = materials.rejected.filter(
    ({ status }) => status === "canonical_input_mismatch",
  );
  if (mismatches.length === 0) {
    return materials;
  }
  // A canonical writer can commit between the first state read and the
  // canonical reads. Its newer desired state makes this normal supersession.
  const latestStates = new Map(
    (await readStates(mismatches.map(({ lease }) => lease.entityId))).map(
      (state) => [state.entityId, state],
    ),
  );
  return {
    ready: materials.ready,
    rejected: materials.rejected.map((entry) => {
      if (entry.status !== "canonical_input_mismatch") {
        return entry;
      }
      const latest = latestStates.get(entry.lease.entityId);
      return latest === undefined || !stateMatchesLease(latest, entry.lease)
        ? rejection(
            entry.lease,
            "stale",
            "desired state changed during canonical read",
          )
        : entry;
    }),
  };
};
