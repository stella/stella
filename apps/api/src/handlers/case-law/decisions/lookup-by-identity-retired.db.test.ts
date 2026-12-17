import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import {
  caseLawDecisionAliases,
  caseLawDecisions,
  caseLawSources,
} from "@/api/db/schema";
import { lookupDecisionsByIdentity } from "@/api/handlers/case-law/decisions/lookup-by-identity";
import { citationKeyOf } from "@/api/handlers/case-law/ingestion/citation-extractor";
import { createSafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

/**
 * A decision retired into its canonical copy (an alias names it) is that
 * decision, not a second candidate: the identity lookup lists only the
 * canonical copy. Removing the alias makes the row a candidate again, so the
 * alias alone decides it.
 */

const PGLITE_BOOT_TIMEOUT_MS = 120_000;

const sourceId = createSafeId<"caseLawSource">();
const canonicalId = createSafeId<"caseLawDecision">();
const retiredId = createSafeId<"caseLawDecision">();

const COURT = "Nejvyšší soud";
const CASE_NUMBER = "29 Cdo 42/2003";

let client: PGlite;
let db: ReturnType<typeof drizzle>;
let caseLawDb: CaseLawPublicReadDb;

// timeout: booting the full PGlite schema can exceed the default hook budget.
beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  const readDb = async <T>(
    read: (tx: CaseLawPublicReadTransaction) => Promise<T>,
  ) =>
    await withPublicLawReaderRole(db, async (roleTx) => {
      // SAFETY: the role transaction supplies the select surface the reads use.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test handle stands in for a transaction
      const tx = roleTx as unknown as CaseLawPublicReadTransaction;
      return await read(tx);
    });
  // SAFETY: brand-only wrapper around the read-role transaction helper.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the branded handle carries no behaviour
  caseLawDb = readDb as unknown as CaseLawPublicReadDb;

  await db
    .insert(caseLawSources)
    .values(caseLawSourceRow({ adapterKey: "retired", id: sourceId }));
  // The same decision stored twice, as a collection and its host publish it.
  await db.insert(caseLawDecisions).values(
    [
      { id: canonicalId, slug: "29-cdo-42-2003", group: "retired-canonical" },
      { id: retiredId, slug: "29-cdo-42-2003-1", group: "retired-copy" },
    ].map(({ id, slug, group }) => ({
      id,
      sourceId,
      caseNumber: CASE_NUMBER,
      citationKey: citationKeyOf(CASE_NUMBER),
      court: COURT,
      country: "CZE",
      decisionDate: "2004-09-29",
      language: "cs",
      languageGroupKey: group,
      slug,
      metadata: {},
    })),
  );
}, PGLITE_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await client.close();
});

const lookedUpIds = async () =>
  (
    await lookupDecisionsByIdentity({
      readingLanguages: ["cs"],
      caseLawDb,
      country: "CZE",
      locator: {
        kind: "docket",
        value: CASE_NUMBER,
        family: CASE_NUMBER,
        selector: { kind: "none" },
      },
    })
  )
    .map(({ id }) => id)
    .toSorted();

test("an aliased decision leaves the identity lookup, and returns with its alias gone", async () => {
  const both = [canonicalId, retiredId].toSorted();
  expect(await lookedUpIds()).toEqual(both);

  await db.insert(caseLawDecisionAliases).values({
    retiredDecisionId: retiredId,
    canonicalDecisionId: canonicalId,
  });
  expect(await lookedUpIds()).toEqual([canonicalId]);

  await db
    .delete(caseLawDecisionAliases)
    .where(eq(caseLawDecisionAliases.retiredDecisionId, retiredId));
  expect(await lookedUpIds()).toEqual(both);
});
