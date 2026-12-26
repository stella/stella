/**
 * End-to-end PGlite tests for the narrow optional re-read gate seam in
 * `processStoredDecision` / `decision-row.ts`:
 * - Parity when `rereadGate` is omitted: zero extra queries touching
 *   `case_law_reread_*` and unchanged overwrite behavior.
 * - Refuse: zero changes to `case_law_decisions`, identifiers, citations,
 *   judges, or upload intents; only the re-read item settles as `refused`.
 * - Precondition moved (each named input: oldContentHash, rawKey,
 *   oldTextS3Key, newContentHash): settles as `moved`, nothing written.
 * - Allow: updates `case_law_decisions` and settles `case_law_reread_items`
 *   to `done` with `priorSnapshot` + `prior_*_s3_key` in the same transaction.
 */
import { panic } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { zstdCompressSync } from "node:zlib";

import { directoryCourtIdentities } from "@stll/api-contract/court-identity";
import { EMPTY_AST } from "@stll/case-law-ingestion-core/ingestion-types";
import type { IngestionResult } from "@stll/case-law-ingestion-core/ingestion-types";
import { plainTextIngestionResult } from "@stll/case-law-ingestion-core/plain-text-assembly";
import { sha256Hex } from "@stll/sha256/bun";

import { authRelationsPart } from "@/api/db/auth-schema";
import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawCitations,
  caseLawCorpusUploadIntents,
  caseLawDecisionIdentifiers,
  caseLawDecisionJudges,
  caseLawDecisions,
  caseLawRereadItems,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import type { CaseLawRereadPriorState } from "@/api/db/schema";
import { caseLawCanonicalPayload } from "@/api/handlers/case-law/ingestion/pipeline/corpus-mirror";
import { processStoredDecision } from "@/api/handlers/case-law/ingestion/pipeline/decision";
import type { DecisionRereadGate } from "@/api/handlers/case-law/ingestion/pipeline/decision-row-context";
import type { CaseLawCorpusDependencies } from "@/api/handlers/case-law/ingestion/pipeline/dependencies";
import { PROCESS_DECISION_STATUS } from "@/api/handlers/case-law/ingestion/pipeline/outcomes";
import { sourceContractForAdapter } from "@/api/handlers/case-law/ingestion/pipeline/source-contract";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  absentDecisionTextFields,
  TEXT_ABSENCE_REASON,
} from "@/api/lib/case-law/decision-text";
import { createSealedRereadRunTx } from "@/api/lib/case-law/reread-store";
import { corpusContentHash } from "@/api/lib/legal-search/corpus-content-hash";
import { corpusKeys } from "@/api/lib/legal-search/corpus-storage";
import { refuseObjectWrites } from "@/api/tests/helpers/corpus-transfer";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let scopedDb: ScopedDb;
let sourceId: SafeId<"caseLawSource">;

const COURT =
  directoryCourtIdentities("CZE").find(({ name }) => name === "Nejvyšší soud")
    ?.name ?? panic("The court directory must name the Supreme Court");

const corpus = {
  mode: "off",
  transfer: {
    layout: "packs",
    writeObjects: refuseObjectWrites,
    putPacks: () => {
      throw new TypeError("an inline decision must not transfer packs");
    },
  },
  readBytes: {
    readObject: async ({ key }) =>
      await Promise.resolve(
        key.endsWith("ast.json.zst")
          ? new Uint8Array(
              zstdCompressSync(Buffer.from(JSON.stringify(EMPTY_AST))),
            )
          : new Uint8Array(zstdCompressSync(Buffer.from("[]"))),
      ),
  },
} satisfies CaseLawCorpusDependencies;

const makeResult = (
  sourceDocumentId: string,
  fulltext: string,
): IngestionResult =>
  plainTextIngestionResult({
    caseNumber: "26 Cdo 1980/2021",
    sourceDocumentId,
    court: COURT,
    country: "CZE",
    language: "cs",
    decisionDate: "2021-06-15",
    decisionType: "judgment",
    fulltext,
    documentAst: EMPTY_AST,
    metadata: {},
    textFields: absentDecisionTextFields(TEXT_ABSENCE_REASON.NOT_PUBLISHED),
    sourceUrl: `https://example.invalid/ns/${sourceDocumentId}`,
    documentUrl: `https://example.invalid/ns/${sourceDocumentId}`,
    rawHash: sha256Hex(fulltext),
  });

// timeout: booting the full PGlite schema can exceed the default hook budget.
beforeAll(
  async () => {
    client = await createTestPglite();
    db = drizzle({ client, relations: { ...relations, ...authRelationsPart } });
    scopedDb = async (callback) =>
      await db.transaction(async (tx) => await callback(testTransaction(tx)));
    sourceId = createSafeId<"caseLawSource">();
    await db.insert(caseLawSources).values({
      id: sourceId,
      adapterKey: "cz-ns",
      name: "CZ NS Seam Test",
      enabled: false,
    });
  },
  { timeout: 120_000 },
);

afterAll(async () => {
  await client.close();
});

const seedStoredDecision = async (tag: string) => {
  const decisionId = createSafeId<"caseLawDecision">();
  const text = `Původní text rozhodnutí ${tag} pro test brány.`;
  const contentHash = corpusContentHash({
    text,
    sections: [],
    ast: EMPTY_AST,
  });
  const keys = corpusKeys({
    documentId: decisionId,
    jurisdiction: "CZE",
    contentHash,
  });
  const rawKey = `case-law/raw/${sourceId}/documents/${decisionId}/payloads/${sha256Hex(tag)}`;

  await db.insert(caseLawDecisions).values({
    id: decisionId,
    sourceId,
    country: "CZE",
    language: "cs",
    court: COURT,
    caseNumber: "26 Cdo 1980/2021",
    caseNumberType: "case-number",
    sourceDocumentId: `DOC-${tag}`,
    slug: `seam-${tag}-${decisionId}`,
    sourceUrl: `https://example.invalid/ns/DOC-${tag}`,
    documentUrl: `https://example.invalid/ns/DOC-${tag}`,
    decisionDate: "2021-06-15",
    decisionType: "judgment",
    fulltext: text,
    sections: [],
    documentAst: EMPTY_AST,
    contentHash,
    textS3Key: keys.textKey,
    normalizedS3Key: keys.sectionsKey,
    astS3Key: keys.astKey,
    sourceRawS3Key: rawKey,
    corpusMirrorStatus: "settled",
    sourceObservationOrder: 10n,
  });

  const priorSnapshot: CaseLawRereadPriorState = {
    textS3Key: keys.textKey,
    normalizedS3Key: keys.sectionsKey,
    astS3Key: keys.astKey,
    sourceRawS3Key: rawKey,
    parsedSourceRawS3Key: rawKey,
    contentHash,
    caseNumber: "26 Cdo 1980/2021",
    caseNumberType: "case-number",
    ecli: null,
    court: COURT,
    courtId: null,
    decisionDate: "2021-06-15",
    decisionType: "judgment",
    sourceDocumentId: `DOC-${tag}`,
    judge: null,
    identifiers: [],
    parserVersion: null,
    observationOrder: "10",
    newObservationOrder: "20",
  };
  return { decisionId, contentHash, keys, rawKey, priorSnapshot };
};

const snapshotTables = async (decisionId: SafeId<"caseLawDecision">) => ({
  decision: await db
    .select()
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.id, decisionId)),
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

describe("processStoredDecision optional reread gate seam", () => {
  test("omitting rereadGate executes zero queries against case_law_reread_items and writes normally", async () => {
    const { decisionId, rawKey } = await seedStoredDecision("parity");
    const newText = "Obnovený text rozhodnutí bez brány.";
    const executedSql: string[] = [];
    const origQuery = client.query.bind(client);
    client.query = ((query: string, params?: unknown[]) => {
      executedSql.push(query);
      return origQuery(query, params);
    }) as typeof client.query;
    try {
      const outcome = await processStoredDecision(
        {
          sourceId,
          decisionId,
          sourceRawS3Key: rawKey,
          input: makeResult("DOC-parity", newText),
          scopedDb,
          corpus,
          observedAt: new Date("2026-12-26T12:00:00Z"),
          observationOrder: 20n,
        },
        async () => sourceContractForAdapter("cz-ns"),
      );
      expect(outcome.unwrap().status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
    } finally {
      client.query = origQuery;
    }
    expect(executedSql.filter((q) => q.includes("case_law_reread"))).toEqual(
      [],
    );
    const [after] = await db
      .select({ fulltext: caseLawDecisions.fulltext })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, decisionId));
    expect(after?.fulltext).toBe(newText);
  });

  test("refuse leaves every table touched by replay unchanged except the settled reread item", async () => {
    const { decisionId, contentHash, keys, rawKey, priorSnapshot } =
      await seedStoredDecision("refuse");
    const newText = "Změněný text zamítnutý bránou.";
    const input = makeResult("DOC-refuse", newText);
    const newContentHash = corpusContentHash(
      caseLawCanonicalPayload(input).unwrap(),
    );
    const { runId } = await scopedDb(
      async (tx) =>
        await createSealedRereadRunTx(tx, {
          sourceId,
          decisionIds: [decisionId],
        }),
    );

    const before = await snapshotTables(decisionId);
    const gate: DecisionRereadGate = {
      runId,
      seq: 1,
      priorSnapshot,
      decision: {
        type: "refuse",
        reason: "original_text_mismatch",
        detail: "planted mismatch",
        preconditions: {
          rawKey,
          rawHash: sha256Hex("raw"),
          oldContentHash: contentHash,
          oldTextS3Key: keys.textKey,
          oldNormalizedS3Key: keys.sectionsKey,
          oldAstS3Key: keys.astKey,
          newContentHash,
        },
      },
    };

    const outcome = await processStoredDecision(
      {
        sourceId,
        decisionId,
        sourceRawS3Key: rawKey,
        input,
        scopedDb,
        corpus,
        observedAt: new Date("2026-12-26T12:00:00Z"),
        observationOrder: 20n,
        rereadGate: gate,
      },
      async () => sourceContractForAdapter("cz-ns"),
    );
    expect(outcome.unwrap().status).toBe(PROCESS_DECISION_STATUS.COMPLETE);
    expect(await snapshotTables(decisionId)).toEqual(before);

    const [item] = await db
      .select({
        state: caseLawRereadItems.state,
        refusalReason: caseLawRereadItems.refusalReason,
        priorSnapshot: caseLawRereadItems.priorSnapshot,
      })
      .from(caseLawRereadItems)
      .where(
        and(eq(caseLawRereadItems.runId, runId), eq(caseLawRereadItems.seq, 1)),
      );
    expect(item).toEqual({
      state: "refused",
      refusalReason: "original_text_mismatch",
      priorSnapshot: null,
    });
  });

  test("each precondition changing between evaluation and lock settles as moved with nothing written", async () => {
    const mutations = [
      "oldContentHash",
      "rawKey",
      "oldTextS3Key",
      "newContentHash",
    ] as const;

    const runMovedCase = async (mutatedField: (typeof mutations)[number]) => {
      const { decisionId, contentHash, keys, rawKey, priorSnapshot } =
        await seedStoredDecision(`moved-${mutatedField}`);
      const newText = `Nový text pro ${mutatedField}.`;
      const input = makeResult(`DOC-moved-${mutatedField}`, newText);
      const newContentHash = corpusContentHash(
        caseLawCanonicalPayload(input).unwrap(),
      );
      const { runId } = await scopedDb(
        async (tx) =>
          await createSealedRereadRunTx(tx, {
            sourceId,
            decisionIds: [decisionId],
          }),
      );
      const before = await snapshotTables(decisionId);
      const basePre = {
        rawKey,
        rawHash: sha256Hex("raw"),
        oldContentHash: contentHash,
        oldTextS3Key: keys.textKey,
        oldNormalizedS3Key: keys.sectionsKey,
        oldAstS3Key: keys.astKey,
        newContentHash,
      };
      const preconditions = {
        ...basePre,
        [mutatedField]: `${basePre[mutatedField]}-changed`,
      };
      const gate: DecisionRereadGate = {
        runId,
        seq: 1,
        priorSnapshot,
        decision: {
          type: "allow",
          preconditions,
          diffClasses: ["joined_words_split"],
          deltaChars: 2,
        },
      };

      await processStoredDecision(
        {
          sourceId,
          decisionId,
          sourceRawS3Key: rawKey,
          input,
          scopedDb,
          corpus,
          observedAt: new Date("2026-12-26T12:00:00Z"),
          observationOrder: 20n,
          rereadGate: gate,
        },
        async () => sourceContractForAdapter("cz-ns"),
      );

      expect(await snapshotTables(decisionId)).toEqual(before);
      const [item] = await db
        .select({ state: caseLawRereadItems.state })
        .from(caseLawRereadItems)
        .where(
          and(
            eq(caseLawRereadItems.runId, runId),
            eq(caseLawRereadItems.seq, 1),
          ),
        );
      expect(item?.state).toBe("moved");
    };

    for (const mutatedField of mutations) {
      await runMovedCase(mutatedField);
    }
  });

  test("allow updates case_law_decisions and settles done with priorSnapshot and prior_*_s3_key atomically", async () => {
    const { decisionId, contentHash, keys, rawKey, priorSnapshot } =
      await seedStoredDecision("allow");
    const newText = "Obnovený text rozhodnutí povolený bránou.";
    const input = makeResult("DOC-allow", newText);
    const newContentHash = corpusContentHash(
      caseLawCanonicalPayload(input).unwrap(),
    );
    const { runId } = await scopedDb(
      async (tx) =>
        await createSealedRereadRunTx(tx, {
          sourceId,
          decisionIds: [decisionId],
        }),
    );

    const gate: DecisionRereadGate = {
      runId,
      seq: 1,
      priorSnapshot,
      decision: {
        type: "allow",
        preconditions: {
          rawKey,
          rawHash: sha256Hex("raw"),
          oldContentHash: contentHash,
          oldTextS3Key: keys.textKey,
          oldNormalizedS3Key: keys.sectionsKey,
          oldAstS3Key: keys.astKey,
          newContentHash,
        },
        diffClasses: ["joined_words_split"],
        deltaChars: 4,
      },
    };

    const outcome = await processStoredDecision(
      {
        sourceId,
        decisionId,
        sourceRawS3Key: rawKey,
        input,
        scopedDb,
        corpus,
        observedAt: new Date("2026-12-26T12:00:00Z"),
        observationOrder: 20n,
        rereadGate: gate,
      },
      async () => sourceContractForAdapter("cz-ns"),
    );
    expect(outcome.unwrap().status).toBe(PROCESS_DECISION_STATUS.COMPLETE);

    const [decision] = await db
      .select({ fulltext: caseLawDecisions.fulltext })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, decisionId));
    expect(decision?.fulltext).toBe(newText);

    const [item] = await db
      .select({
        state: caseLawRereadItems.state,
        priorTextS3Key: caseLawRereadItems.priorTextS3Key,
        priorNormalizedS3Key: caseLawRereadItems.priorNormalizedS3Key,
        priorAstS3Key: caseLawRereadItems.priorAstS3Key,
      })
      .from(caseLawRereadItems)
      .where(
        and(eq(caseLawRereadItems.runId, runId), eq(caseLawRereadItems.seq, 1)),
      );
    expect(item).toEqual({
      state: "done",
      priorTextS3Key: keys.textKey,
      priorNormalizedS3Key: keys.sectionsKey,
      priorAstS3Key: keys.astKey,
    });
  });
});
