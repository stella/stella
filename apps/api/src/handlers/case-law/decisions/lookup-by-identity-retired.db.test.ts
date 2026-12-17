import type { PGlite } from "@electric-sql/pglite";
import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import {
  caseLawDecisionAliases,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawSources,
} from "@/api/db/schema";
import { listCaseFileDocuments } from "@/api/handlers/case-law/decisions/case-file";
import { lookupDecisionsByIdentity } from "@/api/handlers/case-law/decisions/lookup-by-identity";
import { findDecisionIdsByIdentity } from "@/api/handlers/case-law/decisions/search";
import {
  citationKeyOf,
  normalizeDecisionIdentifierValueIn,
} from "@/api/handlers/case-law/ingestion/citation-extractor";
import { createSafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { resolvePublishedDecisionIdsByKeys } from "@/api/lib/case-law/resolve-decision-ids-by-keys";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

/**
 * A decision retired into its canonical copy (an alias names it) is that
 * decision, not a second candidate: every read that maps a reference to
 * decision ids (the identity lookup, search's identity branch, the case file
 * and the keyed resolver) answers with the canonical copy alone. Removing the
 * alias makes the row a candidate again, so the alias alone decides it.
 */

const PGLITE_BOOT_TIMEOUT_MS = 120_000;

const sourceId = createSafeId<"caseLawSource">();
const canonicalId = createSafeId<"caseLawDecision">();
const retiredId = createSafeId<"caseLawDecision">();

const COURT = "Nejvyšší soud";
const CASE_NUMBER = "29 Cdo 42/2003";
const CASE_NUMBER_KEY = normalizeDecisionIdentifierValueIn(
  "CZE",
  DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
  CASE_NUMBER,
);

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
      caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      languageGroupKey: group,
      slug,
      metadata: {},
    })),
  );
  await db.insert(caseLawDecisionIdentifiers).values(
    [canonicalId, retiredId].map((decisionId) => ({
      decisionId,
      type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      value: CASE_NUMBER,
      normalizedValue: CASE_NUMBER_KEY,
    })),
  );
}, PGLITE_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await client.close();
});

const docket = {
  kind: "docket",
  value: CASE_NUMBER,
  family: CASE_NUMBER,
  selector: { kind: "none" },
} as const;

/** Every reader's answer, as sorted ids, so one expectation covers them all. */
const namedIds = async () => {
  const lookup = await lookupDecisionsByIdentity({
    readingLanguages: ["cs"],
    caseLawDb,
    country: "CZE",
    locator: docket,
  });
  const search = await findDecisionIdsByIdentity({
    caseLawDb,
    country: "CZE",
    identity: { type: "identifier", jurisdiction: "CZE", ...docket },
  });
  const caseFile = await caseLawDb(
    async (tx) =>
      await listCaseFileDocuments({
        tx,
        decision: {
          caseNumber: CASE_NUMBER,
          caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
          country: "CZE",
          court: COURT,
          courtId: null,
          sourceId,
          language: "cs",
          languageGroupKey: "retired-canonical",
        },
      }),
  );
  if (caseFile === false) {
    return panic("The case file refused its first page");
  }
  const keyed = await resolvePublishedDecisionIdsByKeys(
    [CASE_NUMBER_KEY],
    caseLawDb,
  );
  if (keyed.isErr()) {
    return panic("The keyed resolver failed its read");
  }
  const sorted = (ids: readonly string[]) => ids.map(String).toSorted();
  return {
    lookup: sorted(lookup.map(({ id }) => id)),
    search: sorted(search),
    caseFile: sorted(caseFile.items.map(({ id }) => id)),
    keyed: sorted([...keyed.value.values()]),
  };
};

test("an aliased decision leaves every identity read, and returns with its alias gone", async () => {
  const both = [canonicalId, retiredId].map(String).toSorted();
  // Two holders leave the key ambiguous, so the keyed resolver names none.
  const unaliased = { lookup: both, search: both, caseFile: both, keyed: [] };
  expect(await namedIds()).toEqual(unaliased);

  await db.insert(caseLawDecisionAliases).values({
    retiredDecisionId: retiredId,
    canonicalDecisionId: canonicalId,
  });
  const canonical = [String(canonicalId)];
  expect(await namedIds()).toEqual({
    lookup: canonical,
    search: canonical,
    caseFile: canonical,
    keyed: canonical,
  });

  await db
    .delete(caseLawDecisionAliases)
    .where(eq(caseLawDecisionAliases.retiredDecisionId, retiredId));
  expect(await namedIds()).toEqual(unaliased);
});
