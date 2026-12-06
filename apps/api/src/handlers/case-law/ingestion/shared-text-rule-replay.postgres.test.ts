import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  RTF_RESIDUE_RULE_ID,
  SHARED_TEXT_RULE_BASELINE_VERSIONS,
  sharedTextRuleEpoch,
  sharedTextRuleVersion,
  type SharedTextRuleVersionVector,
} from "@stll/case-law-ingestion-core/shared-text-rule-identity";

import {
  caseLawDecisions,
  caseLawIngestionFailureEvidence,
  caseLawReplayAuditEvents,
  caseLawSources,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { INGESTION_FAILURE_IDENTITY_KIND } from "@/api/lib/case-law/ingestion-failure-identity";
import { openGatedTestDatabase } from "@/api/tests/gated-test-database";

import { encodeIngestionFailureEvidence } from "./pipeline/failure-evidence";
import {
  advanceStoredSharedTextRuleMetadata,
  buildSharedTextRuleBacklogQuery,
  olderSharedTextRule,
} from "./shared-text-rule-replay";

const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const baseline = sharedTextRuleVersion(RTF_RESIDUE_RULE_ID, null);
const target = { [RTF_RESIDUE_RULE_ID]: baseline + 1 };

if (!databaseUrl || !enabled) {
  describe.skip("shared rule candidate selection (Postgres)", () => {
    test("requires an opted-in Postgres service", () =>
      expect(enabled && Boolean(databaseUrl)).toBe(false));
  });
} else {
  describe("shared rule candidate selection (Postgres)", () => {
    const { db, cleanUp } = openGatedTestDatabase(databaseUrl);

    test("a bump replays only candidate rows of the registered consumer", async () => {
      const consumerKey = ADAPTER_KEYS.AT_BKS;
      const proposedConsumer = createSafeId<"caseLawSource">();
      const nonconsumerA = createSafeId<"caseLawSource">();
      const nonconsumerB = createSafeId<"caseLawSource">();
      const sourceIds = [proposedConsumer, nonconsumerA, nonconsumerB];
      await db
        .insert(caseLawSources)
        .values([
          {
            id: proposedConsumer,
            adapterKey: consumerKey,
            name: "Rule consumer fixture",
          },
          {
            id: nonconsumerA,
            adapterKey: `rule-replay-a-${nonconsumerA}`,
            name: "Rule fixture A",
          },
          {
            id: nonconsumerB,
            adapterKey: `rule-replay-b-${nonconsumerB}`,
            name: "Rule fixture B",
          },
        ])
        .onConflictDoNothing({ target: caseLawSources.adapterKey });
      const consumer =
        (
          await db
            .select({ id: caseLawSources.id })
            .from(caseLawSources)
            .where(eq(caseLawSources.adapterKey, consumerKey))
        ).at(0)?.id ?? panic("Missing rule consumer fixture");
      const freshId = () => createSafeId<"caseLawDecision">();
      const fulltext = freshId();
      const metadata = freshId();
      const inline = freshId();
      const captured = freshId();
      const refusal = freshId();
      const unknown = freshId();
      const cleanInline = freshId();
      const cleanCaptured = freshId();
      const anonymous = freshId();
      const namedControl = freshId();
      const unrelatedA = freshId();
      const unrelatedB = freshId();
      const decisions = [
        fulltext,
        metadata,
        inline,
        captured,
        refusal,
        unknown,
        cleanInline,
        cleanCaptured,
        anonymous,
        namedControl,
        unrelatedA,
        unrelatedB,
      ];
      const document = "shared-rule-refusal-fixture";
      const orphan = "shared-rule-anonymous-fixture";
      cleanUp(async () => {
        await db
          .delete(caseLawReplayAuditEvents)
          .where(inArray(caseLawReplayAuditEvents.resourceId, decisions));
        await db
          .delete(caseLawIngestionFailureEvidence)
          .where(
            and(
              eq(caseLawIngestionFailureEvidence.sourceId, consumer),
              inArray(caseLawIngestionFailureEvidence.recordIdentity, [
                document,
                orphan,
              ]),
            ),
          );
        await db
          .delete(caseLawDecisions)
          .where(inArray(caseLawDecisions.id, decisions));
        await db
          .delete(caseLawSources)
          .where(inArray(caseLawSources.id, sourceIds));
      });

      const base = {
        caseNumber: "Rule fixture",
        court: "Fixture court",
        country: "CZE",
        language: "cs",
        sourceId: consumer,
        sourceRawS3Key: "test-retained-input",
        sourceRaw: "Clean retained input",
        fulltext: "Clean body",
      };
      await db.insert(caseLawDecisions).values([
        { ...base, id: fulltext, fulltext: String.raw`Retained \marker` },
        { ...base, id: metadata, metadata: { summary: "Retained {marker}" } },
        { ...base, id: inline, sourceRaw: "<!-- {marker} -->Clean body" },
        {
          ...base,
          id: captured,
          sourceRaw: null,
          sharedTextRuleEvidence: { [RTF_RESIDUE_RULE_ID]: "present" },
        },
        {
          ...base,
          id: refusal,
          sourceDocumentId: document,
          sourceRaw: "Clean retained input",
        },
        { ...base, id: unknown, sourceRaw: null, sourceRawS3Key: null },
        { ...base, id: cleanInline, sourceRaw: "Clean retained input" },
        {
          ...base,
          id: cleanCaptured,
          sourceRaw: null,
          sharedTextRuleEvidence: { [RTF_RESIDUE_RULE_ID]: "absent" },
        },
        {
          ...base,
          id: unrelatedA,
          sourceId: nonconsumerA,
          fulltext: "Keep {marked} text",
        },
        {
          ...base,
          id: unrelatedB,
          sourceId: nonconsumerB,
          sourceRaw: "Clean retained input",
        },
      ]);
      await db.insert(caseLawIngestionFailureEvidence).values({
        ...encodeIngestionFailureEvidence({ sourceDocumentId: document }),
        sourceId: consumer,
        recordIdentity: document,
        sourceDocumentId: document,
        identityKind: INGESTION_FAILURE_IDENTITY_KIND.SOURCE_DOCUMENT,
        errorType: "fixture-refusal",
        observationOrder: 1n,
        observedAt: new Date(Date.UTC(2026, 11, 5)),
        refusedTextRule: RTF_RESIDUE_RULE_ID,
        refusedTextRuleVersion: baseline,
      });
      const selected = async (
        kind: "replay" | "metadata-only",
        versions: SharedTextRuleVersionVector = target,
      ) =>
        (
          await db
            .select({ id: caseLawDecisions.id })
            .from(caseLawDecisions)
            .where(
              and(
                inArray(caseLawDecisions.id, decisions),
                olderSharedTextRule(kind, versions),
              ),
            )
        )
          .map(({ id }) => id)
          .toSorted();

      expect(
        await selected("replay", SHARED_TEXT_RULE_BASELINE_VERSIONS),
      ).toEqual([]);
      expect(
        await selected("metadata-only", SHARED_TEXT_RULE_BASELINE_VERSIONS),
      ).toEqual([]);
      expect(await selected("replay")).toEqual(
        [fulltext, metadata, inline, captured, refusal, unknown].toSorted(),
      );
      expect(await selected("metadata-only")).toEqual(
        [cleanInline, cleanCaptured].toSorted(),
      );
      expect(
        (
          await buildSharedTextRuleBacklogQuery(db, {
            sourceId: nonconsumerA,
            target,
          })
        ).at(0),
      ).toEqual({
        unknownCoverage: "0",
        metadataOnly: "0",
        replayable: "0",
        needsRawCapture: "0",
      });

      const completedAt = new Date("2026-01-02T00:00:00.000Z");
      await db.transaction(async (tx) => {
        await tx
          .select({ id: caseLawDecisions.id })
          .from(caseLawDecisions)
          .where(
            inArray(caseLawDecisions.id, [
              cleanInline,
              cleanCaptured,
              unrelatedB,
            ]),
          )
          .for("update");
        for (const decisionId of [cleanInline, cleanCaptured]) {
          expect(
            await advanceStoredSharedTextRuleMetadata(tx, {
              sourceId: consumer,
              decisionId,
              receiptId: decisionId,
              completedAt,
              target,
            }),
          ).toHaveLength(1);
        }
        expect(
          await advanceStoredSharedTextRuleMetadata(tx, {
            sourceId: nonconsumerB,
            decisionId: unrelatedB,
            receiptId: unrelatedB,
            completedAt,
            target,
          }),
        ).toHaveLength(0);
      });
      expect(await selected("metadata-only")).toEqual([]);
      const anonymousRows = [anonymous, namedControl];
      await db.insert(caseLawDecisions).values([
        {
          ...base,
          id: anonymous,
          sharedTextRuleEvidence: { [RTF_RESIDUE_RULE_ID]: "absent" },
        },
        {
          ...base,
          id: namedControl,
          sourceDocumentId: "shared-rule-named-control",
          sharedTextRuleEvidence: { [RTF_RESIDUE_RULE_ID]: "absent" },
        },
      ]);
      await db.insert(caseLawIngestionFailureEvidence).values({
        ...encodeIngestionFailureEvidence({ refusal: "anonymous" }),
        sourceId: consumer,
        recordIdentity: orphan,
        sourceDocumentId: null,
        identityKind: INGESTION_FAILURE_IDENTITY_KIND.CAPTURED_INPUT,
        errorType: "fixture-refusal",
        observationOrder: 1n,
        observedAt: completedAt,
        refusedTextRule: RTF_RESIDUE_RULE_ID,
        refusedTextRuleVersion: baseline,
      });
      const amongNewRows = (ids: typeof decisions) =>
        ids.filter((id) => anonymousRows.includes(id));
      expect(amongNewRows(await selected("replay"))).toEqual([anonymous]);
      expect(amongNewRows(await selected("metadata-only"))).toEqual([
        namedControl,
      ]);
      const audited = await db
        .select({ receiptId: caseLawReplayAuditEvents.resourceId })
        .from(caseLawReplayAuditEvents)
        .where(
          and(
            eq(caseLawReplayAuditEvents.action, "receipt-applied"),
            inArray(caseLawReplayAuditEvents.resourceId, decisions),
          ),
        );
      expect(audited.map(({ receiptId }) => receiptId).toSorted()).toEqual(
        [cleanInline, cleanCaptured].toSorted(),
      );
      const current = await db
        .select({ id: caseLawDecisions.id })
        .from(caseLawDecisions)
        .where(
          and(
            inArray(caseLawDecisions.id, decisions),
            eq(
              caseLawDecisions.sharedTextRuleEpoch,
              sharedTextRuleEpoch(target),
            ),
          ),
        );
      expect(current.map(({ id }) => id).toSorted()).toEqual(
        [cleanInline, cleanCaptured].toSorted(),
      );
    });
  });
}
