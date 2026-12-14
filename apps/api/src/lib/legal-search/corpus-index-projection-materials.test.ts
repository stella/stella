/**
 * A material read judges every lease on its own: an anomaly in one row, or a
 * panic deriving it, rejects that row's lease as `canonical_invalid` and
 * leaves the others ready. A row owed an erasure is never quarantined, and a
 * lookup the batch lost, or an error that is not the row's, fails the read.
 */
import { Panic, panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { DECISION_IDENTIFIER_STORED_MAX_COUNT } from "@stll/legal-ast/decision-identifier";

import { toSafeId } from "@/api/lib/branded-types";
import { CORPUS_INDEX_MANIFESTS } from "@/api/lib/legal-search/corpus-index-manifest";
import {
  type CorpusProjectionCanonicalInvalid,
  groupCaseLawIdentifiersByDecision,
} from "@/api/lib/legal-search/corpus-index-projection-canonical-invalid";
import { CORPUS_INDEX_PROJECTION_APPEND_REQUEST_CAP_FULL } from "@/api/lib/legal-search/corpus-index-projection-contract";
import {
  type CorpusIndexProjectionErasureGate,
  deriveCorpusIndexProjectionDescriptor,
  type LegislationV2ProjectionInput,
} from "@/api/lib/legal-search/corpus-index-projection-descriptor";
import { legislationProjectionInputFromCanonical } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { sortLeasesByReadiness } from "@/api/lib/legal-search/corpus-index-projection-materials";
import {
  corpusProjectionRow,
  deriveCorpusProjectionRow,
} from "@/api/lib/legal-search/corpus-index-projection-row";
import type { CorpusProjectionIntentLease } from "@/api/lib/legal-search/corpus-index-projection-store";
import { EFFECTIVE_CONSOLIDATION } from "@/api/lib/legal-search/legislation-expression-classification";

const MANIFEST = CORPUS_INDEX_MANIFESTS.legislation_v2;
const GENERATION = "legislation_v2";
const EPOCH = 3n;

const entityId = (index: number): string =>
  `0198e331-e578-7000-8000-0000000008${String(index).padStart(2, "0")}`;

type Row = {
  documentId: string;
  textS3Key: string | null;
  title: string;
};

const inputOf = (row: Row) =>
  legislationProjectionInputFromCanonical({
    documentId: toSafeId<"legislationDocument">(row.documentId),
    sourceId: toSafeId<"legislationSource">(entityId(99)),
    jurisdiction: "CZE",
    language: "cs",
    documentType: "act",
    contentHash: "a".repeat(64),
    title: row.title,
    status: "current",
    effectiveDate: "2015-01-01",
    versionValidFrom: "2015-01-01",
    versionValidTo: null,
    eli: `eli/cz/sb/2015/${row.documentId.slice(-2)}`,
    sourceDescriptor: null,
    ...EFFECTIVE_CONSOLIDATION,
  });

type RowOverrides = {
  anomaly?: CorpusProjectionCanonicalInvalid;
  gate?: () => CorpusIndexProjectionErasureGate;
  input?: () => LegislationV2ProjectionInput;
};

/** How the read judges `row`: by the shared row rule, as the families do. */
const project = (row: Row, overrides: RowOverrides = {}) => ({
  outcome: deriveCorpusProjectionRow(
    MANIFEST,
    corpusProjectionRow<LegislationV2ProjectionInput>({
      family: "legislation",
      jurisdiction: "CZE",
      anomaly: overrides.anomaly,
      gate: overrides.gate ?? (() => inputOf(row)),
      input: overrides.input ?? (() => inputOf(row)),
    }),
  ),
  material: (
    lease: CorpusProjectionIntentLease,
    textS3Key: string,
    input: LegislationV2ProjectionInput,
  ) => ({
    family: "legislation" as const,
    lease,
    manifest: MANIFEST,
    input,
    textS3Key,
    astS3Key: null,
    projectionEpoch: lease.epoch,
  }),
});

const TOO_MANY = {
  code: "identifier_count_exceeded",
  reason: "too many",
} as const;

const rowOf = (index: number): Row => ({
  documentId: entityId(index),
  textS3Key: `test-corpus/${String(index)}`,
  title: `Act ${String(index)}`,
});

/** A current lease of `row`, with the intent and desired state that name it. */
const leaseOf = (index: number) => {
  const row = rowOf(index);
  const descriptor = deriveCorpusIndexProjectionDescriptor(
    MANIFEST,
    inputOf(row),
  );
  if (descriptor.action !== "upsert") {
    return panic("The fixture row is not projectable");
  }
  const lease: CorpusProjectionIntentLease = {
    intentId: toSafeId<"corpusIndexProjectionIntent">(entityId(50 + index)),
    family: "legislation",
    generation: GENERATION,
    entityId: row.documentId,
    epoch: EPOCH,
    fingerprint: descriptor.fingerprint,
    indexId: descriptor.indexId,
    leaseToken: `token-${String(index)}`,
    leaseExpiresAt: new Date("2026-01-01T00:00:00.000Z"),
    appendRequestCap: CORPUS_INDEX_PROJECTION_APPEND_REQUEST_CAP_FULL,
  };
  return {
    row,
    lease,
    intent: {
      id: lease.intentId,
      family: lease.family,
      generation: lease.generation,
      entityId: lease.entityId,
      epoch: lease.epoch,
      fingerprint: lease.fingerprint,
      indexId: lease.indexId,
      status: "reserved" as const,
      leaseToken: lease.leaseToken,
    },
    state: {
      entityId: lease.entityId,
      desiredAction: "upsert" as const,
      desiredEpoch: lease.epoch,
      desiredFingerprint: lease.fingerprint,
      desiredIndexId: lease.indexId,
    },
  };
};

const batchOf = (indexes: readonly number[]) => {
  const fixtures = indexes.map(leaseOf);
  return {
    leases: fixtures.map(({ lease }) => lease),
    intents: new Map(fixtures.map(({ intent }) => [intent.id, intent])),
    states: new Map(fixtures.map(({ state }) => [state.entityId, state])),
    rows: fixtures.map(({ row }) => row),
  };
};

const outcomeOf = (
  result: ReturnType<typeof sortLeasesByReadiness>,
  entity: string,
) =>
  result.ready.some(({ lease }) => lease.entityId === entity)
    ? "ready"
    : (result.rejected.find(({ lease }) => lease.entityId === entity) ??
      panic(`No outcome for ${entity}`));

describe("sortLeasesByReadiness", () => {
  test("a panic deriving one row's input rejects that row's lease alone", () => {
    const batch = batchOf([1, 2, 3]);
    const result = sortLeasesByReadiness(batch, (row) =>
      project(
        row,
        row.documentId === entityId(2)
          ? { input: () => panic(`Act title is malformed: ${row.documentId}`) }
          : {},
      ),
    );
    expect(result.ready.map(({ lease }) => lease.entityId)).toEqual([
      entityId(1),
      entityId(3),
    ]);
    expect(result.rejected).toEqual([
      {
        lease: batch.leases[1] ?? panic("The fixture lost a lease"),
        status: "canonical_invalid",
        code: "derivation_panic",
        reason: `Act title is malformed: ${entityId(2)}`,
      },
    ]);
  });

  test("a lookup the batch lost fails the read and quarantines nothing", () => {
    const batch = batchOf([1, 2, 3]);
    const sorted = Result.try({
      try: () =>
        sortLeasesByReadiness(batch, (row) =>
          row.documentId === entityId(2)
            ? panic(
                `Corpus projection material lost identifiers: ${row.documentId}`,
              )
            : project(row),
        ),
      catch: (error: unknown) => error,
    });
    const error = sorted.isErr() ? sorted.error : undefined;
    expect(Panic.is(error) ? error.message : "").toBe(
      `Corpus projection material lost identifiers: ${entityId(2)}`,
    );
  });

  test("an error that is not a panic is not the row's to answer", () => {
    const batch = batchOf([1, 2]);
    const sorted = Result.try({
      try: () =>
        sortLeasesByReadiness(batch, (row) =>
          project(
            row,
            row.documentId === entityId(2)
              ? {
                  input: () => {
                    throw new TypeError("not a row invariant");
                  },
                }
              : {},
          ),
        ),
      catch: (error: unknown) => error,
    });
    const error = sorted.isErr() ? sorted.error : undefined;
    // The read fails as a whole: a fresh panic, not the row's own.
    expect(Panic.is(error)).toBe(true);
    expect(Panic.is(error) ? error.message : "").toBe(
      "Corpus projection derivation failed",
    );
    expect(Panic.is(error) ? error.cause : undefined).toBeInstanceOf(TypeError);
  });

  test("a row anomaly rejects only its own current lease", () => {
    const batch = batchOf([1, 2, 3]);
    const result = sortLeasesByReadiness(batch, (row) =>
      project(row, row.documentId === entityId(3) ? { anomaly: TOO_MANY } : {}),
    );
    expect(outcomeOf(result, entityId(1))).toBe("ready");
    expect(outcomeOf(result, entityId(2))).toBe("ready");
    expect(outcomeOf(result, entityId(3))).toMatchObject({
      status: "canonical_invalid",
      ...TOO_MANY,
    });
  });

  test("an erasure is decided before the row's shape", () => {
    const batch = batchOf([1, 2]);
    const result = sortLeasesByReadiness(batch, (row) =>
      row.documentId === entityId(2)
        ? project(row, {
            anomaly: TOO_MANY,
            gate: () => ({ ...inputOf(row), contentHash: null }),
            input: () => panic("An erased row's input is never derived"),
          })
        : project(row),
    );
    expect(outcomeOf(result, entityId(1))).toBe("ready");
    // Owed an erasure, not a quarantine: settlement re-derives it.
    expect(outcomeOf(result, entityId(2))).toMatchObject({
      status: "canonical_input_mismatch",
    });
  });

  test("a lease already lost or stale is judged so, whatever its row", () => {
    const batch = batchOf([1, 2]);
    const lost = batch.leases.at(0) ?? panic("The fixture lost a lease");
    const stale = batch.leases.at(1) ?? panic("The fixture lost a lease");
    const result = sortLeasesByReadiness(
      {
        ...batch,
        intents: new Map(
          [...batch.intents].map(([id, intent]) => [
            id,
            id === lost.intentId
              ? { ...intent, leaseToken: "another-token" }
              : intent,
          ]),
        ),
        states: new Map(
          [...batch.states].map(([id, state]) => [
            id,
            id === stale.entityId
              ? { ...state, desiredEpoch: EPOCH + 1n }
              : state,
          ]),
        ),
      },
      () => panic("A lost or stale lease is never derived"),
    );
    expect(result.ready).toEqual([]);
    expect(result.rejected.map(({ status }) => status)).toEqual([
      "lease_lost",
      "stale",
    ]);
  });
});

describe("groupCaseLawIdentifiersByDecision", () => {
  const caseNumber = (decisionId: string, index: number) => ({
    decisionId,
    type: "case-number" as const,
    value: `${String(index).padStart(4, "0")} Cdo 1/2020`,
  });

  test("a decision over the stored cap is invalid and the others keep theirs", () => {
    const over = entityId(1);
    const within = entityId(2);
    const { identifiersByDecision, invalid } =
      groupCaseLawIdentifiersByDecision(
        [over, within],
        [
          ...Array.from(
            { length: DECISION_IDENTIFIER_STORED_MAX_COUNT + 1 },
            (_, index) => caseNumber(over, index),
          ),
          caseNumber(within, 0),
          caseNumber(within, 1),
        ],
      );
    expect(invalid).toEqual(
      new Map([
        [
          over,
          {
            code: "identifier_count_exceeded",
            reason: `decision ${over} has more than ${String(DECISION_IDENTIFIER_STORED_MAX_COUNT)} identifiers`,
          },
        ],
      ]),
    );
    expect(identifiersByDecision.get(within)).toEqual([
      { type: "case-number", value: "0000 Cdo 1/2020" },
      { type: "case-number", value: "0001 Cdo 1/2020" },
    ]);
  });

  test("a decision exactly at the cap is whole", () => {
    const at = entityId(1);
    const { identifiersByDecision, invalid } =
      groupCaseLawIdentifiersByDecision(
        [at],
        Array.from(
          { length: DECISION_IDENTIFIER_STORED_MAX_COUNT },
          (_, index) => caseNumber(at, index),
        ),
      );
    expect(invalid.size).toBe(0);
    expect(identifiersByDecision.get(at)).toHaveLength(
      DECISION_IDENTIFIER_STORED_MAX_COUNT,
    );
  });

  test("an identifier naming a decision outside the batch fails the read", () => {
    const read = entityId(1);
    const outside = entityId(9);
    expect(() =>
      groupCaseLawIdentifiersByDecision(
        [read],
        [caseNumber(read, 0), caseNumber(outside, 0)],
      ),
    ).toThrow(`identifier for decision ${outside}, outside its batch`);
  });
});
