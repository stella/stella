import { TaggedError } from "better-result";
import * as v from "valibot";

import { declareFingerprintFields } from "@stll/errors";
import { sha256Hex } from "@stll/sha256/bun";

/** Operational limits, pending a measured holder-size distribution. */
export const RESTORATION_PLAN_HOLDER_CAP = 32;
export const RESTORATION_PLAN_READ_BUDGETS = {
  laneWaitMs: 1000,
  statementTimeoutMs: 2000,
  transactionTimeoutMs: 5000,
  idleInTransactionTimeoutMs: 1000,
  lockTimeoutMs: 1000,
} as const;

export const RESTORATION_COUNT_BASIS = {
  type: "independent-page-transactions",
  perPage: "one-short-read-transaction",
  pointInTimeAcrossPages: false,
  repeatedPagePolicy: "identical-frozen-observations-required",
} as const;

const uuid = v.pipe(v.string(), v.uuid(), v.toLowerCase());
const digest = v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u));
const stated = v.pipe(v.string(), v.minLength(1), v.maxLength(2048));
export const restorationIdentitySchema = v.strictObject({
  sourceId: uuid,
  sourceDocumentId: stated,
  sourceRawS3Key: stated,
  documentUrl: v.pipe(stated, v.url()),
  courtId: stated,
  caseNumber: stated,
  language: stated,
});

export const restorationManifestSchema = v.pipe(
  v.array(
    v.strictObject({
      decisionId: uuid,
      expectedContentHash: digest,
      publisher: restorationIdentitySchema,
      classification: v.strictObject({
        type: v.literal("clear-conflict"),
        evidenceSha256: digest,
        openingSha256: digest,
        attachedCourtId: stated,
        recordCourtId: stated,
        recordDocket: stated,
      }),
    }),
  ),
  v.minLength(1),
  v.maxLength(1000),
  v.check(
    (rows) => new Set(rows.map((row) => row.decisionId)).size === rows.length,
    "Decision ids must be unique",
  ),
);

export type RestorationManifestEntry = v.InferOutput<
  typeof restorationManifestSchema
>[number];
type Identity = v.InferOutput<typeof restorationIdentitySchema>;
export type FrozenRestorationManifestEntry = Omit<
  RestorationManifestEntry,
  "publisher" | "expectedContentHash"
> & { publisher: Identity; expectedContentHash: string };
export type RestorationObservation = {
  id: string;
  identity: Identity | null;
  adapterKey: string;
  contentHash: string | null;
  rowFingerprint: string;
  pointers: (string | null)[];
  uploadPointers: string[];
  payloadAddressPresent: boolean;
  counts: Record<string, number>;
  hasAnalysis: boolean;
  published: boolean;
  provisionState: Record<string, unknown> | null;
};

export type RestorationObservationConflict = {
  repeatedPageId: string;
  firstManifestDecisionId: string;
  conflictingManifestDecisionId: string;
};

type RestorationSchemaRevision = {
  type: "applied-migration-ledger";
  database: string;
  ledgerSchema: "drizzle";
  ledgerTable: "__drizzle_migrations";
  orderedLedgerSha256: string;
  rowCount: number;
  lastLedgerName: string | null;
};

/** Read capabilities only. The command never receives a withdrawal or write seam. */
export type RestorationPlanReader = {
  schemaRevision: () => Promise<RestorationSchemaRevision>;
  observe: (id: string) => Promise<RestorationObservation | null>;
  companions: (row: FrozenRestorationManifestEntry) => Promise<string[]>;
  holders: (id: string) => Promise<string[]>;
  text: (row: RestorationObservation) => Promise<string>;
  pointerKind: (pointer: string) => "object" | "packed";
  requestIntervalMs: number;
};

export class RestorationPlanError extends TaggedError("RestorationPlanError")<{
  message: string;
  reason?: "inconsistent-page-observations" | "unsafe-output-parent";
  conflict?: RestorationObservationConflict;
}> {
  static {
    declareFingerprintFields(this, ["reason"]);
  }
}

export const restorationDigest = (text: string): string => sha256Hex(text);

const identityMatches = (a: Identity, b: Identity): boolean =>
  a.sourceId === b.sourceId &&
  a.sourceDocumentId === b.sourceDocumentId &&
  a.sourceRawS3Key === b.sourceRawS3Key &&
  a.documentUrl === b.documentUrl &&
  a.courtId === b.courtId &&
  a.caseNumber === b.caseNumber &&
  a.language === b.language;

const evidence = async (
  reader: RestorationPlanReader,
  row: RestorationObservation,
) => {
  const text = await reader.text(row);
  if (text.length === 0) {
    throw new RestorationPlanError({
      message: "Selected payload has no text evidence",
    });
  }
  const opening: string[] = [];
  for (const character of text) {
    if (opening.length === 300) {
      break;
    }
    opening.push(character);
  }
  return {
    textSha256: restorationDigest(text),
    first300Characters: opening.join(""),
  };
};

type PlanAdmission =
  | {
      type: "admitted";
      entry: FrozenRestorationManifestEntry;
      observed: RestorationObservation;
      contentHashSource: "manifest";
    }
  | {
      type:
        | "missing"
        | "hash-changed"
        | "identity-changed"
        | "classification-record-changed";
    };

const admitPlanObservation = (
  input: RestorationManifestEntry,
  observed: RestorationObservation | null,
): PlanAdmission => {
  if (observed === null) {
    return { type: "missing" };
  }
  const expectedHash = input.expectedContentHash;
  if (observed.contentHash !== expectedHash) {
    return { type: "hash-changed" };
  }
  const identity = observed.identity;
  if (identity === null || !identityMatches(identity, input.publisher)) {
    return { type: "identity-changed" };
  }
  if (
    identity.courtId !== input.classification.recordCourtId ||
    identity.caseNumber !== input.classification.recordDocket
  ) {
    return { type: "classification-record-changed" };
  }
  return {
    type: "admitted",
    observed,
    entry: input,
    contentHashSource: "manifest",
  };
};

/** Independent page observations; apply must recheck every frozen revision. */
export const planDecisionBodyRestoration = async (
  input: RestorationManifestEntry,
  reader: RestorationPlanReader,
) => {
  const selected = await reader.observe(input.decisionId);
  const initial = { schemaVersion: 1, input, observed: selected };
  const admission = admitPlanObservation(input, selected);
  if (admission.type !== "admitted") {
    return { ...initial, outcome: admission.type };
  }
  const { entry, observed, contentHashSource } = admission;
  const base = { ...initial, entry, contentHashSource };
  if (observed.adapterKey !== "sk-courts") {
    return { ...base, outcome: "unsupported-source" as const };
  }
  if (
    !observed.published ||
    entry.classification.attachedCourtId === entry.publisher.courtId
  ) {
    return { ...base, outcome: "ineligible" as const };
  }

  const companionIds = await reader.companions(entry);
  if (companionIds.length !== 1) {
    return {
      ...base,
      companionIds,
      outcome: "needs-companion-ingest" as const,
    };
  }
  const companionId = companionIds[0];
  if (companionId === undefined) {
    throw new RestorationPlanError({ message: "Companion result disappeared" });
  }
  const companion = await reader.observe(companionId);
  if (
    companion === null ||
    !companion.payloadAddressPresent ||
    !companion.published ||
    companion.identity === null ||
    companion.identity.sourceId !== entry.publisher.sourceId ||
    companion.identity.language !== entry.publisher.language ||
    companion.identity.caseNumber !== entry.publisher.caseNumber ||
    companion.identity.courtId !== entry.classification.attachedCourtId
  ) {
    return { ...base, companionIds, outcome: "companion-unverified" as const };
  }

  const holderIds = [...new Set(await reader.holders(entry.decisionId))]
    .filter((id) => id !== entry.decisionId)
    .toSorted();
  if (holderIds.length > RESTORATION_PLAN_HOLDER_CAP) {
    return {
      ...base,
      holderLimit: RESTORATION_PLAN_HOLDER_CAP,
      observedHolderCountAtLeast: holderIds.length,
      outcome: "holder-limit-exceeded" as const,
    };
  }
  const pages: {
    observation: RestorationObservation;
    evidence: Awaited<ReturnType<typeof evidence>>;
  }[] = [];
  for (const id of [entry.decisionId, ...holderIds]) {
    const row = id === observed.id ? observed : await reader.observe(id);
    if (row === null) {
      return { ...base, holderIds, outcome: "holder-changed" as const };
    }
    let captured;
    try {
      captured = await evidence(reader, row);
    } catch {
      return { ...base, holderIds, outcome: "evidence-unavailable" as const };
    }
    if (
      id === entry.decisionId &&
      restorationDigest(
        Array.from(captured.first300Characters).slice(0, 190).join(""),
      ) !== entry.classification.openingSha256
    ) {
      return { ...base, outcome: "classification-evidence-changed" as const };
    }
    pages.push({ observation: row, evidence: captured });
  }
  let companionEvidence;
  try {
    companionEvidence = await evidence(reader, companion);
  } catch {
    return { ...base, companionIds, outcome: "companion-unverified" as const };
  }

  // No inference that a metadata match proves the companion's actual text.
  // Its opening is included for independent review before an apply manifest.
  for (const page of [
    ...pages,
    { observation: companion, evidence: companionEvidence },
  ]) {
    const current = await reader.observe(page.observation.id);
    if (JSON.stringify(current) !== JSON.stringify(page.observation)) {
      return { ...base, outcome: "snapshot-changed" as const };
    }
  }
  const currentHolders = [
    ...new Set(await reader.holders(entry.decisionId)),
  ].toSorted();
  if (currentHolders.length > RESTORATION_PLAN_HOLDER_CAP) {
    return {
      ...base,
      holderLimit: RESTORATION_PLAN_HOLDER_CAP,
      observedHolderCountAtLeast: currentHolders.length,
      outcome: "holder-limit-exceeded" as const,
    };
  }
  if (JSON.stringify(currentHolders) !== JSON.stringify(holderIds)) {
    return { ...base, outcome: "holder-changed" as const };
  }
  const currentCompanionIds = (await reader.companions(entry)).toSorted();
  if (
    JSON.stringify(currentCompanionIds) !==
    JSON.stringify(companionIds.toSorted())
  ) {
    return {
      ...base,
      companionIds,
      currentCompanionIds,
      outcome: "companion-set-changed" as const,
    };
  }
  const pointers = [
    ...new Set(
      pages.flatMap(({ observation: row }) => [
        ...row.pointers.filter((key) => key !== null),
        ...row.uploadPointers,
      ]),
    ),
  ];
  const cost = {
    countBasis: RESTORATION_COUNT_BASIS,
    standaloneObjectDeleteUpperBound: pointers.filter(
      (key) => reader.pointerKind(key) === "object",
    ).length,
    packedMemberTombstoneUpperBound: pointers.filter(
      (key) => reader.pointerKind(key) === "packed",
    ).length,
    sharedPackDeletes: 0,
    publisherRequestsFirstAttempt: 1,
    publisherRequestIntervalMs: reader.requestIntervalMs,
    holderRefillRequests: "requires-holder-adapter-review",
    derivedRowDeletes: pages.reduce(
      (sum, { observation: row }) =>
        sum + Object.values(row.counts).reduce((a, b) => a + b, 0),
      0,
    ),
  };
  const proposal = {
    ...base,
    outcome: "requires-companion-body-review" as const,
    companion: { observation: companion, evidence: companionEvidence },
    pages,
    holderIds,
    readerVisiblePageCountStatus:
      "potential-upper-bound-reader-projection-unverified",
    readerVisiblePageCount: pages.filter(
      ({ observation: row }) => row.published && row.payloadAddressPresent,
    ).length,
    cost,
    searchResponseCacheWindowSeconds: 30,
  };
  return {
    ...proposal,
    planSha256: restorationDigest(JSON.stringify(proposal)),
  };
};
