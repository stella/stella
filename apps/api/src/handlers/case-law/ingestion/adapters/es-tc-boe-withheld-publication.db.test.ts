import type { PGlite } from "@electric-sql/pglite";
import { panic } from "better-result";
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { storedDecisionReferenceIntent } from "@stll/api-contract/decision-query-intent";
import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import {
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawSearchDocuments,
  caseLawSources,
} from "@/api/db/schema";
import { decisionRecordQuery } from "@/api/handlers/case-law/decisions/get";
import {
  findDecisionIdsByIdentity,
  searchPostgresDecisions,
} from "@/api/handlers/case-law/decisions/search";
import { normalizeDecisionIdentifierValueIn } from "@/api/handlers/case-law/ingestion/citation-extractor";
import { createSafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { resetPublicCaseLawConfigForTesting } from "@/api/lib/case-law/public-case-law-config";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

// timeout: Boot the shared PGlite engine and complete schema before assertions.
setDefaultTimeout(120_000);

const SEARCH_TOKEN = "zqxboewithheldgate";
const sourceId = createSafeId<"caseLawSource">();
const withheldId = createSafeId<"caseLawDecision">();
const publishedId = createSafeId<"caseLawDecision">();

let client: PGlite;
let caseLawDb: CaseLawPublicReadDb;

beforeAll(async () => {
  client = await createTestPglite();
  const db = drizzle({ client });
  await client.exec(
    "CREATE TEXT SEARCH CONFIGURATION public.stella_unaccent (COPY = pg_catalog.simple)",
  );
  const readDb = async <T>(
    fn: (tx: CaseLawPublicReadTransaction) => Promise<T>,
  ) =>
    await withPublicLawReaderRole(db, async (roleTx) => {
      const adaptedTx = {
        select: roleTx.select.bind(roleTx),
        query: roleTx.query,
        execute: async (statement: Parameters<typeof roleTx.execute>[0]) => {
          const result = await roleTx.execute(statement);
          return Object.assign(result.rows, { rows: result.rows });
        },
      };
      // SAFETY: the role transaction supplies the select and SQL execution surfaces the reads use.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test handle stands in for a transaction
      const tx = adaptedTx as unknown as CaseLawPublicReadTransaction;
      return await fn(tx);
    });
  // SAFETY: brand-only wrapper; the reads never inspect the marker.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the branded handle carries no behaviour
  caseLawDb = readDb as unknown as CaseLawPublicReadDb;

  await db.insert(caseLawSources).values(
    caseLawSourceRow({
      id: sourceId,
      adapterKey: ADAPTER_KEYS.ES_TC_BOE,
      name: "Tribunal Constitucional (suplemento del BOE)",
    }),
  );

  await db.insert(caseLawDecisions).values([
    {
      id: withheldId,
      sourceId,
      sourceDocumentId: "BOE-A-2025-99301",
      caseNumber: "977/2025",
      court: "Tribunal Constitucional",
      country: "ESP",
      language: "es",
      languageGroupKey: `es-tc-boe-withheld-${withheldId}`,
      decisionType: "sentencia",
      decisionDate: "2025-06-09",
      metadata: {
        listedOnlyReason: "robots-disallowed",
        coverage: { text: "gap:publisher-withheld" },
        _stellaPartialObservation: {
          caseNumberIsPlaceholder: false,
          isListingOnly: true,
        },
      },
    },
    {
      id: publishedId,
      sourceId,
      sourceDocumentId: "BOE-A-2025-99302",
      caseNumber: "978/2025",
      court: "Tribunal Constitucional",
      country: "ESP",
      language: "es",
      languageGroupKey: `es-tc-boe-published-${publishedId}`,
      decisionType: "sentencia",
      decisionDate: "2025-06-09",
      fulltext: "Sentencia 978/2025 del Tribunal Constitucional.",
      metadata: {
        coverage: { text: "published-html" },
      },
    },
  ]);

  await db.insert(caseLawDecisionIdentifiers).values([
    {
      decisionId: withheldId,
      type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      value: "977/2025",
      normalizedValue: normalizeDecisionIdentifierValueIn(
        "ESP",
        DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        "977/2025",
      ),
    },
    {
      decisionId: publishedId,
      type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      value: "978/2025",
      normalizedValue: normalizeDecisionIdentifierValueIn(
        "ESP",
        DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        "978/2025",
      ),
    },
  ]);

  await db.insert(caseLawSearchDocuments).values([
    {
      decisionId: withheldId,
      language: "es",
      regconfig: "simple",
      searchableText: `${SEARCH_TOKEN} 977/2025`,
      tsv: sql`to_tsvector('simple', ${`${SEARCH_TOKEN} 977/2025`})`,
    },
    {
      decisionId: publishedId,
      language: "es",
      regconfig: "simple",
      searchableText: `${SEARCH_TOKEN} 978/2025`,
      tsv: sql`to_tsvector('simple', ${`${SEARCH_TOKEN} 978/2025`})`,
    },
  ]);
  resetPublicCaseLawConfigForTesting(caseLawDb);
});

afterAll(async () => {
  resetPublicCaseLawConfigForTesting();
  await client.close();
});

test("a robots-disallowed es-tc-boe entry stays unpublished on the decision page, in search and in lookup by number", async () => {
  const withheldPage = await caseLawDb(
    async (tx) => await decisionRecordQuery(tx, withheldId),
  );
  const publishedPage = await caseLawDb(
    async (tx) => await decisionRecordQuery(tx, publishedId),
  );
  expect(withheldPage).toHaveLength(0);
  expect(publishedPage.map(({ id }) => id)).toEqual([publishedId]);

  const withheldLookup = await findDecisionIdsByIdentity({
    caseLawDb,
    country: "ESP",
    identity: storedDecisionReferenceIntent("977/2025"),
  });
  const publishedLookup = await findDecisionIdsByIdentity({
    caseLawDb,
    country: "ESP",
    identity: storedDecisionReferenceIntent("978/2025"),
  });
  expect(withheldLookup).toEqual([]);
  expect(publishedLookup).toEqual([publishedId]);

  const search = await searchPostgresDecisions(
    { country: "ESP", query: SEARCH_TOKEN, limit: 10 },
    caseLawDb,
  );
  if (!("hits" in search)) {
    panic("Expected a search page");
  }
  expect(search.hits.map(({ decisionId }) => decisionId)).toEqual([
    publishedId,
  ]);
});
