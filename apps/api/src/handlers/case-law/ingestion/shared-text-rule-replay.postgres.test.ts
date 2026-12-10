import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, inArray } from "drizzle-orm";

import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@stll/case-law-ingestion-core/decision-text";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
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

import {
  captureFailureEvidence,
  encodeIngestionFailureEvidence,
  ingestionFailureRecordIdentity,
} from "./pipeline/failure-evidence";
import {
  advanceStoredSharedTextRuleMetadata,
  buildSharedTextRuleBacklogQuery,
  olderSharedTextRule,
  sharedRuleMetadataAdmissible,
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
      const encodedLayer = freshId();
      const metadata = freshId();
      const inline = freshId();
      const captured = freshId();
      const refusal = freshId();
      const unknown = freshId();
      const cleanInline = freshId();
      const olderAbsence = freshId();
      const anonymous = freshId();
      const namedControl = freshId();
      const unrelatedA = freshId();
      const unrelatedB = freshId();
      const decisions = [
        fulltext,
        encodedLayer,
        metadata,
        inline,
        captured,
        refusal,
        unknown,
        cleanInline,
        olderAbsence,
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
        { ...base, id: encodedLayer, fulltext: "Encoded\u0003layer" },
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
          id: olderAbsence,
          sourceRaw: null,
          sharedTextRuleVersions: SHARED_TEXT_RULE_BASELINE_VERSIONS,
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
        rejectionEpoch?: number,
      ) =>
        (
          await db
            .select({ id: caseLawDecisions.id })
            .from(caseLawDecisions)
            .where(
              and(
                inArray(caseLawDecisions.id, decisions),
                olderSharedTextRule(kind, versions, rejectionEpoch),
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
      const candidates = [
        fulltext,
        encodedLayer,
        metadata,
        inline,
        captured,
        refusal,
        unknown,
        olderAbsence,
      ].toSorted();
      expect(await selected("replay")).toEqual(candidates);
      // An earlier rejection does not consume work at the target epoch.
      expect(
        await selected(
          "replay",
          target,
          sharedTextRuleEpoch(SHARED_TEXT_RULE_BASELINE_VERSIONS),
        ),
      ).toEqual(candidates);
      expect(
        await selected("replay", target, sharedTextRuleEpoch(target)),
      ).toEqual([]);
      expect(await selected("metadata-only")).toEqual([cleanInline]);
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
              olderAbsence,
              unrelatedB,
            ]),
          )
          .for("update");
        expect(
          await advanceStoredSharedTextRuleMetadata(tx, {
            sourceId: consumer,
            decisionId: cleanInline,
            receiptId: cleanInline,
            completedAt,
            target,
          }),
        ).toHaveLength(1);
        expect(
          await advanceStoredSharedTextRuleMetadata(tx, {
            sourceId: consumer,
            decisionId: olderAbsence,
            receiptId: olderAbsence,
            completedAt,
            target,
          }),
        ).toHaveLength(0);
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
      const quarantined = plainTextIngestionResult({
        caseNumber: String.raw`{\rtf1 label}`,
        country: base.country,
        language: base.language,
        court: base.court,
        metadata: {},
        rawHash: "synthetic-input",
        sourceRaw: base.sourceRaw,
        documentAst: {},
        textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
      });
      const capture = captureFailureEvidence({
        record: { type: "decision", decision: quarantined },
        observation: { order: 2n, observedAt: completedAt },
      }).unwrap();
      expect(capture.refusedTextRule).toBe(RTF_RESIDUE_RULE_ID);
      expect(capture.sourceDocumentId).toBeString();
      const identity = ingestionFailureRecordIdentity({
        sourceDocumentId: quarantined.sourceDocumentId,
        recordIdentity: orphan,
        replayEvidence: capture,
      });
      if (identity === undefined) {
        panic("Expected the fixture's retained input identity");
      }
      await db.insert(caseLawIngestionFailureEvidence).values({
        ...capture,
        ...identity,
        sourceId: consumer,
        errorType: "fixture-refusal",
      });
      const amongNewRows = (ids: typeof decisions) =>
        ids.filter((id) => anonymousRows.includes(id));
      expect(amongNewRows(await selected("replay"))).toEqual([anonymous]);
      expect(amongNewRows(await selected("metadata-only"))).toEqual([
        namedControl,
      ]);
      await db
        .update(caseLawIngestionFailureEvidence)
        .set({ sourceDocumentId: null })
        .where(
          and(
            eq(caseLawIngestionFailureEvidence.sourceId, consumer),
            eq(caseLawIngestionFailureEvidence.recordIdentity, orphan),
          ),
        );
      expect(amongNewRows(await selected("replay"))).toEqual([anonymous]);
      const audited = await db
        .select({ receiptId: caseLawReplayAuditEvents.resourceId })
        .from(caseLawReplayAuditEvents)
        .where(
          and(
            eq(caseLawReplayAuditEvents.action, "receipt-applied"),
            inArray(caseLawReplayAuditEvents.resourceId, decisions),
          ),
        );
      expect(audited.map(({ receiptId }) => receiptId).toSorted()).toEqual([
        cleanInline,
      ]);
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
      expect(current.map(({ id }) => id).toSorted()).toEqual([cleanInline]);
    });

    test("a withdrawn row is no metadata-only work: never selected, counted or stamped", async () => {
      const consumerKey = ADAPTER_KEYS.AT_BKS;
      const insertedSource = await db
        .insert(caseLawSources)
        .values({
          id: createSafeId<"caseLawSource">(),
          adapterKey: consumerKey,
          name: "Rule consumer fixture",
        })
        .onConflictDoNothing({ target: caseLawSources.adapterKey })
        .returning({ id: caseLawSources.id });
      const consumer =
        (
          await db
            .select({ id: caseLawSources.id })
            .from(caseLawSources)
            .where(eq(caseLawSources.adapterKey, consumerKey))
        ).at(0)?.id ?? panic("Missing rule consumer fixture");
      const shown = createSafeId<"caseLawDecision">();
      const withdrawn = createSafeId<"caseLawDecision">();
      const decisions = [shown, withdrawn];
      // Removed here, not by the suite's cleanup: that runs in order after the
      // test above deletes the shared consumer, which these rows refer to.
      const removeRows = async () => {
        await db
          .delete(caseLawReplayAuditEvents)
          .where(inArray(caseLawReplayAuditEvents.resourceId, decisions));
        await db
          .delete(caseLawDecisions)
          .where(inArray(caseLawDecisions.id, decisions));
        await db.delete(caseLawSources).where(
          inArray(
            caseLawSources.id,
            insertedSource.map(({ id }) => id),
          ),
        );
      };
      try {
        const backlog = async () =>
          (
            await buildSharedTextRuleBacklogQuery(db, {
              sourceId: consumer,
              target,
            })
          ).at(0)?.metadataOnly ?? panic("Missing backlog row");
        const before = Number(await backlog());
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
        const since = new Date("2026-01-01T00:00:00.000Z");
        // Each with its publisher identity, so a refusal the source holds for
        // a document with none leaves them out of the full replay's work.
        await db.insert(caseLawDecisions).values([
          { ...base, id: shown, sourceDocumentId: `rule-shown-${shown}` },
          {
            ...base,
            id: withdrawn,
            sourceDocumentId: `rule-withdrawn-${withdrawn}`,
            textWithdrawnAt: since,
          },
        ]);
        // The same row content: only the shown one is the step's work. (A
        // redacted row holds no payload, so it is the replay's work already.)
        expect(
          await db
            .select({ id: caseLawDecisions.id })
            .from(caseLawDecisions)
            .where(
              and(
                inArray(caseLawDecisions.id, decisions),
                olderSharedTextRule("metadata-only", target),
              ),
            )
            .then((rows) => rows.map(({ id }) => id).toSorted()),
        ).toEqual(decisions.toSorted());
        expect(
          await db
            .select({ id: caseLawDecisions.id })
            .from(caseLawDecisions)
            .where(
              and(
                inArray(caseLawDecisions.id, decisions),
                sharedRuleMetadataAdmissible(target),
              ),
            ),
        ).toEqual([{ id: shown }]);
        expect(Number(await backlog()) - before).toBe(1);

        const completedAt = new Date("2026-01-02T00:00:00.000Z");
        const stamp = async (decisionId: (typeof decisions)[number]) =>
          (
            await db.transaction(
              async (tx) =>
                await advanceStoredSharedTextRuleMetadata(tx, {
                  sourceId: consumer,
                  decisionId,
                  receiptId: decisionId,
                  completedAt,
                  target,
                }),
            )
          ).length;
        expect(await stamp(shown)).toBe(1);
        expect(await stamp(withdrawn)).toBe(0);
        expect(
          await db
            .select({ epoch: caseLawDecisions.sharedTextRuleEpoch })
            .from(caseLawDecisions)
            .where(eq(caseLawDecisions.id, withdrawn)),
        ).toEqual([{ epoch: null }]);
        const audited = await db
          .select({ receiptId: caseLawReplayAuditEvents.resourceId })
          .from(caseLawReplayAuditEvents)
          .where(inArray(caseLawReplayAuditEvents.resourceId, decisions));
        expect(audited).toEqual([{ receiptId: shown }]);
        expect(Number(await backlog()) - before).toBe(0);
      } finally {
        await removeRows();
      }
    });
  });
}
