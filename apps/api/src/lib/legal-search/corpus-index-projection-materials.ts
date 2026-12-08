import { Panic, panic, Result } from "better-result";
import { and, asc, eq, inArray, lte, sql } from "drizzle-orm";

import {
  DECISION_IDENTIFIER_STORED_MAX_COUNT,
  type DecisionIdentifier,
} from "@stll/legal-ast/decision-identifier";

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
import { readCaseLawJurisdictionVacatedTx } from "@/api/lib/legal-search/corpus-index-jurisdiction-serving-store";
import type { CorpusIndexManifest } from "@/api/lib/legal-search/corpus-index-manifest";
import { deriveCorpusIndexProjectionDescriptor } from "@/api/lib/legal-search/corpus-index-projection-descriptor";
import {
  caseLawProjectionInputFromCanonical,
  LEGISLATION_PROJECTION_CANONICAL_COLUMNS,
  legislationProjectionInputFromCanonical,
  readActiveCorpusProjectionManifest,
} from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { readCaseLawProvisionKeys } from "@/api/lib/legal-search/corpus-index-projection-provision-keys";
import { readCaseLawRankingSignals } from "@/api/lib/legal-search/corpus-index-projection-ranking-signals";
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
      input: ReturnType<typeof caseLawProjectionInputFromCanonical>;
      astS3Key: string | null;
    })
  | (CorpusProjectionMaterialBase & {
      family: "legislation";
      manifest: Extract<CorpusIndexManifest, { family: "legislation" }>;
      input: ReturnType<typeof legislationProjectionInputFromCanonical>;
      astS3Key: string | null;
    });

/**
 * Why a current reservation's canonical row cannot become projection input:
 * more identifiers than a decision may store, or a derivation that panicked
 * on the row. Each is a fact about one row, so it rejects that row's lease
 * alone.
 */
export const CORPUS_PROJECTION_CANONICAL_INVALID_REASONS = [
  "identifier_count_exceeded",
  "derivation_panic",
] as const;
export type CorpusProjectionCanonicalInvalidReason =
  (typeof CORPUS_PROJECTION_CANONICAL_INVALID_REASONS)[number];

/**
 * The revision of the code that derives projection input from a canonical
 * row. A row rejected as `canonical_invalid` records the revision that
 * rejected it, and a state recorded at another revision is queued again
 * (`requeueQuarantinedCorpusProjectionStatesTx`). Bump it when a fix could
 * change a quarantined row's outcome.
 */
export const CORPUS_PROJECTION_DERIVATION_REVISION = 1;

type CorpusProjectionCanonicalInvalid = {
  code: CorpusProjectionCanonicalInvalidReason;
  reason: string;
};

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

const descriptorMatchesLease = (
  descriptor: ReturnType<typeof deriveCorpusIndexProjectionDescriptor>,
  lease: CorpusProjectionIntentLease,
): boolean =>
  descriptor.action === "upsert" &&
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

type ProjectedMaterialRow = {
  descriptor: ReturnType<typeof deriveCorpusIndexProjectionDescriptor>;
  material: (
    lease: CorpusProjectionIntentLease,
    textS3Key: string,
  ) => CorpusProjectionMaterial;
};

/**
 * One row's derivation. A panic is an invariant the row breaks, so it is the
 * row's outcome; any other error is not the row's to answer and fails the
 * whole read, carried as the cause of a new panic.
 */
const projectRow = <Row>(
  project: (row: Row) => ProjectedMaterialRow,
  row: Row,
):
  | { type: "projected"; value: ProjectedMaterialRow }
  | { type: "panicked"; reason: string } => {
  const projected = Result.try({
    try: () => project(row),
    catch: (error: unknown) => error,
  });
  if (projected.isOk()) {
    return { type: "projected", value: projected.value };
  }
  if (Panic.is(projected.error)) {
    return { type: "panicked", reason: projected.error.message };
  }
  return panic("Corpus projection derivation failed", projected.error);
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
// A current lease whose row cannot become input is canonically invalid: the
// read found an anomaly in its row (`invalid`), or `project` panicked on it.
// Either rejects that lease alone, so one row never fails the batch; only a
// failure of the reads themselves does.
export const sortLeasesByReadiness = <Row extends MaterialRow>(
  {
    leases,
    intents,
    states,
    rows,
    invalid = new Map(),
  }: {
    leases: readonly CorpusProjectionIntentLease[];
    intents: ReadonlyMap<string, IntentSnapshot>;
    states: ReadonlyMap<string, StateSnapshot>;
    rows: readonly Row[];
    /** Row anomalies the read found, by entity id. */
    invalid?: ReadonlyMap<string, CorpusProjectionCanonicalInvalid>;
  },
  project: (row: Row) => ProjectedMaterialRow,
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
    const anomaly = invalid.get(lease.entityId);
    if (anomaly !== undefined) {
      return quarantined(anomaly);
    }
    const projected = projectRow(project, row);
    if (projected.type === "panicked") {
      return quarantined({
        code: "derivation_panic",
        reason: projected.reason,
      });
    }
    const { descriptor, material } = projected.value;
    if (!descriptorMatchesLease(descriptor, lease)) {
      return rejected(
        "canonical_input_mismatch",
        "projection reservation rejected: its canonical input differs",
      );
    }
    if (row.textS3Key === null) {
      return rejected("unreadable", "canonical text pointer is absent");
    }
    return { type: "ready", material: material(lease, row.textS3Key) };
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

/**
 * One identifier past the stored cap per decision: enough to tell a decision
 * over the cap from one at it, without reading the rest of its identifiers.
 */
const CORPUS_PROJECTION_IDENTIFIER_READ_PER_DECISION =
  DECISION_IDENTIFIER_STORED_MAX_COUNT + 1;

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

/**
 * Each decision's identifiers, and the decisions with more than the stored
 * cap, whose identifiers cannot be projection input: that anomaly is its
 * decision's alone. An identifier naming a decision outside the batch is no
 * row's fact but a read that answered another question, so it fails the read.
 */
export const groupCaseLawIdentifiersByDecision = (
  decisionIds: readonly string[],
  identifiers: readonly CaseLawMaterialIdentifier[],
): {
  identifiersByDecision: Map<string, DecisionIdentifier[]>;
  invalid: Map<string, CorpusProjectionCanonicalInvalid>;
} => {
  const identifiersByDecision = new Map<string, DecisionIdentifier[]>(
    decisionIds.map((decisionId) => [decisionId, []]),
  );
  const invalid = new Map<string, CorpusProjectionCanonicalInvalid>();
  for (const identifier of identifiers) {
    const values =
      identifiersByDecision.get(identifier.decisionId) ??
      panic(
        `Corpus projection material read an identifier for decision ${identifier.decisionId}, outside its batch`,
      );
    if (values.length >= DECISION_IDENTIFIER_STORED_MAX_COUNT) {
      invalid.set(identifier.decisionId, {
        code: "identifier_count_exceeded",
        reason: `decision ${identifier.decisionId} has more than ${DECISION_IDENTIFIER_STORED_MAX_COUNT} identifiers`,
      });
      continue;
    }
    values.push({ type: identifier.type, value: identifier.value });
  }
  return { identifiersByDecision, invalid };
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
      caseNumber: caseLawDecisions.caseNumber,
      caseNumberType: caseLawDecisions.caseNumberType,
      court: caseLawDecisions.court,
      courtId: caseLawDecisions.courtId,
      decisionDate: caseLawDecisions.decisionDate,
      ecli: caseLawDecisions.ecli,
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
    { leases, intents, states, rows: signalled, invalid },
    (row) => {
      const input = caseLawProjectionInputFromCanonical({
        ...row,
        identifiers:
          identifiersByDecision.get(row.documentId) ??
          panic(
            `Corpus projection material lost identifiers: ${row.documentId}`,
          ),
        vacatedFrom: vacatedByJurisdiction.get(row.jurisdiction) ?? null,
        provisionKeys:
          provisionKeysByDecision.get(row.documentId) ??
          panic(
            `Corpus projection material lost provision keys: ${row.documentId}`,
          ),
      });
      return {
        descriptor: deriveCorpusIndexProjectionDescriptor(manifest, input),
        material: (lease, textS3Key) => ({
          family: "case_law",
          lease,
          manifest,
          input,
          textS3Key,
          astS3Key: row.astS3Key,
        }),
      };
    },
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
  return sortLeasesByReadiness({ leases, intents, states, rows }, (row) => {
    const input = legislationProjectionInputFromCanonical(row);
    return {
      descriptor: deriveCorpusIndexProjectionDescriptor(manifest, input),
      material: (lease, textS3Key) => ({
        family: "legislation",
        lease,
        manifest,
        input,
        textS3Key,
        astS3Key: row.astS3Key,
      }),
    };
  });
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
