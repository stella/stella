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
import { BACKGROUND_REPLAY_LIMITS } from "@/api/lib/case-law/replay-policy";
import { openGatedTestDatabase } from "@/api/tests/gated-test-database";

import {
  backfillLegacyFailureEvidenceRefusals,
  buildFailureEvidenceRetryBacklogQuery,
  MAX_FAILURE_EVIDENCE_RECORD_ATTEMPTS,
  pickUpFailureEvidenceRetry,
  reserveFailureEvidenceRetry,
  settleFailureEvidenceRetry,
} from "./failure-evidence-retry-store";
import type {
  FailureEvidenceClaim,
  FailureEvidenceDispatchStop,
  FailureEvidenceReservation,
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
      const charge = async (versions = SHARED_TEXT_RULE_BASELINE_VERSIONS) =>
        await db.transaction(
          async (tx) =>
            await reserveFailureEvidenceRetry(tx, {
              sourceId,
              now,
              versions,
              utcDay: new Date(now).toISOString().slice(0, 10),
              budgetAvailable: true,
            }),
        );
      const pickUp = async (
        reservation: FailureEvidenceReservation,
        versions = SHARED_TEXT_RULE_BASELINE_VERSIONS,
        beforeDispatch: () => Promise<FailureEvidenceDispatchStop | null> = async () =>
          null,
      ) =>
        await db.transaction(
          async (tx) =>
            await pickUpFailureEvidenceRetry(tx, {
              reservation,
              versions,
              now: () => now,
              beforeDispatch,
            }),
        );
      return {
        sourceId,
        seedLegacy: async (recordIdentity: string, record: unknown) => {
          observationOrder += 1n;
          const capture = encodeIngestionFailureEvidence(record);
          await db.insert(caseLawIngestionFailureEvidence).values({
            ...capture,
            sourceId,
            recordIdentity,
            sourceDocumentId: recordIdentity,
            identityKind: INGESTION_FAILURE_IDENTITY_KIND.SOURCE_DOCUMENT,
            errorType: "fixture-legacy-refusal",
            observationOrder,
            observedAt: new Date(now),
          });
          return capture.payloadHash;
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
        charge,
        pickUp,
        reserve: async (versions = SHARED_TEXT_RULE_BASELINE_VERSIONS) => {
          const reserved = await charge(versions);
          if (reserved.type !== "reserved") {
            return reserved;
          }
          const pickedUp = await pickUp(reserved.reservation, versions);
          return pickedUp.type === "ready"
            ? ({ type: "reserved", claim: pickedUp.claim } as const)
            : pickedUp;
        },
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
          return now;
        },
        retained: async (recordIdentity: string) =>
          await db
            .select({
              payloadHash: caseLawIngestionFailureEvidence.payloadHash,
              classification: caseLawIngestionFailureEvidence.retryClass,
              holdReason: caseLawIngestionFailureEvidence.retryHoldReason,
              attempts: caseLawIngestionFailureEvidence.retryAttempts,
              readmissions: caseLawIngestionFailureEvidence.retryReadmissions,
              retryAt: caseLawIngestionFailureEvidence.retryAt,
              retryRuleVersion:
                caseLawIngestionFailureEvidence.retryRuleVersion,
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

    test("a new failure can retry after its active input was applied and removed", async () => {
      const { observe, reserve, settle, retained } = await fixture();
      const recordIdentity = "reobserved-fixture";
      await observe({ recordIdentity, payload: "earlier input" });
      const payload = "current input";
      const payloadHash = await observe({ recordIdentity, payload });
      const winner = await reserve();
      if (winner.type !== "reserved") {
        panic("Expected the active input to be reserved");
      }
      expect(winner.claim.payloadHash).toBe(payloadHash);
      expect(await settle(winner.claim, { type: "applied" })).toBe("applied");
      expect(await retained(recordIdentity)).toEqual([
        expect.objectContaining({
          holdReason: EVIDENCE_RETRY_HOLD_REASON.SUPERSEDED,
        }),
      ]);
      await observe({ recordIdentity, payload });
      const reobserved = await reserve();
      expect(reobserved).toMatchObject({
        type: "reserved",
        claim: { recordIdentity, payloadHash },
      });
    });

    test("an internal failure releases the prior refusal hold and carries its spent attempt", async () => {
      const { observe, reserve, settle } = await fixture();
      const recordIdentity = "changed-refusal-fixture";
      const payload = "unchanged input";
      const payloadHash = await observe({
        recordIdentity,
        payload,
        refusedVersion: BASELINE,
      });
      const version = BASELINE + 1;
      const refused = await reserve(ruleVersion(version));
      if (refused.type !== "reserved") {
        panic("Expected a retry at the new rule version");
      }
      expect(
        await settle(refused.claim, {
          type: "held",
          reason: EVIDENCE_RETRY_HOLD_REASON.PERMANENT_REFUSAL,
          refusal: { ruleId: RTF_RESIDUE_RULE_ID, version },
        }),
      ).toBe("blocked");
      await observe({ recordIdentity, payload });
      expect(await reserve()).toMatchObject({
        type: "reserved",
        claim: {
          recordIdentity,
          payloadHash,
          retryClass: EVIDENCE_RETRY_CLASS.INTERNAL,
          targetRuleVersion: null,
          attempt: 2,
        },
      });
    });

    test("a charged reservation spends no attempt until pickup dispatches it", async () => {
      const { sourceId, charge, pickUp, observe, retained } = await fixture();
      const recordIdentity = "predispatch-receipt-fixture";
      await observe({ recordIdentity, payload: "retained input for dispatch" });
      const admitted = await charge();
      if (admitted.type !== "reserved") {
        panic("Expected the dispatch candidate to be charged");
      }
      expect(
        await pickUp(
          admitted.reservation,
          SHARED_TEXT_RULE_BASELINE_VERSIONS,
          async () => "time-limit",
        ),
      ).toEqual({ type: "stopped", status: "time-limit" });
      expect(await retained(recordIdentity)).toEqual([
        expect.objectContaining({
          retryState: EVIDENCE_RETRY_STATE.PENDING,
          attempts: 0,
        }),
      ]);
      expect(
        (
          await db
            .select({
              attempts: caseLawFailureEvidenceRetryRecords.totalAttempts,
            })
            .from(caseLawFailureEvidenceRetryRecords)
            .where(eq(caseLawFailureEvidenceRetryRecords.sourceId, sourceId))
        ).at(0)?.attempts,
      ).toBe(0);
      expect(await charge()).toEqual(admitted);
      expect(await pickUp(admitted.reservation)).toMatchObject({
        type: "ready",
        claim: { attempt: 1 },
      });
      expect(await pickUp(admitted.reservation)).toEqual({ type: "empty" });
      expect(
        await db
          .select({ id: caseLawReplayEvidenceDailyRows.claimId })
          .from(caseLawReplayEvidenceDailyRows)
          .where(eq(caseLawReplayEvidenceDailyRows.sourceId, sourceId)),
      ).toEqual([{ id: admitted.reservation.claimId }]);
    });

    test("a slow pre-dispatch check does not shorten the pickup recovery delay", async () => {
      const { charge, pickUp, observe, retained, advancePastBackoff } =
        await fixture();
      const recordIdentity = "slow-pickup-fixture";
      await observe({
        recordIdentity,
        payload: "retained input waiting to dispatch",
      });
      const admitted = await charge();
      if (admitted.type !== "reserved") {
        panic("Expected the dispatch candidate to be charged");
      }
      let dispatchedAt = START_AT;
      const ready = await pickUp(
        admitted.reservation,
        SHARED_TEXT_RULE_BASELINE_VERSIONS,
        async () => {
          dispatchedAt = advancePastBackoff();
          return null;
        },
      );
      expect(ready).toMatchObject({ type: "ready", claim: { attempt: 1 } });
      expect(await retained(recordIdentity)).toEqual([
        expect.objectContaining({
          retryAt: new Date(
            dispatchedAt + BACKGROUND_REPLAY_LIMITS.rowRetryBaseMs,
          ),
        }),
      ]);
      expect(await charge()).toEqual({ type: "empty" });
    });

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

    test("an unnamed permanent refusal does not inherit the previous rule target", async () => {
      const { observe, reserve, settle, retained } = await fixture();
      const recordIdentity = "unnamed-permanent-refusal-fixture";
      await observe({
        recordIdentity,
        payload: "typed earlier refusal",
        refusedVersion: BASELINE,
      });
      const first = await reserve(ruleVersion(BASELINE + 1));
      if (first.type !== "reserved") {
        panic("Expected the typed baseline refusal to dispatch");
      }
      expect(
        await settle(first.claim, {
          type: "held",
          reason: EVIDENCE_RETRY_HOLD_REASON.PERMANENT_REFUSAL,
        }),
      ).toBe("blocked");
      expect(await retained(recordIdentity)).toEqual([
        expect.objectContaining({
          rule: null,
          version: null,
          holdReason: EVIDENCE_RETRY_HOLD_REASON.PERMANENT_REFUSAL,
        }),
      ]);
      expect(await reserve(ruleVersion(BASELINE + 2))).toEqual({
        type: "empty",
      });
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

    test("legacy retries charge and count only the latest observation before a ledger exists", async () => {
      const { sourceId, seedLegacy, census, reserve } = await fixture();
      const recordIdentity = "multiple-legacy-observations-fixture";
      const typedRefusal = (sourceRaw: string) => ({
        type: "decision",
        decision: {
          sourceRaw,
          plainTextOutcome: {
            type: "item_build_failed",
            error: { reason: "rtf-syntax" },
          },
        },
      });
      await seedLegacy(recordIdentity, typedRefusal("older bytes"));
      const newestHash = await seedLegacy(
        recordIdentity,
        typedRefusal("newer bytes"),
      );
      for (let index = 0; index < 2; index += 1) {
        // db-await-in-loop: one stored legacy observation is classified per pass
        const classified = await db.transaction(
          async (tx) =>
            await backfillLegacyFailureEvidenceRefusals(tx, {
              sourceId,
              now: START_AT,
            }),
        );
        expect(classified).toEqual({ checked: 1, classified: 1 });
      }
      const advanced = ruleVersion(BASELINE + 1);
      expect(await census(advanced)).toContainEqual(
        expect.objectContaining({ count: 2, dueCount: 1 }),
      );
      const newest = await reserve(advanced);
      if (newest.type !== "reserved") {
        panic("Expected the current legacy observation to dispatch");
      }
      expect(newest.claim).toMatchObject({
        observationOrder: 2n,
        payloadHash: newestHash,
      });
      expect(
        await db
          .select({ id: caseLawReplayEvidenceDailyRows.claimId })
          .from(caseLawReplayEvidenceDailyRows)
          .where(eq(caseLawReplayEvidenceDailyRows.sourceId, sourceId)),
      ).toEqual([{ id: newest.claim.claimId }]);
    });

    test("oversized legacy evidence is blocked while an existing terminal hold is preserved", async () => {
      const { sourceId, seedLegacy, retained, census } = await fixture();
      const active = "active-oversized-legacy-fixture";
      const terminal = "held-oversized-legacy-fixture";
      await seedLegacy(active, {
        type: "rejected",
        payload: "oversized legacy input",
      });
      await seedLegacy(terminal, {
        type: "rejected",
        payload: "held legacy input",
      });
      await db
        .update(caseLawIngestionFailureEvidence)
        .set({
          retryState: EVIDENCE_RETRY_STATE.HELD,
          retryHoldReason: EVIDENCE_RETRY_HOLD_REASON.EXHAUSTED,
        })
        .where(
          and(
            eq(caseLawIngestionFailureEvidence.sourceId, sourceId),
            eq(caseLawIngestionFailureEvidence.recordIdentity, terminal),
          ),
        );
      const backfill = async () =>
        await db.transaction(
          async (tx) =>
            await backfillLegacyFailureEvidenceRefusals(tx, {
              sourceId,
              now: START_AT,
              maxPayloadBytes: 16,
            }),
        );
      expect(await backfill()).toEqual({ checked: 1, classified: 0 });
      expect(await backfill()).toEqual({ checked: 1, classified: 0 });
      expect(await retained(active)).toEqual([
        expect.objectContaining({
          classification: EVIDENCE_RETRY_CLASS.UNCLASSIFIED,
          retryState: EVIDENCE_RETRY_STATE.HELD,
          holdReason: EVIDENCE_RETRY_HOLD_REASON.INVALID_EVIDENCE,
          checkedAt: new Date(START_AT),
        }),
      ]);
      expect(await retained(terminal)).toEqual([
        expect.objectContaining({
          retryState: EVIDENCE_RETRY_STATE.HELD,
          holdReason: EVIDENCE_RETRY_HOLD_REASON.EXHAUSTED,
          checkedAt: new Date(START_AT),
        }),
      ]);
      expect(await census()).toContainEqual(
        expect.objectContaining({
          holdReason: EVIDENCE_RETRY_HOLD_REASON.INVALID_EVIDENCE,
          dueCount: 0,
          legacyUncheckedCount: 0,
        }),
      );
    });

    test("changed bytes can use the remaining ladder after the payload reset was spent", async () => {
      const { observe, reserve, settle, retained } = await fixture();
      const recordIdentity = "remaining-retry-ladder-fixture";
      for (const payload of ["original input", "first replacement input"]) {
        // db-await-in-loop: settle each observed input before the next arrives
        await observe({ recordIdentity, payload });
        // db-await-in-loop: each input must go through its own charged pickup
        const selected = await reserve();
        if (selected.type !== "reserved") {
          panic("Expected the retained input to dispatch");
        }
        expect(selected.claim.attempt).toBe(1);
        // db-await-in-loop: establish an input-specific hold before it is replaced
        await settle(selected.claim, {
          type: "held",
          reason: EVIDENCE_RETRY_HOLD_REASON.INVALID_EVIDENCE,
        });
      }
      const replacementHash = await observe({
        recordIdentity,
        payload: "second replacement input",
      });
      expect(await retained(recordIdentity)).toContainEqual(
        expect.objectContaining({
          payloadHash: replacementHash,
          retryState: EVIDENCE_RETRY_STATE.PENDING,
          holdReason: null,
          attempts: 1,
          readmissions: 0,
        }),
      );
      expect(await reserve()).toMatchObject({
        type: "reserved",
        claim: { payloadHash: replacementHash, attempt: 2, readmissions: 0 },
      });
    });

    test("replacing bytes and changing a diagnostic keep the already-used rule ladder", async () => {
      const { observe, reserve, settle, retained } = await fixture();
      const recordIdentity = "retained-rule-ladder-fixture";
      const installed = BASELINE + 1;
      const versions = ruleVersion(installed);
      for (const [payload, refusedVersion, errorType, attempt] of [
        ["original typed input", BASELINE, "fixture-rule-refusal", 1],
        [
          "replacement with its paid reset",
          BASELINE,
          "fixture-rule-refusal",
          1,
        ],
        [
          "replacement using the existing ladder",
          BASELINE,
          "fixture-rule-refusal",
          2,
        ],
        [
          "replacement reporting an internal failure",
          undefined,
          "fixture-internal",
          3,
        ],
        [
          "replacement reporting the same rule again",
          BASELINE,
          "fixture-rule-refusal",
          4,
        ],
      ] as const) {
        // db-await-in-loop: each input must replace the preceding held observation
        const payloadHash = await observe({
          recordIdentity,
          payload,
          errorType,
          ...(refusedVersion === undefined ? {} : { refusedVersion }),
        });
        if (attempt > 1) {
          // db-await-in-loop: inspect the stored target before pickup can change it
          expect(await retained(recordIdentity)).toContainEqual(
            expect.objectContaining({
              payloadHash,
              retryState: EVIDENCE_RETRY_STATE.PENDING,
              retryRuleVersion: installed,
              holdReason: null,
              attempts: attempt - 1,
              readmissions: 0,
            }),
          );
        }
        // db-await-in-loop: exercise the exact claim created for each observation
        const picked = await reserve(versions);
        if (picked.type !== "reserved") {
          panic("Expected the retained input to continue its retry ladder");
        }
        expect(picked.claim).toMatchObject({
          payloadHash,
          targetRuleVersion: refusedVersion === undefined ? null : installed,
          retryRuleVersion: installed,
          attempt,
          readmissions: 0,
        });
        // db-await-in-loop: a content-specific hold must not stick to replacement bytes
        expect(
          await settle(picked.claim, {
            type: "held",
            reason: EVIDENCE_RETRY_HOLD_REASON.INVALID_EVIDENCE,
          }),
        ).toBe("blocked");
      }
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

    test.each(["permanent refusal", "crash"] as const)(
      "the final attempt ends at the record cap after %s",
      async (ending) => {
        const {
          sourceId,
          observe,
          reserve,
          settle,
          census,
          advancePastBackoff,
          retained,
        } = await fixture();
        const recordIdentity = "final-retained-attempt-fixture";
        await observe({
          recordIdentity,
          payload: "retained input on its final attempt",
          refusedVersion: BASELINE,
        });
        await db
          .update(caseLawFailureEvidenceRetryRecords)
          .set({ totalAttempts: MAX_FAILURE_EVIDENCE_RECORD_ATTEMPTS - 1 })
          .where(eq(caseLawFailureEvidenceRetryRecords.sourceId, sourceId));
        const newer = BASELINE + 1;
        const last = await reserve(ruleVersion(newer));
        if (last.type !== "reserved") {
          panic("Expected the remaining record attempt to dispatch");
        }
        if (ending === "permanent refusal") {
          expect(
            await settle(last.claim, {
              type: "held",
              reason: EVIDENCE_RETRY_HOLD_REASON.PERMANENT_REFUSAL,
              refusal: { ruleId: RTF_RESIDUE_RULE_ID, version: newer },
            }),
          ).toBe("retry-exhausted");
          expect(await retained(recordIdentity)).toContainEqual(
            expect.objectContaining({ version: newer }),
          );
        } else {
          advancePastBackoff();
          expect(await reserve(ruleVersion(newer))).toEqual({
            type: "held",
            outcome: "retry-exhausted",
          });
        }
        const next = ruleVersion(newer + 1);
        expect(await reserve(next)).toEqual({ type: "empty" });
        expect(await census(next)).toContainEqual(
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
            })
            .from(caseLawFailureEvidenceRetryRecords)
            .where(eq(caseLawFailureEvidenceRetryRecords.sourceId, sourceId)),
        ).toEqual([{ attempts: MAX_FAILURE_EVIDENCE_RECORD_ATTEMPTS }]);
      },
    );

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
        refusedVersion: BASELINE,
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
      const bumped = ruleVersion(BASELINE + 1);
      type CensusRow = Awaited<ReturnType<typeof census>>[number];
      const exhaustedRefusal = {
        retryClass: EVIDENCE_RETRY_CLASS.PERMANENT,
        retryState: EVIDENCE_RETRY_STATE.HELD,
        holdReason: EVIDENCE_RETRY_HOLD_REASON.EXHAUSTED,
        dueCount: 0,
      } satisfies Partial<CensusRow>;
      expect(await census(bumped)).toContainEqual(
        expect.objectContaining(exhaustedRefusal),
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
      const uncappedIdentity = "another-rule-refusal-fixture";
      await observe({
        recordIdentity: uncappedIdentity,
        payload: "another typed refusal",
        refusedVersion: BASELINE,
      });
      expect(await reserve(bumped)).toMatchObject({
        type: "reserved",
        claim: {
          recordIdentity: uncappedIdentity,
          targetRuleVersion: BASELINE + 1,
        },
      });
    });
  });
}
