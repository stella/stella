import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  expectTypeOf,
  test,
} from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";

import {
  CORRECTABLE_DECISION_FIELDS,
  decisionFieldUpdate,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { toPlainText } from "@stll/case-law-ingestion-core/plain-text";
import { assertProperty } from "@stll/property-testing";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawCitations,
  caseLawCorpusUploadIntents,
  caseLawDecisionIdentifiers,
  caseLawDecisionJudges,
  caseLawDecisions,
  caseLawDecisionSourceIdentities,
  caseLawRereadItems,
  caseLawRereadRuns,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import { processStoredDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import { planDecisionProjection } from "@/api/handlers/case-law/ingestion/pipeline/decision-projection";
import { PROCESS_DECISION_STATUS } from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import { sourceContractForAdapter } from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import type { ProtectedReplacement } from "@/api/handlers/case-law/ingestion/pipeline/types";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { evaluateRereadGate } from "@/api/lib/case-law/reread-gate";
import { currentRowSql } from "@/api/lib/case-law/saved-decision-state";
import { corpusContentHash } from "@/api/lib/legal-search/corpus-content-hash";
import { sanitizeResult } from "@/api/lib/legal-search/ingestion-normalization";
import { replacementFixture } from "@/api/tests/helpers/decision-reread";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

import { restoredColumns } from "../reread-columns";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;
const sourceId = createSafeId<"caseLawSource">();
const executedSql: string[] = [];
const contract = async () =>
  await Promise.resolve(sourceContractForAdapter("cz-ns"));

// timeout: booting the full PGlite schema can exceed the default hook budget.
beforeAll(
  async () => {
    client = await createTestPglite();
    db = drizzle({
      client,
      relations: { ...relations, ...authRelationsPart },
      logger: {
        logQuery: (query) => {
          executedSql.push(query);
        },
      },
    });
    scopedDb = transactionScopedDb(db);
    await db.insert(caseLawSources).values({
      id: sourceId,
      adapterKey: "cz-ns",
      name: "Nejvyšší soud",
      enabled: false,
    });
  },
  { timeout: 120_000 },
);

afterEach(async () => {
  await db
    .delete(caseLawRereadRuns)
    .where(eq(caseLawRereadRuns.sourceId, sourceId));
});

afterAll(async () => {
  await client.close();
});

const seed = async (previousText?: string) => {
  const fixture = replacementFixture(sourceId, scopedDb, previousText);
  await db.insert(caseLawDecisions).values(fixture.row);
  return fixture;
};

const snapshotTables = async (decisionId: SafeId<"caseLawDecision">) => ({
  decision: await db
    .select()
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.id, decisionId)),
  reservations: await db
    .select()
    .from(caseLawDecisionSourceIdentities)
    .where(eq(caseLawDecisionSourceIdentities.decisionId, decisionId)),
  identifiers: await db
    .select()
    .from(caseLawDecisionIdentifiers)
    .where(eq(caseLawDecisionIdentifiers.decisionId, decisionId)),
  citations: await db
    .select()
    .from(caseLawCitations)
    .where(eq(caseLawCitations.citingDecisionId, decisionId)),
  judges: await db
    .select()
    .from(caseLawDecisionJudges)
    .where(eq(caseLawDecisionJudges.decisionId, decisionId)),
  intents: await db
    .select()
    .from(caseLawCorpusUploadIntents)
    .where(eq(caseLawCorpusUploadIntents.decisionId, decisionId)),
});

const itemFor = async (runId: SafeId<"caseLawRereadRun">) =>
  (
    await db
      .select()
      .from(caseLawRereadItems)
      .where(eq(caseLawRereadItems.runId, runId))
  ).at(0);

describe("stored replacement admission", () => {
  test("a protected write requires all evidence and an ordinary refresh accepts none", () => {
    type Options = Parameters<typeof processStoredDecision>[0];
    type Replacement = Extract<Options, { mode: "reread" }>;
    type Refresh = Exclude<Options, Replacement>;
    type MissingEvidence = {
      [Key in keyof ProtectedReplacement]: Omit<Replacement, Key>;
    }[keyof ProtectedReplacement];
    type MisplacedEvidence = {
      [Key in keyof ProtectedReplacement]: Omit<Refresh, Key> &
        Pick<ProtectedReplacement, Key>;
    }[keyof ProtectedReplacement];
    expectTypeOf<
      Extract<MissingEvidence | MisplacedEvidence, Options>
    >().toEqualTypeOf<never>();
  });

  test("ordinary refresh does not access the replacement ledger", async () => {
    const { base } = await seed();
    executedSql.length = 0;
    expect((await processStoredDecision(base, contract)).unwrap().status).toBe(
      PROCESS_DECISION_STATUS.COMPLETE,
    );
    expect(executedSql.filter((q) => q.includes("case_law_reread"))).toEqual(
      [],
    );
    expect(
      (await snapshotTables(base.decisionId)).decision.at(0)?.fulltext,
    ).toBe(base.input.fulltext);
  });

  test("the locked row supplies the rollback record and only one worker may consume it", async () => {
    const { row, protect } = await seed();
    const options = await protect();
    expect(options.gate.type).toBe("allow");
    expect(
      (await processStoredDecision(options, contract)).unwrap().status,
    ).toBe(PROCESS_DECISION_STATUS.COMPLETE);
    const after = await snapshotTables(row.id);
    expect(after.decision.at(0)?.fulltext).toBe(options.input.fulltext);
    const item = await itemFor(options.item.runId);
    expect(item?.state).toBe("done");
    expect(item?.priorSnapshot).toMatchObject({
      textS3Key: row.textS3Key,
      normalizedS3Key: row.normalizedS3Key,
      astS3Key: row.astS3Key,
      contentHash: row.contentHash,
      observationOrder: "10",
      newObservationOrder: "20",
      parsedSourceRawS3Key: null,
    });
    (
      await processStoredDecision(
        { ...options, observationOrder: 21n },
        contract,
      )
    ).unwrap();
    expect(await snapshotTables(row.id)).toEqual(after);
    expect(await itemFor(options.item.runId)).toEqual(item);
  });

  test("stated values agree across the update, projection and protected replacement", async () => {
    const { row, gateInput, protect } = replacementFixture(sourceId, scopedDb);
    const ecli = toPlainText("ECLI:CZ:NS:2021:26.CDO.1980.2021.1").unwrap();
    const sheetNumber = toPlainText("28").unwrap();
    const identity = { ecli, sheetNumber };
    await db.insert(caseLawDecisions).values({ ...row, ...identity });
    const options = await protect();
    const input = { ...options.input, ...identity };
    const gate = evaluateRereadGate({
      ...gateInput,
      oldRow: { ...gateInput.oldRow, ...identity },
      newDoc: { ...gateInput.newDoc, ...identity },
    });
    expect(gate.type).toBe("allow");
    const { metadataUrlSchema, languageIdentity } = await contract();
    await assertProperty(
      "stated values agree across the update, projection and protected replacement",
      fc.property(
        fc.subarray([...CORRECTABLE_DECISION_FIELDS]),
        (refutedFields) => {
          const result = sanitizeResult(
            { ...input, refutedFields },
            metadataUrlSchema,
          ).unwrap();
          for (const key of CORRECTABLE_DECISION_FIELDS) {
            expect(decisionFieldUpdate(result, key)).toBe(input[key]);
            expect(result.refutedFields ?? []).not.toContain(key);
          }
          const plan = planDecisionProjection({
            result,
            sourceId,
            sourceKey: "cz-ns",
            metadataUrlSchema,
            languageIdentity,
          }).unwrap();
          expect(plan.languageGroupKey).toBe(ecli);
          expect(plan.identifierRows).toContainEqual(
            expect.objectContaining({ value: ecli }),
          );
          expect(decisionFieldUpdate(result, "ecli")).toBe(
            gate.preconditions.newDoc.ecli,
          );
        },
      ),
      { numRuns: 100 },
    );
    (
      await processStoredDecision(
        {
          ...options,
          gate,
          input: { ...input, refutedFields: CORRECTABLE_DECISION_FIELDS },
        },
        contract,
      )
    ).unwrap();
    expect((await itemFor(options.item.runId))?.state).toBe("done");
    expect((await snapshotTables(row.id)).decision.at(0)).toMatchObject({
      ...identity,
      decisionDate: input.decisionDate,
      decisionType: input.decisionType,
      sourceUrl: input.sourceUrl,
      documentUrl: input.documentUrl,
    });
  });

  test("the previous row can be rebuilt for every column changed by replacement", async () => {
    const { row, gateInput, protect, prepare } = replacementFixture(
      sourceId,
      scopedDb,
    );
    await db.insert(caseLawDecisions).values({
      ...row,
      sourceUrl: `${row.sourceUrl}/archive`,
      documentUrl: `${row.documentUrl}/print`,
      sourceObservationOrder: 9_007_199_254_740_993n,
      sourceObservedAt: sql`'2026-01-01 10:00:00.123456+00'`,
    });
    const options = await protect();
    const input = {
      ...options.input,
      sheetNumber: toPlainText("28").unwrap(),
      metadata: { ...options.input.metadata, revision: 3 },
    };
    const gate = evaluateRereadGate({
      ...gateInput,
      newDoc: {
        ...gateInput.newDoc,
        sheetNumber: input.sheetNumber,
        metadata: prepare(input).metadata,
      },
    });
    expect(gate.type).toBe("allow");
    const allColumns = currentRowSql(restoredColumns);
    const [before] = await db
      .select({
        original: sql<string>`${allColumns}::text`,
        sourceUrl: caseLawDecisions.sourceUrl,
        documentUrl: caseLawDecisions.documentUrl,
      })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, row.id));
    if (!before) {
      panic("Missing original decision");
    }
    const result = await processStoredDecision(
      { ...options, gate, input, observationOrder: 9_007_199_254_740_994n },
      contract,
    );
    expect(result.unwrap().status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
    const [after] = await db
      .select({
        sheetNumber: caseLawDecisions.sheetNumber,
        metadata: caseLawDecisions.metadata,
        sourceUrl: caseLawDecisions.sourceUrl,
        documentUrl: caseLawDecisions.documentUrl,
        differences: sql<string[]>`ARRAY(
          SELECT key FROM jsonb_each(${before.original}::text::jsonb)
          WHERE value IS DISTINCT FROM (
            ${allColumns} ||
            ((${caseLawRereadItems.priorSnapshot}->>'decisionState')::jsonb -> 'row')
          ) -> key
        )`,
      })
      .from(caseLawDecisions)
      .innerJoin(
        caseLawRereadItems,
        eq(caseLawRereadItems.decisionId, caseLawDecisions.id),
      )
      .where(eq(caseLawRereadItems.runId, options.item.runId));
    if (!after) {
      panic("Missing replacement");
    }
    expect(after.sheetNumber).toBe(input.sheetNumber);
    expect(after.metadata).not.toEqual(row.metadata);
    expect(after.sourceUrl).toBe(before.sourceUrl);
    expect(after.documentUrl).toBe(before.documentUrl);
    expect(after.differences).toEqual([]);
  });

  test("identical blocks and metadata settle without updating the decision", async () => {
    const { row, protect } = await seed("Soud žalobu zamítl.");
    const options = await protect();
    expect(options.gate.type).toBe("unchanged");
    const before = await snapshotTables(row.id);
    (await processStoredDecision(options, contract)).unwrap();
    expect((await itemFor(options.item.runId))?.state).toBe("unchanged");
    expect(await snapshotTables(row.id)).toEqual(before);
  });

  for (const kind of [
    "refused",
    "bytes",
    "prior",
    "hash",
    "fulltext",
    "sections",
    "metadata",
    "decision",
    "identity",
    "foreign-item",
  ] as const) {
    test(`no changes to the decision or its uploads on ${kind}`, async () => {
      const { row, gateInput, protect, prepare } = await seed();
      const options = await protect();
      expect(options.gate.type).toBe("allow");
      const before = await snapshotTables(row.id);
      const altered = () => {
        switch (kind) {
          case "refused":
            return {
              gate: evaluateRereadGate({
                ...gateInput,
                newDoc: { ...gateInput.newDoc, blocks: [] },
              }),
            };
          case "bytes":
            return {
              original: new TextEncoder().encode("<p>Jiné rozhodnutí.</p>"),
            };
          case "prior":
            return {
              prior: { ...options.prior, text: options.input.fulltext ?? null },
            };
          case "hash":
            return {
              gate: evaluateRereadGate({
                ...gateInput,
                newDoc: { ...gateInput.newDoc, contentHash: row.contentHash },
              }),
            };
          case "fulltext":
          case "sections": {
            // Even the correct digest for substituted text must not attest unrelated blocks.
            const input =
              kind === "fulltext"
                ? { ...options.input, fulltext: "Soud žalobě vyhověl." }
                : { ...options.input, sections: [] };
            const contentHash = corpusContentHash(prepare(input).payload);
            expect(contentHash).not.toBe(gateInput.newDoc.contentHash);
            const gate = evaluateRereadGate({
              ...gateInput,
              newDoc: { ...gateInput.newDoc, contentHash },
            });
            expect(gate.type).toBe("allow");
            return { input, gate };
          }
          case "metadata":
            return {
              input: { ...options.input, metadata: {} },
              gate: evaluateRereadGate({
                ...gateInput,
                newDoc: {
                  ...gateInput.newDoc,
                  metadata: { ...row.metadata, revision: 3 },
                },
              }),
            };
          case "decision":
            return {
              gate: evaluateRereadGate({
                ...gateInput,
                oldRow: {
                  ...gateInput.oldRow,
                  id: createSafeId<"caseLawDecision">(),
                },
              }),
            };
          case "identity":
            return {
              gate: evaluateRereadGate({
                ...gateInput,
                oldRow: { ...gateInput.oldRow, judge: "předseda senátu" },
              }),
            };
          case "foreign-item":
            return { item: { ...options.item, seq: 2 } };
          default:
            kind satisfies never;
            return panic("Unknown fixture change");
        }
      };
      (
        await processStoredDecision({ ...options, ...altered() }, contract)
      ).unwrap();
      expect(await snapshotTables(row.id)).toEqual(before);
      const item = await itemFor(options.item.runId);
      const expectedState = {
        refused: "refused",
        "foreign-item": "pending",
      } as const;
      expect(item?.state).toBe(
        kind === "refused" || kind === "foreign-item"
          ? expectedState[kind]
          : "moved",
      );
      expect(item?.priorSnapshot).toBeNull();
    });
  }
});
