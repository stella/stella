import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import {
  RTF_RESIDUE_RULE_ID,
  SHARED_TEXT_RULE_BASELINE_VERSIONS,
  sharedTextRuleVersion,
  type SharedTextRuleVersionVector,
} from "@stll/case-law-ingestion-core/shared-text-rule-identity";

import {
  caseLawFailureEvidenceRetryRecords,
  caseLawIngestionFailureEvidence,
  caseLawReplayAuditEvents,
  caseLawReplayEvidenceDailyRows,
  caseLawSources,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import {
  EVIDENCE_RETRY_CLASS,
  EVIDENCE_RETRY_HOLD_REASON,
  EVIDENCE_RETRY_STATE,
} from "@/api/lib/case-law/failure-evidence-retry-values";
import { INGESTION_FAILURE_IDENTITY_KIND } from "@/api/lib/case-law/ingestion-failure-identity";
import { openGatedTestDatabase } from "@/api/tests/gated-test-database";

import {
  backfillLegacyFailureEvidenceRefusals,
  buildFailureEvidenceRetryBacklogQuery,
  MAX_FAILURE_EVIDENCE_RECORD_ATTEMPTS,
  reserveFailureEvidenceRetry,
  settleFailureEvidenceRetry,
} from "./failure-evidence-retry-store";
import type {
  FailureEvidenceClaim,
  FailureEvidenceSettlement,
} from "./failure-evidence-retry-types";
import {
  encodeIngestionFailureEvidence,
  ingestionFailureRecordIdentity,
} from "./pipeline/failure-evidence";
import {
  type IngestionFailureRow,
  writeIngestionFailureRowsTx,
} from "./pipeline/failure-evidence-persistence";
import { BACKGROUND_REPLAY_LIMITS } from "./replay-enrolment";

const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const START_AT = Date.UTC(2026, 11, 5);
const BASELINE = sharedTextRuleVersion(
  RTF_RESIDUE_RULE_ID,
  SHARED_TEXT_RULE_BASELINE_VERSIONS,
);
const ruleVersion = (version: number): SharedTextRuleVersionVector => ({
  ...SHARED_TEXT_RULE_BASELINE_VERSIONS,
  [RTF_RESIDUE_RULE_ID]: version,
});
const { maxRowAttempts, maxRowReadmissions } = BACKGROUND_REPLAY_LIMITS;
const LADDER_ATTEMPTS = maxRowAttempts * (maxRowReadmissions + 1);

type Observation = {
  recordIdentity?: string;
  payload: string;
  errorType?: string;
  retryClass?: IngestionFailureRow["evidenceRetryClass"];
  refusedVersion?: number;
  sequence?: bigint;
};

if (!databaseUrl || !enabled) {
  describe.skip("durable retained failure evidence", () => {
    test("requires an explicitly enabled Postgres database", () =>
      expect(enabled && Boolean(databaseUrl)).toBe(false));
  });
} else {
  describe("durable retained failure evidence", () => {
    const { db, cleanUp } = openGatedTestDatabase(databaseUrl);

    const fixture = async () => {
      const sourceId = createSafeId<"caseLawSource">();
      cleanUp(async () => {
        await db
          .delete(caseLawReplayAuditEvents)
          .where(eq(caseLawReplayAuditEvents.sourceId, sourceId));
        await db
          .delete(caseLawReplayEvidenceDailyRows)
          .where(eq(caseLawReplayEvidenceDailyRows.sourceId, sourceId));
        await db.delete(caseLawSources).where(eq(caseLawSources.id, sourceId));
      });
      await db.insert(caseLawSources).values({
        id: sourceId,
        adapterKey: `evidence-retry-fixture-${sourceId}`,
        name: "Retained failure retry fixture",
      });

      let now = START_AT;
      let observationOrder = 0n;
      return {
        sourceId,
        seedLegacy: async (recordIdentity: string, record: unknown) => {
          observationOrder += 1n;
          await db.insert(caseLawIngestionFailureEvidence).values({
            ...encodeIngestionFailureEvidence(record),
            sourceId,
            recordIdentity,
            sourceDocumentId: recordIdentity,
            identityKind: INGESTION_FAILURE_IDENTITY_KIND.SOURCE_DOCUMENT,
            errorType: "fixture-legacy-refusal",
            observationOrder,
            observedAt: new Date(now),
          });
        },
        observe: async ({
          recordIdentity,
          payload,
          errorType = "fixture-internal",
          retryClass = EVIDENCE_RETRY_CLASS.INTERNAL,
          refusedVersion,
          sequence = observationOrder + 1n,
        }: Observation) => {
          if (sequence > observationOrder) {
            observationOrder = sequence;
          }
          const observation = {
            ...encodeIngestionFailureEvidence({ type: "rejected", payload }),
            observationOrder: sequence,
            observedAt: new Date(now),
            sourceDocumentId: recordIdentity ?? null,
            ...(refusedVersion === undefined
              ? {}
              : ({
                  refusedTextRule: RTF_RESIDUE_RULE_ID,
                  refusedTextRuleVersion: refusedVersion,
                } as const)),
          };
          const identity =
            ingestionFailureRecordIdentity({
              sourceDocumentId: recordIdentity,
              replayEvidence: observation,
            }) ?? panic("Expected a fixture failure identity");
          const written = await db.transaction(
            async (tx) =>
              await writeIngestionFailureRowsTx(tx, [
                {
                  sourceId,
                  ...identity,
                  caseNumber: identity.recordIdentity,
                  errorType,
                  errorMessage: "Synthetic retained failure",
                  evidenceRetryClass: retryClass,
                  replayEvidence: observation,
                },
              ]),
          );
          expect(written.unwrap()).toEqual({ type: "written" });
          return observation.payloadHash;
        },
        reserve: async (versions = SHARED_TEXT_RULE_BASELINE_VERSIONS) =>
          await db.transaction(
            async (tx) =>
              await reserveFailureEvidenceRetry(tx, {
                sourceId,
                now,
                versions,
                utcDay: new Date(now).toISOString().slice(0, 10),
                budgetAvailable: true,
              }),
          ),
        census: async (versions = SHARED_TEXT_RULE_BASELINE_VERSIONS) =>
          await db.transaction(
            async (tx) =>
              await buildFailureEvidenceRetryBacklogQuery(tx, {
                sourceId,
                now,
                versions,
              }),
          ),
        settle: async (
          claim: FailureEvidenceClaim,
          settlement: FailureEvidenceSettlement,
        ) =>
          await db.transaction(
            async (tx) =>
              await settleFailureEvidenceRetry(tx, { claim, settlement, now }),
          ),
        advancePastBackoff: () => {
          now +=
            1 +
            Math.max(
              BACKGROUND_REPLAY_LIMITS.rowRetryMaxMs,
              BACKGROUND_REPLAY_LIMITS.rowReadmissionDelayMs,
            );
        },
        retained: async (recordIdentity: string) =>
          await db
            .select({
              payloadHash: caseLawIngestionFailureEvidence.payloadHash,
              classification: caseLawIngestionFailureEvidence.retryClass,
              holdReason: caseLawIngestionFailureEvidence.retryHoldReason,
              attempts: caseLawIngestionFailureEvidence.retryAttempts,
              readmissions: caseLawIngestionFailureEvidence.retryReadmissions,
              retryState: caseLawIngestionFailureEvidence.retryState,
              rule: caseLawIngestionFailureEvidence.refusedTextRule,
              version: caseLawIngestionFailureEvidence.refusedTextRuleVersion,
              checkedAt: caseLawIngestionFailureEvidence.legacyRefusalCheckedAt,
            })
            .from(caseLawIngestionFailureEvidence)
            .where(
              and(
                eq(caseLawIngestionFailureEvidence.sourceId, sourceId),
                eq(
                  caseLawIngestionFailureEvidence.recordIdentity,
                  recordIdentity,
                ),
              ),
            ),
      };
    };

    test("a rule refusal resumes once per version while ambiguous and incomplete inputs stay parked", async () => {
      const { observe, reserve, settle, retained } = await fixture();
      const permanent = "rule-refusal-fixture";
      const ambiguous = "ambiguous-input-fixture";
      const incomplete = "incomplete-input-fixture";
      await observe({
        recordIdentity: permanent,
        payload: "rejected input",
        refusedVersion: BASELINE,
      });
      await observe({
        recordIdentity: ambiguous,
        payload: "unclassified input",
        retryClass: EVIDENCE_RETRY_CLASS.UNCLASSIFIED,
      });
      for (const retryClass of [
        EVIDENCE_RETRY_CLASS.INTERNAL,
        EVIDENCE_RETRY_CLASS.TRANSIENT,
      ]) {
        const recordIdentity = `${retryClass}-failure-fixture`;
        await observe({
          recordIdentity,
          payload: "retryable parser input",
          retryClass,
        });
        const automatic = await reserve();
        if (automatic.type !== "reserved") {
          panic("Expected the classified failure to be admitted at baseline");
        }
        expect(automatic.claim).toMatchObject({
          recordIdentity,
          retryClass,
          targetRuleVersion: null,
        });
        expect(await settle(automatic.claim, { type: "applied" })).toBe(
          "applied",
        );
      }
      expect(await reserve()).toEqual({ type: "empty" });

      for (const version of [BASELINE + 1, BASELINE + 2]) {
        const selected = await reserve(ruleVersion(version));
        if (selected.type !== "reserved") {
          panic(
            `Expected the older refusal to be admitted for rule version ${String(version)}`,
          );
        }
        expect(selected.claim).toMatchObject({
          recordIdentity: permanent,
          targetRuleVersion: version,
          attempt: 1,
        });
        expect(
          await settle(selected.claim, {
            type: "held",
            reason: EVIDENCE_RETRY_HOLD_REASON.PERMANENT_REFUSAL,
            refusal: { ruleId: RTF_RESIDUE_RULE_ID, version },
          }),
        ).toBe("blocked");
        if (version === BASELINE + 1) {
          await observe({
            recordIdentity: incomplete,
            payload: "incomplete retained input",
            refusedVersion: BASELINE,
          });
          const missing = await reserve(ruleVersion(version));
          if (missing.type !== "reserved") {
            panic(
              "Expected the incomplete input to reach retained-input validation",
            );
          }
          expect(missing.claim.recordIdentity).toBe(incomplete);
          expect(
            await settle(missing.claim, {
              type: "held",
              reason: EVIDENCE_RETRY_HOLD_REASON.MISSING_INPUT,
            }),
          ).toBe("blocked");
        }
        expect(await reserve(ruleVersion(version))).toEqual({ type: "empty" });
      }
      expect(await retained(permanent)).toEqual([
        expect.objectContaining({
          rule: RTF_RESIDUE_RULE_ID,
          version: BASELINE + 2,
          holdReason: EVIDENCE_RETRY_HOLD_REASON.PERMANENT_REFUSAL,
        }),
      ]);
      expect(await retained(ambiguous)).toEqual([
        expect.objectContaining({
          rule: null,
          classification: EVIDENCE_RETRY_CLASS.UNCLASSIFIED,
        }),
      ]);
      expect(await retained(incomplete)).toEqual([
        expect.objectContaining({
          version: BASELINE,
          holdReason: EVIDENCE_RETRY_HOLD_REASON.MISSING_INPUT,
        }),
      ]);
    });

    test("legacy refusal classification checks one source row per pass and releases only typed evidence", async () => {
      const { sourceId, seedLegacy, reserve, settle, retained, census } =
        await fixture();
      const other = await fixture();
      const typed = "classified-legacy-fixture";
      const ambiguous = "ambiguous-legacy-fixture";
      const typedRefusal = {
        type: "decision",
        decision: {
          plainTextOutcome: {
            type: "item_build_failed",
            error: { reason: "rtf-syntax" },
          },
        },
      };
      await seedLegacy(typed, typedRefusal);
      await seedLegacy(ambiguous, {
        type: "rejected",
        errorType: "rtf-syntax",
        message: "Free-form text mentioning rtf-syntax",
      });
      await other.seedLegacy(typed, typedRefusal);

      const advanced = ruleVersion(BASELINE + 1);
      expect(await reserve(advanced)).toEqual({ type: "empty" });
      expect(await census(advanced)).toEqual([
        expect.objectContaining({
          retryClass: EVIDENCE_RETRY_CLASS.UNCLASSIFIED,
          count: 2,
          dueCount: 0,
          legacyUncheckedCount: 2,
        }),
      ]);
      const batch = async () =>
        await db.transaction(
          async (tx) =>
            await backfillLegacyFailureEvidenceRefusals(tx, {
              sourceId,
              now: START_AT,
            }),
        );
      const first = await batch();
      const second = await batch();
      expect(first.checked).toBe(1);
      expect(second.checked).toBe(1);
      expect(first.classified + second.classified).toBe(1);
      expect(await batch()).toEqual({ checked: 0, classified: 0 });
      expect(await retained(typed)).toEqual([
        expect.objectContaining({
          rule: RTF_RESIDUE_RULE_ID,
          checkedAt: new Date(START_AT),
        }),
      ]);
      expect(await retained(ambiguous)).toEqual([
        expect.objectContaining({
          rule: null,
          classification: EVIDENCE_RETRY_CLASS.UNCLASSIFIED,
          checkedAt: new Date(START_AT),
        }),
      ]);
      expect(await other.retained(typed)).toEqual([
        expect.objectContaining({ rule: null, checkedAt: null }),
      ]);
      expect(await census(advanced)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            retryClass: EVIDENCE_RETRY_CLASS.UNCLASSIFIED,
            count: 1,
            dueCount: 0,
            legacyUncheckedCount: 0,
          }),
          expect.objectContaining({
            retryClass: EVIDENCE_RETRY_CLASS.PERMANENT,
            count: 1,
            dueCount: 1,
            legacyUncheckedCount: 0,
          }),
        ]),
      );

      expect(await reserve()).toEqual({ type: "empty" });
      const released = await reserve(advanced);
      if (released.type !== "reserved") {
        panic(
          "Expected the classified legacy refusal after advancing its rule",
        );
      }
      expect(released.claim).toMatchObject({
        recordIdentity: typed,
        targetRuleVersion: BASELINE + 1,
      });
      expect(await settle(released.claim, { type: "applied" })).toBe("applied");
      expect(await reserve(advanced)).toEqual({ type: "empty" });
    });

    test("a record exhausts its ladder and a re-observation of the same payload cannot reopen it", async () => {
      const { observe, reserve, settle, advancePastBackoff, retained } =
        await fixture();
      const recordIdentity = "exhausted-record-fixture";
      const payload = "unchanged retained input";
      await observe({ recordIdentity, payload });
      for (let index = 0; index < LADDER_ATTEMPTS; index++) {
        const selected = await reserve();
        if (selected.type !== "reserved") {
          panic(`Expected retry ${String(index + 1)} before ladder exhaustion`);
        }
        expect(selected.claim).toMatchObject({
          recordIdentity,
          attempt: (index % maxRowAttempts) + 1,
          readmissions: Math.floor(index / maxRowAttempts),
        });
        await settle(selected.claim, { type: "retry" });
        expect(await reserve()).toEqual({ type: "empty" });
        advancePastBackoff();
      }
      const exhausted = {
        retryState: EVIDENCE_RETRY_STATE.HELD,
        holdReason: EVIDENCE_RETRY_HOLD_REASON.EXHAUSTED,
        attempts: maxRowAttempts,
        readmissions: maxRowReadmissions,
      };
      expect(await retained(recordIdentity)).toEqual([
        expect.objectContaining(exhausted),
      ]);
      expect(await reserve()).toEqual({ type: "empty" });
      await observe({
        recordIdentity,
        payload,
        errorType: "fixture-new-diagnostic",
      });
      expect(await reserve()).toEqual({ type: "empty" });
      expect(await retained(recordIdentity)).toEqual([
        expect.objectContaining(exhausted),
        expect.objectContaining(exhausted),
      ]);
    });

    test("captured-only input and stale alternate observations remain held without replacing the current claim", async () => {
      const { observe, reserve, settle, retained } = await fixture();
      const recordIdentity = "ordered-observation-fixture";
      const currentHash = await observe({
        recordIdentity,
        payload: "newest synthetic input",
        sequence: 2n,
      });
      const current = await reserve();
      if (current.type !== "reserved") {
        panic("Expected the newest publisher observation to be claimed");
      }
      expect(current.claim).toMatchObject({
        recordIdentity,
        observationOrder: 2n,
        payloadHash: currentHash,
      });

      const staleHash = await observe({
        recordIdentity,
        payload: "older synthetic input",
        sequence: 1n,
        errorType: "fixture-stale-diagnostic",
      });
      const capturedHash = await observe({
        payload: "synthetic input without a publisher identity",
      });
      expect(await retained(recordIdentity)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            payloadHash: currentHash,
            retryState: EVIDENCE_RETRY_STATE.RESERVED,
          }),
          expect.objectContaining({
            payloadHash: staleHash,
            retryState: EVIDENCE_RETRY_STATE.HELD,
            holdReason: EVIDENCE_RETRY_HOLD_REASON.SUPERSEDED,
          }),
        ]),
      );
      expect(await retained(`input:${capturedHash}`)).toEqual([
        expect.objectContaining({
          retryState: EVIDENCE_RETRY_STATE.HELD,
          holdReason: EVIDENCE_RETRY_HOLD_REASON.UNSUPPORTED_SOURCE,
        }),
      ]);
      expect(await settle(current.claim, { type: "applied" })).toBe("applied");
      expect(await reserve()).toEqual({ type: "empty" });
    });

    test("alternating error types and payloads share the same bounded record budget", async () => {
      const {
        sourceId,
        observe,
        reserve,
        settle,
        advancePastBackoff,
        retained,
        census,
      } = await fixture();
      const recordIdentity = "alternating-record-fixture";
      const firstPayload = "first synthetic input";
      const secondPayload = "second synthetic input";
      expect(MAX_FAILURE_EVIDENCE_RECORD_ATTEMPTS).toBe(2 * LADDER_ATTEMPTS);
      for (
        let index = 0;
        index < MAX_FAILURE_EVIDENCE_RECORD_ATTEMPTS;
        index++
      ) {
        const secondLadder = index >= LADDER_ATTEMPTS;
        const payload =
          secondLadder && (index - LADDER_ATTEMPTS) % 2 === 0
            ? secondPayload
            : firstPayload;
        const errorType =
          index % 2 === 0
            ? "fixture-first-diagnostic"
            : "fixture-second-diagnostic";
        const payloadHash = await observe({
          recordIdentity,
          payload,
          errorType,
        });
        const selected = await reserve();
        if (selected.type !== "reserved") {
          panic(
            `Expected a reservation for attempt ${String(index + 1)} of the record budget`,
          );
        }
        expect(selected.claim).toMatchObject({
          recordIdentity,
          payloadHash,
          errorType,
          attempt: (index % maxRowAttempts) + 1,
          readmissions: Math.floor((index % LADDER_ATTEMPTS) / maxRowAttempts),
        });
        await settle(selected.claim, { type: "retry" });
        advancePastBackoff();
      }
      await observe({
        recordIdentity,
        payload: "third synthetic input",
        errorType: "fixture-third-diagnostic",
      });
      expect(await reserve()).toEqual({ type: "empty" });
      expect(await retained(recordIdentity)).toContainEqual(
        expect.objectContaining({
          retryState: EVIDENCE_RETRY_STATE.HELD,
          holdReason: EVIDENCE_RETRY_HOLD_REASON.EXHAUSTED,
        }),
      );
      expect(await census()).toContainEqual(
        expect.objectContaining({
          retryState: EVIDENCE_RETRY_STATE.HELD,
          holdReason: EVIDENCE_RETRY_HOLD_REASON.EXHAUSTED,
          dueCount: 0,
        }),
      );
      expect(
        await db
          .select({
            attempts: caseLawFailureEvidenceRetryRecords.totalAttempts,
            resets: caseLawFailureEvidenceRetryRecords.payloadResets,
            holdReason: caseLawFailureEvidenceRetryRecords.holdReason,
          })
          .from(caseLawFailureEvidenceRetryRecords)
          .where(eq(caseLawFailureEvidenceRetryRecords.sourceId, sourceId)),
      ).toEqual([
        {
          attempts: MAX_FAILURE_EVIDENCE_RECORD_ATTEMPTS,
          resets: 1,
          holdReason: "exhausted",
        },
      ]);
    });
  });
}
