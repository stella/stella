import { afterAll, beforeAll, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";

import {
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawSources,
  legislationDocuments,
  legislationSources,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import type {
  LegislationReadDb,
  LegislationReadTransaction,
} from "@/api/lib/legislation-public-read-db";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

import { extractDocumentCitations } from "./extract";
import { resolveDocumentCitations } from "./resolve";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let caseLawDb: CaseLawPublicReadDb;
let legislationDb: LegislationReadDb;
let decisionReads = 0;
let statuteReads = 0;
const docket = "21 Cdo 1234/2020";
const decisionId = createSafeId<"caseLawDecision">();
const statuteId = createSafeId<"legislationDocument">();
const eli = "https://www.e-sbirka.cz/eli/cz/sb/2012/89";
const mentions = () =>
  extractDocumentCitations({
    text: `sp. zn. ${docket}`,
    jurisdictions: ["CZE"],
  }).occurrences;
const provision = () =>
  extractDocumentCitations({
    text: "§ 1 zákona č. 89/2012 Sb.",
    jurisdictions: ["CZE"],
  }).occurrences.filter((item) => item.kind === "provision");

beforeAll(async () => {
  client = await createTestPglite();
  const db = drizzle({ client });
  caseLawDb = asTestRaw<CaseLawPublicReadDb>(
    async <T>(read: (tx: CaseLawPublicReadTransaction) => Promise<T>) => {
      decisionReads++;
      return await withPublicLawReaderRole(
        db,
        async (tx) => await read(asTestRaw(tx)),
      );
    },
  );
  legislationDb = async (read) => {
    statuteReads++;
    return await withPublicLawReaderRole(
      db,
      async (tx) => await read(asTestRaw<LegislationReadTransaction>(tx)),
    );
  };
  const source = caseLawSourceRow({ adapterKey: "cz-ns" });
  await db.insert(caseLawSources).values(source);
  for (const [index, country] of ["CZE", "SVK", "SVK", "CZE"].entries()) {
    const id = index === 0 ? decisionId : createSafeId<"caseLawDecision">();
    await db.insert(caseLawDecisions).values({
      id,
      sourceId: source.id,
      country,
      language: "cs",
      court: "Test Court",
      caseNumber: docket,
      decisionDate: "2021-01-01",
      languageGroupKey: `test-${String(index)}`,
      slug: `test-${String(index)}`,
      metadata:
        index === 3
          ? {
              _stellaPartialObservation: {
                caseNumberIsPlaceholder: false,
                isListingOnly: true,
              },
            }
          : {},
    });
    await db.insert(caseLawDecisionIdentifiers).values({
      decisionId: id,
      type: "case-number",
      value: docket,
      normalizedValue: "21cdo/1234/20",
    });
  }
  const sourceId = createSafeId<"legislationSource">();
  await db.insert(legislationSources).values({
    id: sourceId,
    adapterKey: "document-citation-test",
    name: "Example statute",
  });
  await db.insert(legislationDocuments).values({
    id: statuteId,
    sourceId,
    eli,
    country: "CZE",
    language: "cs",
    title: "Test statute",
    fulltext: "Example.",
    documentType: "act",
    status: "current",
    versionValidFrom: "2020-01-01",
    versionValidTo: null,
    expressionKind: "consolidation",
    windowDisposition: "effective",
    documentAst: {
      version: 1,
      source: { system: "test", documentId: "", webUrl: "", printUrl: "" },
      metadata: {
        caseNumber: null,
        ecli: null,
        court: null,
        decisionDate: null,
        decisionType: null,
        keywords: [],
        statutes: [],
      },
      blocks: [
        {
          id: "b-1",
          anchorId: "par_1-odst_2",
          type: "paragraph",
          inlines: [{ type: "text", text: "Example." }],
          plainText: "Example.",
        },
      ],
    },
  });
});
afterAll(async () => {
  await client.close();
});

test("deduplicates repeated keys, scopes the same docket by jurisdiction, and refuses ambiguous hits", async () => {
  const decision = mentions().find((item) => item.kind === "decision");
  if (!decision) {
    throw new Error("Expected a test docket");
  }
  const before = decisionReads;
  const rows = (
    await resolveDocumentCitations(
      [
        decision,
        { ...decision, jurisdiction: "SVK" },
        { ...decision, jurisdiction: null },
        { ...decision, start: 200 },
      ],
      { caseLawDb, legislationDb },
    )
  ).unwrap();
  expect(decisionReads - before).toBe(1);
  expect(rows.map((row) => row.resolution)).toEqual([
    "resolved",
    "ambiguous",
    "unresolved",
    "resolved",
  ]);
  expect(rows.map((row) => row.decisionId)).toEqual([
    decisionId,
    null,
    null,
    decisionId,
  ]);
  expect(rows.map((row) => row.readerPath)).toEqual([
    "/law/cze/cases/test-court/test-0",
    null,
    null,
    "/law/cze/cases/test-court/test-0",
  ]);
});

test("checks the cited provision against the applicable text and keeps repeated anchors in order", async () => {
  const item = provision().at(0);
  if (!item) {
    throw new Error("Expected an explicit provision");
  }
  const before = statuteReads;
  const rows = (
    await resolveDocumentCitations(
      [
        item,
        { ...item, anchor: "par_10" },
        { ...item, anchor: "par_1-odst_2" },
      ],
      { legislationDb, caseLawDb, asOf: "2023-01-01" },
    )
  ).unwrap();
  expect(statuteReads - before).toBe(1);
  expect(rows.map((row) => row.legislationDocumentId)).toEqual([
    statuteId,
    null,
    statuteId,
  ]);
  expect(rows.at(0)?.readerPath).toEndWith("#par_1");
  const earlier = (
    await resolveDocumentCitations([item], {
      legislationDb,
      caseLawDb,
      asOf: "2019-01-01",
    })
  ).unwrap();
  expect(earlier.at(0)?.resolution).toBe("unresolved");
});

test("a failed public read is not a confident miss and oversized input does not query the corpus", async () => {
  const items = mentions();
  const failed = await resolveDocumentCitations(items, {
    caseLawDb: asTestRaw<CaseLawPublicReadDb>(async () => {
      throw new Error("offline");
    }),
  });
  expect(failed.isErr()).toBe(true);
  const before = decisionReads;
  const excess = await resolveDocumentCitations(
    Array.from({ length: 201 }, () => items).flat(),
    { caseLawDb },
  );
  expect(excess.isErr()).toBe(true);
  expect(decisionReads).toBe(before);
});

test("a public version without a database AST leaves the reference unresolved", async () => {
  const withoutBlocks: LegislationReadDb = async (read) =>
    await legislationDb(async (tx) => {
      const result = await read(tx);
      if (Array.isArray(result)) {
        for (const row of result) {
          Object.assign(row, { documentAst: null });
        }
      }
      return result;
    });
  const rows = (
    await resolveDocumentCitations(provision(), {
      legislationDb: withoutBlocks,
      caseLawDb,
      asOf: "2023-01-01",
    })
  ).unwrap();
  expect(rows.at(0)?.resolution).toBe("unresolved");
  expect(rows.at(0)?.readerPath).toBeNull();
});
