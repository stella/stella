import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import {
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawSources,
  legislationDocuments,
  legislationSources,
} from "@/api/db/schema";
import { normalizeDecisionIdentifierIn } from "@/api/handlers/case-law/ingestion/citation-extractor";
import { createSafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { CITATION_DECISION_TYPE_HINT } from "@/api/lib/case-law/citation-decision-type-hint";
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
import { attachDocumentCitationLinks } from "./read-links";
import { resolveDocumentCitations } from "./resolve";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let caseLawDb: CaseLawPublicReadDb;
let legislationDb: LegislationReadDb;
let decisionReads = 0;
let statuteReads = 0;

const docket = "21 Cdo 1234/2020";
const decisionId = createSafeId<"caseLawDecision">();
const multilingualIds = [
  createSafeId<"caseLawDecision">(),
  createSafeId<"caseLawDecision">(),
  createSafeId<"caseLawDecision">(),
] as const;
const withdrawnDecisionId = createSafeId<"caseLawDecision">();
const statuteId = createSafeId<"legislationDocument">();
const newerStatuteId = createSafeId<"legislationDocument">();
const eli = "https://www.e-sbirka.cz/eli/cz/sb/2012/89";

const mentions = () =>
  extractDocumentCitations({
    text: `sp. zn. ${docket}`,
    jurisdictions: ["CZE"],
  }).occurrences;

const provision = () =>
  extractDocumentCitations({
    text: "§ 1 odst. 2 zákona č. 89/2012 Sb.",
    jurisdictions: ["CZE"],
  }).occurrences.filter((item) => item.kind === "provision");

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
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

  const czSource = caseLawSourceRow({ adapterKey: "cz-ns" });
  const euSource = caseLawSourceRow({ adapterKey: "eu-curia" });
  await db.insert(caseLawSources).values([czSource, euSource]);

  // Seed CZE unique published decision, 2 SVK competing decisions, and 1 CZE listing-only decision.
  for (const [index, country] of ["CZE", "SVK", "SVK", "CZE"].entries()) {
    const id = index === 0 ? decisionId : createSafeId<"caseLawDecision">();
    await db.insert(caseLawDecisions).values({
      id,
      sourceId: czSource.id,
      country,
      language: "cs",
      court: country === "CZE" ? "Nejvyšší soud" : "Najvyšší súd SR",
      caseNumber: docket,
      decisionDate: "2021-01-01",
      languageGroupKey: `ns-${String(index)}`,
      slug: `21-cdo-1234-2020-${String(index)}`,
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

  // Seed one EU judgment in three language manifestations sharing languageGroupKey.
  for (const [index, language] of (["cs", "en", "fr"] as const).entries()) {
    const id = multilingualIds[index];
    if (!id) {
      continue;
    }
    await db.insert(caseLawDecisions).values({
      id,
      sourceId: euSource.id,
      country: "EU",
      language,
      court: "Court of Justice",
      caseNumber: "C-156/21",
      ecli: "ECLI:EU:C:2022:97",
      decisionDate: "2022-02-16",
      languageGroupKey: "ecli:eu:c:2022:97",
      slug: `c-156-21-${language}`,
      metadata: {},
    });
    await db.insert(caseLawDecisionIdentifiers).values({
      decisionId: id,
      type: "ecli",
      value: "ECLI:EU:C:2022:97",
      normalizedValue: "euc202297",
    });
  }

  // Seed a decision that will be withdrawn after resolution.
  await db.insert(caseLawDecisions).values({
    id: withdrawnDecisionId,
    sourceId: czSource.id,
    country: "CZE",
    language: "cs",
    court: "Nejvyšší soud",
    caseNumber: "25 Cdo 400/2022",
    decisionDate: "2022-05-10",
    languageGroupKey: "ns-withdrawn",
    slug: "25-cdo-400-2022",
    metadata: {},
  });
  await db.insert(caseLawDecisionIdentifiers).values({
    decisionId: withdrawnDecisionId,
    type: "case-number",
    value: "25 Cdo 400/2022",
    normalizedValue: "25cdo/400/22",
  });

  // Seed Czech Civil Code in object-storage mode (astS3Key set, documentAst null) with two wordings.
  const sourceId = createSafeId<"legislationSource">();
  await db.insert(legislationSources).values({
    id: sourceId,
    adapterKey: "cz-esbirka",
    name: "e-Sbírka",
  });
  await db.insert(legislationDocuments).values([
    {
      id: statuteId,
      sourceId,
      eli,
      country: "CZE",
      language: "cs",
      slug: "obcansky-zakonik",
      title: "Zákon č. 89/2012 Sb., občanský zákoník",
      fulltext: "§ 1 Ustanovení soukromého práva.",
      documentType: "act",
      status: "historical",
      versionValidFrom: "2020-01-01",
      versionValidTo: "2024-12-31",
      expressionKind: "consolidation",
      windowDisposition: "effective",
      astS3Key: "legislation/cze/2012/89/v2020.zst",
      documentAst: null,
    },
    {
      id: newerStatuteId,
      sourceId,
      eli,
      country: "CZE",
      language: "cs",
      slug: "obcansky-zakonik",
      title: "Zákon č. 89/2012 Sb., občanský zákoník",
      fulltext: "§ 1 Ustanovení soukromého práva (aktuální znění).",
      documentType: "act",
      status: "current",
      versionValidFrom: "2025-01-01",
      versionValidTo: null,
      expressionKind: "consolidation",
      windowDisposition: "effective",
      astS3Key: "legislation/cze/2012/89/v2025.zst",
      documentAst: null,
    },
  ]);
});

afterAll(async () => {
  await client.close();
});

test("deduplicates repeated keys, scopes by jurisdiction, refuses ambiguous hits, and keeps unique hit despite unmatched type hint", async () => {
  const decision = mentions().find((item) => item.kind === "decision");
  if (!decision) {
    throw new Error("Expected a docket occurrence");
  }
  const before = decisionReads;
  const rows = (
    await resolveDocumentCitations(
      [
        decision,
        { ...decision, jurisdiction: "SVK" },
        { ...decision, jurisdiction: null },
        {
          ...decision,
          start: 200,
          citation: {
            ...decision.citation,
            citedDecisionTypeHint: CITATION_DECISION_TYPE_HINT.ORDER,
          },
        },
      ],
      { caseLawDb, legislationDb },
    )
  ).unwrap();
  expect(decisionReads - before).toBe(1);
  expect(rows.map((row) => row.resolution)).toEqual([
    "resolved",
    "ambiguous",
    "ambiguous",
    "resolved",
  ]);
  expect(rows.map((row) => row.decisionId)).toEqual([
    decisionId,
    null,
    null,
    decisionId,
  ]);
});

type StatedCase = {
  country?: "CZE" | "SVK";
  isListingOnly?: boolean;
  redactedAt?: Date;
  withIdentifier?: boolean;
};

/** A decision whose case number is stored as its key, before its identifiers. */
const insertStatedCase = async (
  caseNumber: string,
  {
    country = "CZE",
    isListingOnly = false,
    redactedAt,
    withIdentifier = false,
  }: StatedCase = {},
) => {
  const [source] = await db
    .select({ id: caseLawSources.id })
    .from(caseLawSources)
    .where(eq(caseLawSources.adapterKey, "cz-ns"));
  if (source === undefined) {
    throw new Error("Expected the seeded source");
  }
  const id = createSafeId<"caseLawDecision">();
  const key = normalizeDecisionIdentifierIn("CZE", {
    type: "case-number",
    value: caseNumber,
  });
  await db.insert(caseLawDecisions).values({
    id,
    sourceId: source.id,
    country,
    language: "cs",
    court: country === "CZE" ? "Nejvyšší soud" : "Najvyšší súd SR",
    caseNumber,
    citationKey: key,
    decisionDate: "2022-05-10",
    languageGroupKey: `stated-${id}`,
    slug: `stated-${id}`,
    metadata: isListingOnly
      ? {
          _stellaPartialObservation: {
            caseNumberIsPlaceholder: false,
            isListingOnly: true,
          },
        }
      : {},
    ...(redactedAt === undefined ? {} : { redactedAt }),
  });
  if (withIdentifier) {
    await db.insert(caseLawDecisionIdentifiers).values({
      decisionId: id,
      type: "case-number",
      value: caseNumber,
      normalizedValue: key,
    });
  }
  return id;
};

const resolveText = async (text: string) =>
  (
    await resolveDocumentCitations(
      extractDocumentCitations({ text, jurisdictions: ["CZ"] }).occurrences,
      { caseLawDb, legislationDb },
    )
  )
    .unwrap()
    .map(({ resolution, decisionId: found }) => ({ resolution, found }));

test("a decision is found by its stored case number before it has an identifier row", async () => {
  const id = await insertStatedCase("26 Cdo 501/2022");
  expect(await resolveText("sp. zn. 26 Cdo 501/2022")).toEqual([
    { resolution: "resolved", found: id },
  ]);
  // The same decision stated in both places is one candidate.
  const both = await insertStatedCase("26 Cdo 502/2022", {
    withIdentifier: true,
  });
  expect(await resolveText("sp. zn. 26 Cdo 502/2022")).toEqual([
    { resolution: "resolved", found: both },
  ]);
  // Two decisions are two, wherever each is stated.
  await insertStatedCase("26 Cdo 503/2022", { withIdentifier: true });
  await insertStatedCase("26 Cdo 503/2022");
  expect(await resolveText("sp. zn. 26 Cdo 503/2022")).toEqual([
    { resolution: "ambiguous", found: null },
  ]);
});

test.each<[string, string, StatedCase]>([
  ["withdrawn", "26 Cdo 504/2022", { redactedAt: new Date("2026-01-01") }],
  ["known from a list only", "26 Cdo 505/2022", { isListingOnly: true }],
  ["of another country", "26 Cdo 506/2022", { country: "SVK" }],
])(
  "a stored case number does not answer for a decision %s",
  async (_state, caseNumber, stated) => {
    await insertStatedCase(caseNumber, stated);
    expect(await resolveText(`sp. zn. ${caseNumber}`)).toEqual([
      { resolution: "unresolved", found: null },
    ]);
  },
);

test("a collection entry finds its decision without a court named beside it", async () => {
  const entry = "č. 2018/2010 Sb. NSS";
  const id = await insertStatedCase("3 Ads 110/2009");
  await db.insert(caseLawDecisionIdentifiers).values({
    decisionId: id,
    type: "reporter-citation",
    value: entry,
    normalizedValue: normalizeDecisionIdentifierIn("CZE", {
      type: "reporter-citation",
      value: entry,
    }),
  });
  expect(await resolveText(`Srov. ${entry}.`)).toEqual([
    { resolution: "resolved", found: id },
  ]);
});

test("collapses three language manifestations of one judgment into a single resolved work", async () => {
  const euMentions = extractDocumentCitations({
    text: "Podle rozsudku C-156/21, ECLI:EU:C:2022:97.",
    jurisdictions: ["CZ"],
  }).occurrences;
  const rows = (
    await resolveDocumentCitations(euMentions, { caseLawDb, legislationDb })
  ).unwrap();
  expect(rows.length).toBeGreaterThanOrEqual(1);
  for (const row of rows) {
    expect(row.resolution).toBe("resolved");
    expect(
      row.decisionId !== null && multilingualIds.includes(row.decisionId),
    ).toBe(true);
  }
});

test("resolves published act from Postgres even when AST is in object storage, and read-time links open current wording", async () => {
  const items = provision();
  expect(items).toHaveLength(1);
  const before = statuteReads;
  const resolved = (
    await resolveDocumentCitations(items, {
      legislationDb,
      caseLawDb,
      asOf: "2023-01-01",
    })
  ).unwrap();
  expect(statuteReads - before).toBe(1);
  expect(resolved.at(0)).toMatchObject({
    resolution: "resolved",
    legislationDocumentId: statuteId,
    eli,
    anchor: "par_1-odst_2",
  });

  // At read time, links open the current wording (newerStatuteId / canonical slug) plus heading anchor.
  const linked = await attachDocumentCitationLinks(
    resolved.map((row, ordinal) => ({
      ordinal,
      kind: row.kind,
      rawText: row.rawText,
      start: row.start,
      end: row.end,
      page: 1,
      jurisdiction: row.jurisdiction,
      eli: row.kind === "provision" ? row.eli : null,
      anchor: row.kind === "provision" ? row.anchor : null,
      resolution: row.resolution,
      decisionId: row.decisionId,
      legislationDocumentId: row.legislationDocumentId,
    })),
    { caseLawDb, legislationDb },
  );
  expect(linked.at(0)).toMatchObject({
    resolution: "resolved",
    legislationDocumentId: newerStatuteId,
    readerPath: "/law/cze/statutes/obcansky-zakonik#par_1",
  });
});

test("withdrawn decisions yield no link and no decisionId at read time", async () => {
  const beforeWithdraw = await attachDocumentCitationLinks(
    [
      {
        ordinal: 0,
        kind: "decision",
        rawText: "25 Cdo 400/2022",
        start: 0,
        end: 15,
        page: 1,
        jurisdiction: "CZE",
        eli: null,
        anchor: null,
        resolution: "resolved",
        decisionId: withdrawnDecisionId,
        legislationDocumentId: null,
      },
    ],
    { caseLawDb, legislationDb },
  );
  expect(beforeWithdraw.at(0)).toMatchObject({
    resolution: "resolved",
    decisionId: withdrawnDecisionId,
    readerPath: "/law/cze/cases/nejvyssi-soud/25-cdo-400-2022",
  });

  await db
    .update(caseLawDecisions)
    .set({ redactedAt: new Date("2026-06-01T00:00:00Z") })
    .where(eq(caseLawDecisions.id, withdrawnDecisionId));

  const afterWithdraw = await attachDocumentCitationLinks(
    [
      {
        ordinal: 0,
        kind: "decision",
        rawText: "25 Cdo 400/2022",
        start: 0,
        end: 15,
        page: 1,
        jurisdiction: "CZE",
        eli: null,
        anchor: null,
        resolution: "resolved",
        decisionId: withdrawnDecisionId,
        legislationDocumentId: null,
      },
    ],
    { caseLawDb, legislationDb },
  );
  expect(afterWithdraw.at(0)).toMatchObject({
    resolution: "unresolved",
    decisionId: null,
    readerPath: null,
  });
});

test("a failed public read returns Err and oversized input does not query the corpus", async () => {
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
