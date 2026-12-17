import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import type { DocumentAst } from "@stll/legal-ast/document-ast";

import {
  caseLawCorpusTombstones,
  caseLawDecisions,
  caseLawSources,
} from "@/api/db/schema";
import {
  DOCUMENT_REMOVAL,
  withdrawCaseLawDecisionDocument,
} from "@/api/handlers/case-law/withdraw-document";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import { resolvedDecisionIdForTesting } from "@/api/lib/case-law/public-subject";
import { formatCorpusLocation } from "@/api/lib/legal-search/corpus-location";
import {
  packedAddresses,
  selectCorpusTombstones,
  writeCaseLawWithdrawalTombstonesTx,
} from "@/api/lib/legal-search/corpus-tombstones";
import type { CorpusTombstoneReader } from "@/api/lib/legal-search/corpus-tombstones";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionScopedDb } from "@/api/tests/helpers/test-transaction";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import {
  readDecisionTextPage,
  readPassageSourcePointers,
} from "./citation-passages";

let testDb: TestDatabase;

beforeAll(async () => {
  testDb = await getTestDb();
});

afterAll(async () => {
  await releaseTestDb();
});

const passage = "Synthetic passage about a signed receipt.";

const MEMBER_OFFSETS = { text: 0, sections: 100, ast: 200 } as const;

const packedLocation = (
  decisionId: string,
  member: keyof typeof MEMBER_OFFSETS,
) =>
  formatCorpusLocation({
    type: "packed",
    packKey: `synthetic-pack/${decisionId}`,
    offset: MEMBER_OFFSETS[member],
    length: 100,
    sha256: "0".repeat(64),
  });

const seedDecision = async ({ withAstKey }: { withAstKey: boolean }) => {
  const sourceId = createSafeId<"caseLawSource">();
  const decisionId = createSafeId<"caseLawDecision">();
  const ast = {
    version: 1,
    source: {
      system: "test",
      documentId: decisionId,
      webUrl: "",
      printUrl: "",
    },
    metadata: {
      caseNumber: "Synthetic 1",
      court: "Synthetic court",
      ecli: null,
      decisionDate: null,
      decisionType: null,
      keywords: [],
      statutes: [],
    },
    blocks: [
      {
        id: "p1",
        anchorId: "p1",
        type: "paragraph",
        inlines: [{ type: "text", text: passage }],
        plainText: passage,
      },
    ],
  } satisfies DocumentAst;
  await testDb.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: `citation-availability-${sourceId}`,
    name: "Citation availability fixture source",
  });
  await testDb.insert(caseLawDecisions).values({
    id: decisionId,
    sourceId,
    caseNumber: `citation-availability-${decisionId}`,
    court: "Synthetic court",
    country: "CZE",
    language: "en",
    fulltext: passage,
    documentAst: ast,
    sections: [{ index: 0, text: passage, type: "argumentation", title: null }],
    contentHash: "synthetic-hash",
    textS3Key: packedLocation(decisionId, "text"),
    normalizedS3Key: `synthetic-object/${decisionId}/sections`,
    astS3Key: withAstKey ? packedLocation(decisionId, "ast") : null,
  });
  return decisionId;
};

/** The production denial query, over the test database. */
const readTestTombstones: CorpusTombstoneReader = async (locations) => {
  const packed = packedAddresses(locations);
  return packed.length === 0
    ? new Set()
    : await transactionScopedDb(testDb)(
        async (tx) => await selectCorpusTombstones(tx, packed),
      );
};

const testReader = Object.assign(
  async <T>(read: (tx: CaseLawPublicReadTransaction) => Promise<T>) =>
    await read(asTestRaw(testDb)),
  caseLawPublicReadDb,
);

/**
 * A withdrawn row that still names its document, whose packed members are
 * refused already: the fixture's standalone key is no corpus key, so the
 * withdrawal stops at its mark (`corpus-objects-remain`).
 */
const withdrawWithMembersRefused = async (
  decisionId: SafeId<"caseLawDecision">,
) => {
  const scopedDb = transactionScopedDb(testDb);
  const outcome = await withdrawCaseLawDecisionDocument({
    decisionId,
    removal: DOCUMENT_REMOVAL.SUPPLEMENT_ERASED,
    reason: "Fixture document state changed",
    scopedDb,
  });
  expect(outcome.isOk() && outcome.value.type).toBe("corpus-objects-remain");
  await scopedDb(async (tx) => {
    await writeCaseLawWithdrawalTombstonesTx(tx, {
      decisionId,
      addresses: [
        packedLocation(decisionId, "text"),
        packedLocation(decisionId, "ast"),
      ],
    });
  });
  const refused = await readTestTombstones([
    packedLocation(decisionId, "text"),
  ]);
  expect(refused.size).toBe(1);
};

const citationTextOf = async (decisionId: SafeId<"caseLawDecision">) => {
  const pointers = await readPassageSourcePointers(
    asTestRaw(testDb),
    [resolvedDecisionIdForTesting(decisionId)],
    ["CZE"],
  );
  const texts = await readDecisionTextPage({
    caseLawDb: testReader,
    pointers,
    countries: ["CZE"],
    evidenceDecisionIds: new Set([decisionId]),
    readTombstones: readTestTombstones,
  });
  return JSON.stringify(texts.get(decisionId) ?? null);
};

for (const withAstKey of [true, false]) {
  test(`citation text after a refused member, ${withAstKey ? "with" : "without"} a structure pointer`, async () => {
    const decisionId = await seedDecision({ withAstKey });
    expect(await citationTextOf(decisionId)).toContain(passage);

    await withdrawWithMembersRefused(decisionId);

    expect(await citationTextOf(decisionId)).not.toContain(passage);
  });
}

test("citation text after a refused member whose refusal was compacted away", async () => {
  const decisionId = await seedDecision({ withAstKey: true });
  await withdrawWithMembersRefused(decisionId);
  expect(await citationTextOf(decisionId)).not.toContain(passage);

  // What pack compaction does once it has rewritten the pack.
  await testDb
    .delete(caseLawCorpusTombstones)
    .where(eq(caseLawCorpusTombstones.decisionId, decisionId));

  expect(await citationTextOf(decisionId)).not.toContain(passage);
});

test("citation text after a completed withdrawal", async () => {
  const decisionId = await seedDecision({ withAstKey: false });
  await testDb
    .update(caseLawDecisions)
    .set({ textS3Key: null, normalizedS3Key: null })
    .where(eq(caseLawDecisions.id, decisionId));
  expect(await citationTextOf(decisionId)).toContain(passage);

  const outcome = await withdrawCaseLawDecisionDocument({
    decisionId,
    removal: DOCUMENT_REMOVAL.SUPPLEMENT_ERASED,
    reason: "Fixture document state changed",
    scopedDb: transactionScopedDb(testDb),
  });
  expect(outcome.isOk() && outcome.value).toEqual({ type: "withdrawn" });

  expect(await citationTextOf(decisionId)).not.toContain(passage);
});
