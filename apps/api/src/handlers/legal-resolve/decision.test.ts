import { panic, Result } from "better-result";
import { describe, expect, expectTypeOf, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import { noDecisionReviewFound } from "@stll/api-contract/case-law-reviews";
import { czNsCollectionIdentifierValues } from "@stll/api-contract/cz-ns-collection-citation";
import type { DecisionIdentityRead } from "@stll/api-contract/decision-query-intent";
import { legalResolveResponseSchema } from "@stll/api-contract/legal-resolve";
import { parseCaseLawDecisionAst } from "@stll/legal-ast/case-law-reader";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { assertProperty } from "@stll/property-testing";

import {
  type DecisionIdentityRow,
  docketFamilyCitationKeys,
  type lookupDecisionsByIdentity,
} from "@/api/handlers/case-law/decisions/lookup-by-identity";
import type { readDecisionReaderSource } from "@/api/handlers/case-law/decisions/reader";
import { ecjCaseNumber } from "@/api/handlers/case-law/ingestion/adapters/eu-ecj";
import { bareCitationKey } from "@/api/handlers/case-law/ingestion/citation-extractor";
import {
  admitLawRead,
  type LawReadAdmission,
} from "@/api/handlers/legal-resolve/admission";
import { resolveDecision } from "@/api/handlers/legal-resolve/decision";
import { createSafeId } from "@/api/lib/branded-types";
import { buildCaseLawDecisionUrl } from "@/api/lib/legal-search/public-law-app-urls";
import { parseAuthProviderId } from "@/api/lib/safe-id-boundaries";
import { MCP_CONTENT_MAX_CHARS, toPlainCorpusText } from "@/api/mcp/tool-utils";

const organizationId =
  parseAuthProviderId<"organization">("organization") ??
  panic("Fixture organization id is invalid");
const admissionResult = admitLawRead({
  organizationId,
  publicLawEnabled: () => true,
});
const admission = Result.isOk(admissionResult)
  ? admissionResult.value
  : panic("Fixture law read was not admitted");

test("requires a law-read admission at compile time", () => {
  type Options = Parameters<typeof resolveDecision>[0];
  expectTypeOf<Options["admission"]>().toEqualTypeOf<LawReadAdmission>();
  expectTypeOf<{
    country: string;
    identifier: string;
  }>().not.toExtend<Options>();
});

const row = (caseNumber = "3 Afs 41/2008 - 98") =>
  ({
    id: createSafeId<"caseLawDecision">(),
    caseNumber,
    caseNumberType: "case-number",
    country: "CZE",
    court: "Nejvyšší správní soud",
    courtAbbreviation: "NSS",
    decisionDate: "2008-10-30",
    decisionType: "rozsudek",
    decisionTypeKind: "judgment",
    ecli: "ECLI:CZ:NSS:2008:3.AFS.41.2008.98",
    identifiers: [],
    language: "cs",
    languageAlternates: [],
    slug: "/case/example",
  }) satisfies DecisionIdentityRow;

const lookupRows = (rows: DecisionIdentityRow[]) => async () => rows;

const decisionAst = (texts = ["Text"], numbered = false) =>
  ({
    version: 1,
    source: {
      system: "legal-resolve-test",
      documentId: "decision",
      webUrl: "",
      printUrl: "",
    },
    metadata: {
      caseNumber: "3 Afs 41/2008 - 98",
      ecli: "ECLI:CZ:NSS:2008:3.AFS.41.2008.98",
      court: "Nejvyšší správní soud",
      decisionDate: "2008-10-30",
      decisionType: null,
      keywords: [],
      statutes: [],
    },
    blocks: texts.map((text, index) => ({
      type: "paragraph",
      id: `paragraph-${String(index + 1)}`,
      anchorId: `paragraph-${String(index + 1)}`,
      plainText: text,
      inlines: [{ type: "text", text }],
      ...(numbered ? { number: index + 1 } : {}),
    })),
  }) satisfies DocumentAst;

const readableDecision: typeof readDecisionReaderSource = async ({
  decisionId,
}) => ({
  status: "read",
  decision: {
    extractionWarnings: [],
    bodySource: { textSource: "host" },
    id: decisionId,
    appealReviews: noDecisionReviewFound(),
    caseNumber: row().caseNumber,
    caseNumberType: row().caseNumberType,
    courtAbbreviation: row().courtAbbreviation,
    courtTier: "supreme",
    court: row().court,
    country: row().country,
    decisionDate: row().decisionDate,
    ecli: row().ecli,
    language: row().language,
    languageAlternates: row().languageAlternates,
    slug: row().slug,
  },
  textAccess: "readable",
  ast: decisionAst(),
  citationAnchors: [],
  provisionAnchors: [],
  provisionStatus: null,
  referenceNextCursor: null,
});

const readableDecisionWith =
  (ast: DocumentAst): typeof readDecisionReaderSource =>
  async ({ decisionId }) => {
    const base = await readableDecision({
      decisionId,
      phase: "blocks",
      audience: "model",
      surface: "search",
    });
    if (base?.status !== "read") {
      return panic("Fixture decision is not readable");
    }
    return { ...base, ast };
  };

const missingDecision: typeof readDecisionReaderSource = async () => null;

const licensedDecision: typeof readDecisionReaderSource = async ({
  decisionId,
}) => {
  const readable = await readableDecision({
    decisionId,
    phase: "blocks",
    audience: "model",
    surface: "search",
  });
  if (readable?.status !== "read") {
    return panic("Fixture decision is not readable");
  }
  return { ...readable, textAccess: "withheld", ast: null };
};

const bodylessDecision: typeof readDecisionReaderSource = async (options) => {
  const withheld = await licensedDecision(options);
  if (withheld?.status !== "read") {
    return panic("Fixture decision is not readable");
  }
  return { ...withheld, textAccess: "unavailable" };
};

/** A coverage snapshot that could not be read. */
const noCoverage = async () => await Promise.resolve(null);

describe("decision legal resolution", () => {
  test("returns every non-resolved envelope status", async () => {
    expect(
      await resolveDecision({
        readingLanguages: ["en"],
        admission,
        country: "CZE",
        identifier: "   ",
      }),
    ).toEqual({
      status: "incomplete_identifier",
      missing: ["identifier"],
    });
    expect(
      await resolveDecision({
        readingLanguages: ["en"],
        admission,
        country: "FRA",
        identifier: "ECLI:FR:CCASS:2024:1",
      }),
    ).toEqual({
      status: "country_unavailable",
    });
    // A code that names no country answers like the law route does.
    expect(
      await resolveDecision({
        readingLanguages: ["en"],
        admission,
        country: "XX",
        identifier: "3 Afs 41/2008 - 98",
      }),
    ).toEqual({
      status: "country_unavailable",
    });
    expect(
      await resolveDecision({
        readingLanguages: ["en"],
        admission,
        country: "CZE",
        identifier: "ECLI:CZ:NSS:2008:3.AFS.41.2008.98",
        dependencies: {
          readCoverage: noCoverage,
          lookup: lookupRows([]),
        },
      }),
    ).toMatchObject({
      status: "not_found",
      reason: "no_exact_identity",
      coverage: { status: "unavailable" },
    });
    expect(
      await resolveDecision({
        readingLanguages: ["en"],
        admission,
        country: "CZE",
        identifier: "3 Afs 41/2008 - 98",
        dependencies: {
          readCoverage: noCoverage,
          lookup: lookupRows([row(), row()]),
        },
      }),
    ).toMatchObject({
      status: "ambiguous",
      candidates: [
        { decisionId: expect.any(String), readerUrl: expect.any(String) },
        { decisionId: expect.any(String), readerUrl: expect.any(String) },
      ],
    });
  });

  test("says what the reconciled listing knows about a decision it did not find", async () => {
    const regional = {
      adapterKey: "cz-regional",
      name: "Okresní, krajské a vrchní soudy",
      decisionYearFrom: 2006,
      decisionYearTo: 2026,
      knownGaps: {
        type: "reconciled" as const,
        summary: { missing: 0, shortSlices: 0, unlistedSlices: 0 },
        years: [2024, 2025, 2026].map((year) => ({
          year,
          type: "complete" as const,
        })),
      },
      courts: [{ court: "Vrchní soud v Olomouci" }],
    };
    const result = await resolveDecision({
      readingLanguages: ["en"],
      admission,
      country: "CZE",
      identifier: "Vrchní soud v Olomouci 5 Cmo 174/2025",
      dependencies: {
        lookup: lookupRows([]),
        readCoverage: async () =>
          await Promise.resolve({
            generatedAt: "2026-11-17T19:00:00.000Z",
            countries: [{ country: "CZE", sources: [regional] }],
          }),
      },
    });
    expect(v.parse(legalResolveResponseSchema, result)).toMatchObject({
      status: "not_found",
      reason: "no_exact_identity",
      hint: "No stored entry matched this identifier. Publisher listing reconciliation with the corpus as of 2026-11-17T19:00:00.000Z: cz-regional 2025–2026 (reconciled). Check the identifier, alternate references and the publisher's records.",
      coverage: {
        status: "read",
        asOf: "2026-11-17T19:00:00.000Z",
        sources: [
          {
            verdict: "listing_reconciled",
            source: "cz-regional",
            sourceName: "Okresní, krajské a vrchní soudy",
            years: { from: 2025, to: 2026 },
          },
        ],
      },
    });
  });

  test("returns identity and text status for an exact identity, never the text", async () => {
    const result = await resolveDecision({
      readingLanguages: ["en"],
      admission,
      country: "CZE",
      identifier: "3 Afs 41/2008 - 98",
      dependencies: {
        readCoverage: noCoverage,
        lookup: lookupRows([row()]),
        read: readableDecision,
      },
    });
    expect(result).toMatchObject({
      status: "resolved",
      document: {
        kind: "decision",
        decisionId: expect.any(String),
        identityMatch: "exact",
        appealReviews: noDecisionReviewFound(),
        text: { status: "readable", charCount: expect.any(Number) },
      },
    });
    if (result.status === "resolved" && result.document.kind === "decision") {
      expect(result.document.readerUrl).toBe(
        buildCaseLawDecisionUrl({
          caseNumber: row().caseNumber,
          country: row().country,
          court: row().court,
          decisionId: result.document.decisionId,
          language: row().language,
          languageAlternates: row().languageAlternates,
          slug: row().slug,
        }),
      );
    }
  });

  test("legal-resolve.decision-identity-carries-no-text", async () => {
    await assertProperty(
      "legal-resolve.decision-identity-carries-no-text",
      fc.asyncProperty(
        fc.array(
          fc.string({ minLength: 1, maxLength: MCP_CONTENT_MAX_CHARS + 20 }),
          {
            minLength: 1,
            maxLength: 4,
          },
        ),
        // Court-numbered paragraphs are served with their number, which the
        // count has to include the way read_case_law_decision's charCount does.
        fc.boolean(),
        async (texts, numbered) => {
          const source = decisionAst(texts, numbered);
          const parsed = parseCaseLawDecisionAst(source)?.blocks ?? [];
          const served = toPlainCorpusText({ blocks: parsed, fulltext: null });
          const result = await resolveDecision({
            readingLanguages: ["en"],
            admission,
            country: "CZE",
            identifier: "3 Afs 41/2008 - 98",
            dependencies: {
              readCoverage: noCoverage,
              lookup: lookupRows([row()]),
              read: readableDecisionWith(source),
            },
          });
          if (
            result.status !== "resolved" ||
            result.document.kind !== "decision"
          ) {
            panic("Expected a resolved decision");
          }
          expect(result.document.text).toEqual(
            served === null
              ? { status: "unavailable" }
              : { status: "readable", charCount: served.length },
          );
        },
      ),
    );
  });

  test("a decision without a body is unavailable whatever its licence", async () => {
    const result = await resolveDecision({
      readingLanguages: ["en"],
      admission,
      country: "CZE",
      identifier: "3 Afs 41/2008 - 98",
      dependencies: {
        readCoverage: noCoverage,
        lookup: lookupRows([row()]),
        read: bodylessDecision,
      },
    });
    expect(result).toMatchObject({
      status: "resolved",
      document: { text: { status: "unavailable" } },
    });
  });

  test("marks only licensed text as withheld", async () => {
    const result = await resolveDecision({
      readingLanguages: ["en"],
      admission,
      country: "CZE",
      identifier: "3 Afs 41/2008 - 98",
      dependencies: {
        readCoverage: noCoverage,
        lookup: lookupRows([row()]),
        read: licensedDecision,
      },
    });
    expect(result).toMatchObject({
      status: "resolved",
      document: {
        kind: "decision",
        court: expect.any(String),
        text: { status: "withheld", reason: "licence" },
      },
    });
  });

  test("finds the one decision a bare docket matches, even in a file that can hold more", async () => {
    const result = await resolveDecision({
      readingLanguages: ["en"],
      admission,
      country: "CZE",
      identifier: "3 Afs 41/2008",
      dependencies: {
        readCoverage: noCoverage,
        lookup: lookupRows([row()]),
        read: readableDecision,
      },
    });
    expect(result).toMatchObject({
      status: "resolved",
      document: {
        kind: "decision",
        caseNumber: "3 Afs 41/2008 - 98",
        // The number names the file; the file may hold more than is stored.
        identityMatch: "only_held",
      },
    });
  });

  test("finds the one decision whose file matches when its sheet is not recorded", async () => {
    const unsheeted = { ...row("3 Afs 41/2008"), ecli: null };
    const result = await resolveDecision({
      readingLanguages: ["en"],
      admission,
      country: "CZE",
      identifier: "3 Afs 41/2008 - 98",
      dependencies: {
        readCoverage: noCoverage,
        lookup: lookupRows([unsheeted]),
        read: readableDecision,
      },
    });
    expect(result).toMatchObject({
      status: "resolved",
      document: {
        kind: "decision",
        decisionId: unsheeted.id,
        identityMatch: "sheet_unchecked",
      },
    });
  });

  test("leaves the same docket at two courts ambiguous, listing both", async () => {
    const brno = {
      ...row("22 Ad 11/2023"),
      court: "Krajský soud v Brně",
      courtAbbreviation: "KSBR",
      ecli: null,
    };
    const ostrava = {
      ...row("22 Ad 11/2023"),
      court: "Krajský soud v Ostravě",
      courtAbbreviation: "KSOS",
      ecli: null,
    };
    expect(
      await resolveDecision({
        readingLanguages: ["en"],
        admission,
        country: "CZE",
        identifier: "22 Ad 11/2023",
        dependencies: {
          readCoverage: noCoverage,
          lookup: lookupRows([brno, ostrava]),
        },
      }),
    ).toMatchObject({
      status: "ambiguous",
      candidates: [
        { decisionId: brno.id, label: expect.stringContaining("Brně") },
        { decisionId: ostrava.id, label: expect.stringContaining("Ostravě") },
      ],
    });
  });

  test("tells a judgment from the order on the same docket", async () => {
    // One CJEU docket holds both, from the same court; before the kind was
    // in the label the two candidates differed only by date.
    const eu = {
      ...row("C-144/04"),
      country: "EU",
      court: "Court of Justice",
      courtAbbreviation: null,
      language: "en",
    };
    const order = {
      ...eu,
      id: createSafeId<"caseLawDecision">(),
      decisionDate: "2005-06-30",
      decisionType: "order",
      decisionTypeKind: "order" as const,
      ecli: "ECLI:EU:C:2005:420",
    };
    const judgment = {
      ...eu,
      decisionDate: "2005-11-22",
      decisionType: "judgment",
      ecli: "ECLI:EU:C:2005:709",
    };
    expect(
      await resolveDecision({
        readingLanguages: ["en"],
        admission,
        country: "EU",
        identifier: "C-144/04",
        dependencies: {
          readCoverage: noCoverage,
          lookup: lookupRows([order, judgment]),
        },
      }),
    ).toMatchObject({
      status: "ambiguous",
      candidates: [
        {
          decisionId: order.id,
          label: "Court of Justice, order, 2005-06-30",
        },
        {
          decisionId: judgment.id,
          label: "Court of Justice, judgment, 2005-11-22",
        },
      ],
    });
  });

  test("candidate labels retain the deciding senate, printed reference and typed reporter citations", async () => {
    const docket = "5 As 104/2013";
    const referral = {
      ...row(docket),
      ecli: null,
      decisionType: "usnesení",
      decisionTypeKind: "order" as const,
      decisionDate: "2015-04-01",
      publishedCaseNumber: `${docket}-22`,
    };
    const extended = {
      ...row(docket),
      ecli: null,
      decisionType: "usnesení",
      decisionTypeKind: "order" as const,
      decisionDate: "2016-11-16",
      senate: "rozšířený senát",
      publishedCaseNumber: `${docket}-46`,
      identifiers: [
        {
          type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
          value: "3528/2017 Sb. NSS",
        },
        {
          type: DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
          value: "3528/2017 Sb. NSS",
        },
        { type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER, value: "RS 1/2015" },
      ],
    };
    const answer = await resolveDecision({
      readingLanguages: ["en"],
      admission,
      country: "CZE",
      identifier: docket,
      dependencies: {
        readCoverage: noCoverage,
        lookup: lookupRows([referral, extended]),
      },
    });
    expect(answer).toMatchObject({
      status: "ambiguous",
      candidates: [
        { label: `Nejvyšší správní soud, usnesení, 2015-04-01, ${docket}-22` },
        {
          label: `Nejvyšší správní soud, usnesení, rozšířený senát, 2016-11-16, ${docket}-46, 3528/2017 Sb. NSS`,
        },
      ],
    });
    expect(v.safeParse(legalResolveResponseSchema, answer).success).toBe(true);
    expect(
      await resolveDecision({
        readingLanguages: ["en"],
        admission,
        country: "CZE",
        identifier: extended.publishedCaseNumber,
        dependencies: {
          readCoverage: noCoverage,
          lookup: lookupRows([referral, extended]),
          read: readableDecision,
        },
      }),
    ).toMatchObject({
      status: "resolved",
      document: { decisionId: extended.id },
    });
  });

  test.each(["primary", "parallel"] as const)(
    "a full reference resolves its ECLI sheet among bare-docket siblings (%s ECLI)",
    async (storage) => {
      const docket = "8 As 40/2020";
      const siblings = [32, 46, 61].map((sheet) => {
        const ecli = `ECLI:CZ:NSS:2021:8.As.40.2020.${String(sheet)}`;
        return {
          ...row(docket),
          ecli: storage === "primary" ? ecli : null,
          identifiers:
            storage === "parallel"
              ? [{ type: DECISION_IDENTIFIER_TYPES.ECLI, value: ecli }]
              : [],
          sheet,
        };
      });
      for (const sibling of siblings) {
        expect(
          await resolveDecision({
            readingLanguages: ["en"],
            admission,
            country: "CZE",
            identifier: `${docket}-${String(sibling.sheet)}`,
            dependencies: {
              readCoverage: noCoverage,
              lookup: lookupRows(siblings),
              read: readableDecision,
            },
          }),
        ).toMatchObject({
          status: "resolved",
          document: { decisionId: sibling.id },
        });
      }
    },
  );

  test("resolves a Court of Justice case by the docket its adapter stores", async () => {
    // Before 1989 the Court numbered cases without a letter; the adapter
    // stores the docket as the publisher states it, and a reader copies it.
    for (const [celex, statement] of [
      ["61978CJ0120", "Case 120/78."],
      ["61955CJ0008", "Case 8-55."],
      ["62022CJ0128", "Case C-128/22"],
    ] as const) {
      const caseNumber = ecjCaseNumber(celex, [statement]);
      const stored = {
        ...row(caseNumber),
        country: "EU",
        court: "Court of Justice",
        courtAbbreviation: null,
        ecli: null,
        language: "en",
      };
      // The read side of the stored row: the key ingestion writes for its
      // docket is one the reference's family is looked up under.
      const lookup: typeof lookupDecisionsByIdentity = async ({ locator }) =>
        locator.kind === "docket" &&
        docketFamilyCitationKeys(locator).includes(bareCitationKey(caseNumber))
          ? [stored]
          : [];
      const result = await resolveDecision({
        readingLanguages: ["en"],
        admission,
        country: "EU",
        identifier: caseNumber,
        dependencies: {
          readCoverage: noCoverage,
          lookup,
          read: readableDecision,
        },
      });
      expect([caseNumber, result.status]).toEqual([caseNumber, "resolved"]);
    }
    expect(ecjCaseNumber("61978CJ0120", ["Case 120/78."])).toBe("120/78");
  });

  test("reads a Court of Justice number without its letter under every case it can name", async () => {
    const eu = (
      caseNumber: string,
      ecli: string,
      decisionType: "judgment" | "order",
    ) => ({
      ...row(caseNumber),
      id: createSafeId<"caseLawDecision">(),
      country: "EU",
      court: caseNumber.startsWith("T-") ? "General Court" : "Court of Justice",
      courtAbbreviation: null,
      decisionType,
      decisionTypeKind: decisionType,
      ecli,
      language: "en",
    });
    // Stored under either spelling, as the corpus holds a case of the 1980s.
    const order = eu("C-905/86", "ECLI:EU:C:1987:902", "order");
    const judgment = eu("905/86", "ECLI:EU:C:1988:901", "judgment");
    const courtOfJustice = eu("C-812/95", "ECLI:EU:C:1996:905", "judgment");
    const generalCourt = eu("T-812/95", "ECLI:EU:T:1996:904", "judgment");
    const corpus = [order, judgment, courtOfJustice, generalCourt];
    // Only the rows the lookup reads under the reference's keys.
    const lookupIn =
      (
        rows: readonly (typeof corpus)[number][],
      ): typeof lookupDecisionsByIdentity =>
      async ({ locator }) =>
        locator.kind === "docket"
          ? rows.filter(({ caseNumber }) =>
              docketFamilyCitationKeys(locator, "EU").includes(
                bareCitationKey(caseNumber),
              ),
            )
          : [];
    const resolve = async (
      identifier: string,
      rows: readonly (typeof corpus)[number][] = corpus,
    ) =>
      await resolveDecision({
        admission,
        country: "EU",
        identifier,
        readingLanguages: ["en"],
        dependencies: {
          lookup: lookupIn(rows),
          read: readableDecision,
          readCoverage: async () => null,
        },
      });
    const idsOf = (result: Awaited<ReturnType<typeof resolve>>) =>
      result.status === "ambiguous"
        ? result.candidates.map(({ decisionId }) => decisionId)
        : result.status;
    // Before 1989 the bare number and the `C-` number are one case.
    for (const identifier of ["905/86", "C-905/86", "Case 905/86"]) {
      expect([identifier, idsOf(await resolve(identifier))]).toEqual([
        identifier,
        [order.id, judgment.id],
      ]);
    }
    expect(await resolve("905/86", [judgment])).toMatchObject({
      status: "resolved",
    });
    expect(await resolve("C-905/86", [judgment])).toMatchObject({
      status: "resolved",
    });
    // From 1989 the bare number names a case at either court: the candidates
    // held are offered, never `not_found` while one is.
    expect(new Set(idsOf(await resolve("812/95")))).toEqual(
      new Set([courtOfJustice.id, generalCourt.id]),
    );
    // Even one held is offered, not chosen: it may be another court's case.
    expect(await resolve("812/95", [generalCourt])).toMatchObject({
      status: "ambiguous",
      candidates: [{ decisionId: generalCourt.id }],
    });
    // Naming the court closes it: one case there is the case named.
    expect(await resolve("General Court 812/95")).toMatchObject({
      status: "resolved",
      document: { decisionId: generalCourt.id },
    });
    // The Court of Justice named, under any of its directory names, is that
    // court: its case of the number is the one named.
    for (const named of ["Court of Justice 812/95", "SDEU 812/95"]) {
      expect(await resolve(named), named).toMatchObject({
        status: "resolved",
        document: { decisionId: courtOfJustice.id },
      });
    }
    // A letter still names its own court's case only.
    expect(await resolve("C-812/95")).toMatchObject({ status: "resolved" });
    expect(await resolve("T-812/95")).toMatchObject({ status: "resolved" });
  });

  test("never resolves a printed part to the one decision of its file", async () => {
    // A part selector leaves the whole file open, so a lone candidate may be
    // a sibling under another part.
    const bare = { ...row("3 Afs 41/2008"), ecli: null };
    expect(
      await resolveDecision({
        readingLanguages: ["en"],
        admission,
        country: "CZE",
        identifier: "3 Afs 41/2008 - II.",
        dependencies: {
          readCoverage: noCoverage,
          lookup: lookupRows([bare]),
          read: readableDecision,
        },
      }),
    ).toMatchObject({
      status: "not_found",
      reason: "no_exact_identity",
      coverage: { status: "unavailable" },
    });
  });

  test("never picks one of several unrecorded sheets for a printed sheet", async () => {
    const first = { ...row("3 Afs 41/2008"), ecli: null };
    const second = { ...row("3 Afs 41/2008"), ecli: null };
    expect(
      await resolveDecision({
        readingLanguages: ["en"],
        admission,
        country: "CZE",
        identifier: "3 Afs 41/2008 - 98",
        dependencies: {
          readCoverage: noCoverage,
          lookup: lookupRows([first, second]),
        },
      }),
    ).toMatchObject({
      status: "not_found",
      reason: "no_exact_identity",
      coverage: { status: "unavailable" },
    });
  });

  test("an absorbed reader's reviews do not replace the requested identity's reviews", async () => {
    const requested = row();
    const expected = noDecisionReviewFound();
    let reviewedIds: readonly string[] = [];
    const result = await resolveDecision({
      readingLanguages: ["en"],
      admission,
      country: "CZE",
      identifier: requested.caseNumber,
      dependencies: {
        readCoverage: noCoverage,
        lookup: lookupRows([requested]),
        read: async (options) => {
          const content = await readableDecision(options);
          if (content?.status !== "read") {
            return panic("Expected readable fixture");
          }
          return {
            ...content,
            decision: {
              ...content.decision,
              id: createSafeId<"caseLawDecision">(),
              appealReviews: {
                status: "unknown",
                basis: "available_corpus",
                reviewedBy: [],
                reviews: [],
                reviewedByTruncated: false,
                reviewsTruncated: false,
              },
            },
          };
        },
        readReviews: async ({ decisionIds }) => {
          reviewedIds = decisionIds;
          return new Map(decisionIds.map((id) => [id, expected]));
        },
      },
    });
    expect(reviewedIds).toEqual([requested.id]);
    expect(result).toMatchObject({
      status: "resolved",
      document: { decisionId: requested.id, appealReviews: expected },
    });
  });

  test("marks a missing read as unavailable, not licensed", async () => {
    const result = await resolveDecision({
      readingLanguages: ["en"],
      admission,
      country: "CZE",
      identifier: "3 Afs 41/2008 - 98",
      dependencies: {
        readCoverage: noCoverage,
        lookup: lookupRows([row()]),
        read: missingDecision,
        readReviews: async ({ decisionIds }) =>
          new Map(decisionIds.map((id) => [id, noDecisionReviewFound()])),
      },
    });
    expect(result).toMatchObject({
      status: "resolved",
      document: { kind: "decision", text: { status: "unavailable" } },
    });
  });

  test("marks a readable decision without a body as unavailable", async () => {
    const bodyless: typeof readDecisionReaderSource = async ({
      decisionId,
    }) => {
      const readable = await readableDecision({
        decisionId,
        phase: "blocks",
        audience: "model",
        surface: "search",
      });
      if (readable?.status !== "read") {
        return panic("Fixture decision is not readable");
      }
      return { ...readable, ast: null };
    };
    for (const read of [bodyless, readableDecisionWith(decisionAst([]))]) {
      const result = await resolveDecision({
        readingLanguages: ["en"],
        admission,
        country: "CZE",
        identifier: "3 Afs 41/2008 - 98",
        dependencies: {
          readCoverage: noCoverage,
          lookup: lookupRows([row()]),
          read,
        },
      });
      expect(result).toMatchObject({
        status: "resolved",
        document: { kind: "decision", text: { status: "unavailable" } },
      });
    }
  });

  test("never promotes docket prefixes or near misses to candidates", async () => {
    for (const identifier of ["3 Afs 41", "3 Afs 41/2008 - 99"]) {
      expect(
        await resolveDecision({
          readingLanguages: ["en"],
          admission,
          country: "CZE",
          identifier,
          dependencies: {
            readCoverage: noCoverage,
            lookup: lookupRows([row()]),
          },
        }),
      ).toMatchObject({
        status: "not_found",
        reason: "no_exact_identity",
        coverage: { status: "unavailable" },
      });
    }
  });

  test("resolves an EU judgment by ECLI with its language alternates", async () => {
    const judgment = {
      ...row("C-40/17"),
      country: "EU",
      language: "en",
      ecli: "ECLI:EU:C:2019:801",
      languageAlternates: [
        { ...row("C-40/17"), id: "judgment-en", language: "en" },
        { ...row("C-40/17"), id: "judgment-fr", language: "fr" },
        { ...row("C-40/17"), id: "judgment-de", language: "de" },
      ],
    } satisfies DecisionIdentityRow;
    const result = await resolveDecision({
      readingLanguages: ["en"],
      admission,
      country: "EU",
      identifier: "ECLI:EU:C:2019:801",
      dependencies: {
        readCoverage: noCoverage,
        lookup: async () => [judgment],
        read: readableDecision,
      },
    });

    expect(result).toMatchObject({
      status: "resolved",
      document: {
        kind: "decision",
        country: "EU",
        language: "en",
        languageAlternates: [
          { decisionId: "judgment-en", language: "en" },
          { decisionId: "judgment-fr", language: "fr" },
          { decisionId: "judgment-de", language: "de" },
        ],
      },
    });
  });
});

// Public dockets: KS České Budějovice 65 A 3/2025-226 (21 May 2025),
// KS Ostrava – Olomouc 65 A 3/2025-63 (28 May 2025).
// https://msp.gov.cz/documents/d/krajsky-soud-v-ceskych-budejovicich/65a_3_2025-150
const regionalRow = (
  court: string,
  sheetNumber: string,
): DecisionIdentityRow => ({
  ...row("65 A 3/2025"),
  court,
  courtAbbreviation: "KS",
  ecli: null,
  sheetNumber,
  decisionDate:
    court === "Krajský soud v Českých Budějovicích"
      ? "2025-05-21"
      : "2025-05-28",
  subjectSummary: "Stavební zákon",
});
const regionalHolders = () => [
  regionalRow("Krajský soud v Českých Budějovicích", "226"),
  regionalRow("Krajský soud v Ostravě – pobočka v Olomouci", "63"),
];

describe("a docket at other courts", () => {
  test("a named court with no holder never resolves another court's decision", async () => {
    const result = await resolveDecision({
      readingLanguages: ["en"],
      admission,
      country: "CZ",
      identifier: "KS Praha 65 A 3/2025-133",
      dependencies: {
        lookup: lookupRows(regionalHolders()),
        read: async () => panic("Wrong-court result must not fetch text"),
        readCoverage: noCoverage,
      },
    });
    expect(v.safeParse(legalResolveResponseSchema, result).success).toBe(true);
    expect(result).toMatchObject({
      status: "not_found",
      reason: "not_at_this_court",
      basis: { completeness: "complete" },
      coverage: { status: "unavailable" },
      otherCourtCandidates: [
        {
          court: "Krajský soud v Českých Budějovicích",
          decisionDate: "2025-05-21",
          decisionType: "rozsudek",
          subjectSummary: "Stavební zákon",
        },
        {
          court: "Krajský soud v Ostravě – pobočka v Olomouci",
          decisionDate: "2025-05-28",
          decisionType: "rozsudek",
          subjectSummary: "Stavební zákon",
        },
      ],
    });
  });
  test.each([
    "Krajský soud v Českých Budějovicích 65 A 3/2025",
    "rozsudek Krajského soudu v Českých Budějovicích 65 A 3/2025",
    "KS České Budějovice 65  A  3 / 2025 - 226",
  ])(
    "the named court resolves and exposes other docket holders: %s",
    async (identifier) => {
      const result = await resolveDecision({
        readingLanguages: ["en"],
        admission,
        country: "CZ",
        identifier,
        dependencies: {
          readCoverage: noCoverage,
          lookup: lookupRows(regionalHolders()),
          read: readableDecision,
        },
      });
      expect(v.safeParse(legalResolveResponseSchema, result).success).toBe(
        true,
      );
      expect(result).toMatchObject({
        status: "resolved",
        document: { court: "Krajský soud v Českých Budějovicích" },
        otherCourtCandidates: [
          { court: "Krajský soud v Ostravě – pobočka v Olomouci" },
        ],
      });
      if (result.status !== "resolved") {
        panic("Expected named-court decision");
      }
      expect(result.otherCourtCandidates).toHaveLength(1);
    },
  );
  test("a named sheet discovers holders stored under other sheets through the docket family", async () => {
    const [selected, other] = regionalHolders();
    if (selected === undefined || other === undefined) {
      panic("Missing regional fixture");
    }
    const result = await resolveDecision({
      readingLanguages: ["en"],
      admission,
      country: "CZ",
      identifier: "KS České Budějovice 65 A 3/2025-226",
      dependencies: {
        readCoverage: noCoverage,
        lookup: async ({ locator }) =>
          locator.kind === "docket" && locator.selector.kind === "none"
            ? [selected, other]
            : [selected],
        read: readableDecision,
      },
    });
    expect(result).toMatchObject({
      status: "resolved",
      document: { court: "Krajský soud v Českých Budějovicích" },
      otherCourtCandidates: [
        { court: "Krajský soud v Ostravě – pobočka v Olomouci" },
      ],
    });
  });
  test("lists other holders by court in the docket's language, then date, undated last", async () => {
    const [budejovice, olomouc] = regionalHolders();
    if (budejovice === undefined || olomouc === undefined) {
      panic("Missing regional fixture");
    }
    const undated: DecisionIdentityRow = {
      ...budejovice,
      id: createSafeId<"caseLawDecision">(),
      sheetNumber: "301",
      decisionDate: null,
    };
    const result = await resolveDecision({
      readingLanguages: ["en"],
      admission,
      country: "CZ",
      identifier: "KS Praha 65 A 3/2025",
      dependencies: {
        readCoverage: noCoverage,
        lookup: lookupRows([olomouc, undated, budejovice]),
        read: async () => panic("Wrong-court result must not fetch text"),
      },
    });
    if (result.status !== "not_found") {
      panic("Expected a wrong-court answer");
    }
    expect(
      result.otherCourtCandidates?.map(({ court, decisionDate }) => [
        court,
        decisionDate,
      ]),
    ).toEqual([
      ["Krajský soud v Českých Budějovicích", "2025-05-21"],
      ["Krajský soud v Českých Budějovicích", null],
      ["Krajský soud v Ostravě – pobočka v Olomouci", "2025-05-28"],
    ]);
  });
  test.each([
    "Okresní soud v Kolíně 65 A 3/2025",
    "rozsudek Okresního soudu v Kolíně 65 A 3/2025-12",
    "OS Kolín 65 A 3/2025",
    "os Kolín 65 A 3/2025",
  ])(
    "a court no decision of the docket is stored under is another court: %s",
    async (identifier) => {
      const [budejovice] = regionalHolders();
      if (budejovice === undefined) {
        panic("Missing regional fixture");
      }
      const result = await resolveDecision({
        readingLanguages: ["en"],
        admission,
        country: "CZ",
        identifier,
        dependencies: {
          readCoverage: noCoverage,
          lookup: lookupRows([budejovice]),
          read: async () => panic("Another court must not fetch text"),
        },
      });
      expect(v.safeParse(legalResolveResponseSchema, result).success).toBe(
        true,
      );
      expect(result).toMatchObject({
        status: "not_found",
        reason: "not_at_this_court",
        otherCourtCandidates: [
          { court: "Krajský soud v Českých Budějovicích" },
        ],
      });
    },
  );
  test.each([
    "Okresní soud v Neznámově 65 A 3/2025",
    "rozsudek Okresního soudu v Neznámově 65 A 3/2025-12",
    "OS Neznámov 65 A 3/2025",
  ])(
    "a named court the corpus does not know never resolves another court's holder: %s",
    async (identifier) => {
      const [budejovice] = regionalHolders();
      if (budejovice === undefined) {
        panic("Missing regional fixture");
      }
      const result = await resolveDecision({
        readingLanguages: ["en"],
        admission,
        country: "CZ",
        identifier,
        dependencies: {
          readCoverage: noCoverage,
          lookup: lookupRows([budejovice]),
          read: async () => panic("An unknown court must not fetch text"),
        },
      });
      expect(v.safeParse(legalResolveResponseSchema, result).success).toBe(
        true,
      );
      expect(result).toMatchObject({
        status: "not_found",
        reason: "court_unrecognized",
        otherCourtCandidates: [
          { court: "Krajský soud v Českých Budějovicích" },
        ],
      });
    },
  );
  test("words that name no court leave the docket unconstrained", async () => {
    const [budejovice] = regionalHolders();
    if (budejovice === undefined) {
      panic("Missing regional fixture");
    }
    const result = await resolveDecision({
      readingLanguages: ["en"],
      admission,
      country: "CZ",
      identifier: "rozsudek 65 A 3/2025",
      dependencies: {
        readCoverage: noCoverage,
        lookup: lookupRows([budejovice]),
        read: readableDecision,
      },
    });
    expect(result).toMatchObject({
      status: "resolved",
      document: { court: "Krajský soud v Českých Budějovicích" },
    });
  });
  test.each([
    "soudní rozhodnutí 65 A 3/2025",
    "rozhodnutí soudu 65 A 3/2025",
    "súdne rozhodnutie 65 A 3/2025",
  ])(
    "a generic court word leaves a unique docket unconstrained: %s",
    async (identifier) => {
      const [budejovice] = regionalHolders();
      if (budejovice === undefined) {
        panic("Missing regional fixture");
      }
      const result = await resolveDecision({
        readingLanguages: ["en"],
        admission,
        country: "CZ",
        identifier,
        dependencies: {
          readCoverage: noCoverage,
          lookup: lookupRows([budejovice]),
          read: readableDecision,
        },
      });
      expect(result).toMatchObject({
        status: "resolved",
        document: { court: "Krajský soud v Českých Budějovicích" },
      });
    },
  );
  test("a seat-only unknown court never resolves another court's holder", async () => {
    const [budejovice] = regionalHolders();
    if (budejovice === undefined) {
      panic("Missing regional fixture");
    }
    const result = await resolveDecision({
      readingLanguages: ["en"],
      admission,
      country: "CZ",
      identifier: "soud v Neznámově 65 A 3/2025",
      dependencies: {
        readCoverage: noCoverage,
        lookup: lookupRows([budejovice]),
        read: async () => panic("An unknown court must not fetch text"),
      },
    });
    expect(result).toMatchObject({
      status: "not_found",
      reason: "court_unrecognized",
    });
  });
  test("no court leaves a shared docket ambiguous", async () => {
    const result = await resolveDecision({
      readingLanguages: ["en"],
      admission,
      country: "CZ",
      identifier: "65 A 3/2025",
      dependencies: {
        readCoverage: noCoverage,
        lookup: lookupRows(regionalHolders()),
      },
    });
    expect(result).toMatchObject({ status: "ambiguous" });
    expect(result).not.toHaveProperty("otherCourtCandidates");
  });
  test("an exact hit with no other holders carries no candidates noise", async () => {
    const result = await resolveDecision({
      readingLanguages: ["en"],
      admission,
      country: "CZ",
      identifier: "NSS 3 Afs 41/2008-98",
      dependencies: {
        readCoverage: noCoverage,
        lookup: lookupRows([row()]),
        read: readableDecision,
      },
    });
    expect(result).toMatchObject({
      status: "resolved",
      document: { court: "Nejvyšší správní soud" },
    });
    expect(result).not.toHaveProperty("otherCourtCandidates");
  });
  test("one regional holder at the named court carries no candidates noise", async () => {
    const result = await resolveDecision({
      readingLanguages: ["en"],
      admission,
      country: "CZ",
      identifier: "KS České Budějovice 65 A 3/2025-226",
      dependencies: {
        readCoverage: noCoverage,
        lookup: lookupRows(regionalHolders().slice(0, 1)),
        read: readableDecision,
      },
    });
    expect(result).toMatchObject({
      status: "resolved",
      document: { court: "Krajský soud v Českých Budějovicích" },
    });
    expect(result).not.toHaveProperty("otherCourtCandidates");
  });
  test("a Slovak court name constrains its own docket grammar", async () => {
    const result = await resolveDecision({
      readingLanguages: ["en"],
      admission,
      country: "SK",
      identifier: "Krajský súd v Bratislave 1S/1/2020",
      dependencies: {
        readCoverage: noCoverage,
        lookup: lookupRows([
          {
            ...regionalRow("Krajský súd v Košiciach", "133"),
            caseNumber: "1S/1/2020",
            country: "SVK",
          },
        ]),
        read: async () => panic("Wrong-court result must not fetch text"),
      },
    });
    expect(result).toMatchObject({
      status: "not_found",
      reason: "not_at_this_court",
      otherCourtCandidates: [{ court: "Krajský súd v Košiciach" }],
    });
  });
  test("As and A registers never become other-court equivalents", async () => {
    const result = await resolveDecision({
      readingLanguages: ["en"],
      admission,
      country: "CZ",
      identifier: "KS Praha 65 A 3/2025",
      dependencies: {
        readCoverage: noCoverage,
        lookup: lookupRows([{ ...row("65 As 3/2025"), ecli: null }]),
      },
    });
    expect(result).toMatchObject({
      status: "not_found",
      reason: "no_exact_identity",
      coverage: { status: "unavailable" },
    });
  });
  test("a single other-court holder is still a mismatch", async () => {
    const result = await resolveDecision({
      readingLanguages: ["en"],
      admission,
      country: "CZ",
      identifier: "KS Praha 52 A 6/2023",
      dependencies: {
        lookup: lookupRows([
          {
            ...regionalRow("Krajský soud v Hradci Králové", "133"),
            caseNumber: "52 A 6/2023",
            subjectSummary: null,
          },
        ]),
        read: async () => panic("Wrong-court result must not fetch text"),
        readCoverage: noCoverage,
      },
    });
    expect(result).toMatchObject({
      status: "not_found",
      reason: "not_at_this_court",
      basis: { completeness: "complete" },
      coverage: { status: "unavailable" },
      otherCourtCandidates: [
        { court: "Krajský soud v Hradci Králové", subjectSummary: null },
      ],
    });
  });
});

// A district-court docket held by one court only, cited with another
// court's name, alias or ECLI code. Synthetic dockets; the court shapes are
// the ones citations write.
const districtRow = (
  court: string,
  ecliCode: string,
  caseNumber: string,
): DecisionIdentityRow => ({
  ...row(caseNumber),
  court,
  courtAbbreviation: "OS",
  ecli: `ECLI:CZ:${ecliCode}:2025:${caseNumber.replace(/[ /]/gu, ".")}.1`,
  decisionDate: "2025-03-04",
});

describe("a district court named around the docket", () => {
  const elsewhere = () =>
    districtRow("Okresní soud v Kladně", "OSKD", "8 C 123/2024");
  test.each([
    "8 C 123/2024 Obvodní soud pro Prahu 6",
    "8 C 123/2024 OS Praha 6",
    "8 C 123/2024 OS P6",
    "8 C 123/2024 OS pro Prahu 6",
    "8 C 123/2024 Obvodní soud Praha 6",
    "8 C 123/2024 OSPH06",
    "Obvodní soud pro Prahu 6 8 C 123/2024",
    "OS Praha 6 8 C 123/2024",
    "rozsudek Obvodního soudu pro Prahu 6 sp. zn. 8 C 123/2024",
  ])(
    "never resolves the docket's only holder at another court: %s",
    async (identifier) => {
      const holder = elsewhere();
      const result = await resolveDecision({
        readingLanguages: ["en"],
        admission,
        country: "CZE",
        identifier,
        dependencies: {
          readCoverage: noCoverage,
          lookup: lookupRows([holder]),
          read: async () => panic("Another court must not fetch text"),
        },
      });
      expect(v.safeParse(legalResolveResponseSchema, result).success).toBe(
        true,
      );
      expect(result).toMatchObject({
        status: "not_found",
        reason: "not_at_this_court",
        otherCourtCandidates: [
          expect.objectContaining({
            decisionId: holder.id,
            court: "Okresní soud v Kladně",
          }),
        ],
      });
    },
  );
  test.each([
    "20 C 45/2026 Obvodní soud pro Prahu 6",
    "20 C 45/2026 OS Praha 6",
    "20 C 45/2026 OS P6",
    "20 C 45/2026 OSPH06",
    "OS pro Prahu 6 20 C 45/2026",
  ])(
    "resolves the holder at the named court and lists the other: %s",
    async (identifier) => {
      const prague = districtRow(
        "Obvodní soud pro Prahu 6",
        "OSPH06",
        "20 C 45/2026",
      );
      const olomouc = districtRow(
        "Okresní soud v Olomouci",
        "OSOL",
        "20 C 45/2026",
      );
      const result = await resolveDecision({
        readingLanguages: ["en"],
        admission,
        country: "CZE",
        identifier,
        dependencies: {
          readCoverage: noCoverage,
          lookup: lookupRows([olomouc, prague]),
          read: readableDecision,
        },
      });
      expect(result).toMatchObject({
        status: "resolved",
        document: {
          decisionId: prague.id,
          court: "Obvodní soud pro Prahu 6",
        },
        otherCourtCandidates: [{ decisionId: olomouc.id }],
      });
    },
  );
  test("a court code the directory lacks is compared with the decision's ECLI", async () => {
    const holder = elsewhere();
    const named = await resolveDecision({
      readingLanguages: ["en"],
      admission,
      country: "CZE",
      identifier: "OSXQ 8 C 123/2024",
      dependencies: { readCoverage: noCoverage, lookup: lookupRows([holder]) },
    });
    expect(named).toMatchObject({
      status: "not_found",
      reason: "not_at_this_court",
    });
  });
});

describe("a Supreme Court collection citation", () => {
  const collectionRow = (
    part: "civil" | "criminal",
    caseNumber: string,
  ): DecisionIdentityRow => ({
    ...row(caseNumber),
    id: createSafeId<"caseLawDecision">(),
    court: "Nejvyšší soud",
    courtAbbreviation: "NS",
    ecli: null,
    identifiers: czNsCollectionIdentifierValues({
      part,
      number: 9,
      year: 1971,
    }).map((value) => ({ type: "reporter-citation", value })),
  });

  test("reads by its canonical spelling, and resolves the one entry that carries it", async () => {
    const civil = collectionRow("civil", "6 Cz 90/70");
    const locators: unknown[] = [];
    const result = await resolveDecision({
      readingLanguages: ["en"],
      admission,
      country: "CZ",
      identifier: "č. 9/1971 Sb. rozh. obč.",
      dependencies: {
        readCoverage: noCoverage,
        lookup: async ({ locator }) => {
          locators.push(locator);
          return locator.kind === "reporter" && locator.value === "Rc 9/1971"
            ? [civil]
            : [];
        },
        read: readableDecision,
      },
    });
    expect(locators).toContainEqual({ kind: "reporter", value: "Rc 9/1971" });
    expect(result).toMatchObject({ status: "resolved" });
  });

  test("a citation leaving the part out names both entries of that number, and says so", async () => {
    const civil = collectionRow("civil", "6 Cz 90/70");
    const criminal = collectionRow("criminal", "4 Tz 26/70");
    const result = await resolveDecision({
      readingLanguages: ["en"],
      admission,
      country: "CZ",
      identifier: "R 9/1971",
      dependencies: {
        readCoverage: noCoverage,
        lookup: async ({ locator }) =>
          locator.kind === "reporter" && locator.value === "R 9/1971"
            ? [civil, criminal]
            : [],
        read: async () =>
          panic("An ambiguous citation must not open a decision"),
      },
    });
    expect(result.status).toBe("ambiguous");
  });
});

describe("the kind a citation names", () => {
  // A Court of Justice case whose Advocate General delivered an opinion
  // before the judgment: both are stored under the case's number.
  const ofCase = (
    kind: "judgment" | "opinion" | "order",
    decisionDate: string,
    exactIdentityRead: DecisionIdentityRead = "complete",
  ): DecisionIdentityRow => ({
    ...row("C-131/12"),
    id: createSafeId<"caseLawDecision">(),
    country: "EU",
    court: "Court of Justice",
    courtAbbreviation: null,
    decisionDate,
    decisionType: kind,
    decisionTypeKind: kind,
    ecli: null,
    exactIdentityRead,
    language: "en",
  });
  const resolve = async (
    identifier: string,
    rows: readonly DecisionIdentityRow[],
  ) =>
    await resolveDecision({
      readingLanguages: ["en"],
      admission,
      country: "EU",
      identifier,
      dependencies: {
        lookup: async () => [...rows],
        read: readableDecision,
        readCoverage: async () => null,
      },
    });

  test("a bare number is the judgment, never the Advocate General's opinion", async () => {
    const opinion = ofCase("opinion", "2013-06-25");
    const judgment = ofCase("judgment", "2014-05-13");
    expect(await resolve("C-131/12", [opinion, judgment])).toMatchObject({
      status: "resolved",
      document: { decisionId: judgment.id },
    });
  });

  test("a citation naming the opinion is the opinion", async () => {
    const opinion = ofCase("opinion", "2013-06-25");
    const judgment = ofCase("judgment", "2014-05-13");
    expect(
      await resolve("Opinion of Advocate General Jääskinen in C-131/12", [
        opinion,
        judgment,
      ]),
    ).toMatchObject({
      status: "resolved",
      document: { decisionId: opinion.id },
    });
  });

  test("a number holding only the opinion answers a judgment with what it holds", async () => {
    const opinion = ofCase("opinion", "2013-06-25");
    expect(
      await resolve("judgment of 13 May 2014 in C-131/12", [opinion]),
    ).toMatchObject({
      status: "not_found",
      reason: "other_kind_held",
      coverage: { status: "unavailable" },
      heldDecisions: [
        {
          decisionId: opinion.id,
          kind: "opinion",
          decisionDate: "2013-06-25",
        },
      ],
    });
  });

  test("the court's decision of another kind than named is still the court's decision", async () => {
    const judgment = ofCase("judgment", "2014-05-13");
    expect(await resolve("order in C-131/12", [judgment])).toMatchObject({
      status: "resolved",
      document: { decisionId: judgment.id },
    });
  });

  test("a file cut past its exact holders leaves a bare number's candidates open", async () => {
    const judgment = ofCase("judgment", "2014-05-13", "file_truncated");
    const another = ofCase("judgment", "2014-06-13", "file_truncated");
    for (const rows of [[judgment], [judgment, another]]) {
      // db-await-in-loop: two fixtures, each one resolve.
      expect(await resolve("judgment in C-131/12", rows)).toMatchObject({
        status: "ambiguous",
        candidateSet: "truncated",
      });
    }
  });

  test("the judgment beside an order of its case is the only one of its kind, not of the case", async () => {
    const judgment = ofCase("judgment", "2014-05-13");
    const order = ofCase("order", "2014-06-13");
    expect(
      await resolve("judgment in C-131/12", [judgment, order]),
    ).toMatchObject({
      status: "resolved",
      document: { decisionId: judgment.id, identityMatch: "only_of_kind" },
    });
  });

  test("a cut read offers what it read of the kind named", async () => {
    const opinion = ofCase("opinion", "2013-06-25", "truncated");
    const judgment = ofCase("judgment", "2014-05-13", "truncated");
    const answer = await resolve("C-131/12", [opinion, judgment]);
    expect(answer).toMatchObject({
      status: "ambiguous",
      candidateSet: "truncated",
    });
    expect(
      answer.status === "ambiguous"
        ? answer.candidates.map(({ decisionId }) => decisionId)
        : [],
    ).toEqual([judgment.id]);
  });

  test("a cut read with nothing at the court named offers nothing", async () => {
    const elsewhere = {
      ...regionalRow("Krajský soud v Českých Budějovicích", "226"),
      exactIdentityRead: "truncated" as const,
    };
    const answer = await resolveDecision({
      readingLanguages: ["en"],
      admission,
      country: "CZE",
      identifier: "65 A 3/2025 Krajský soud v Ostravě",
      dependencies: {
        lookup: async () => [elsewhere],
        read: readableDecision,
        readCoverage: async () => null,
      },
    });
    expect(answer).toMatchObject({
      status: "not_found",
      reason: "no_exact_identity",
      basis: { completeness: "partial" },
      coverage: { status: "unavailable" },
      otherCourtCandidates: [{ decisionId: elsewhere.id }],
    });
  });

  test("a miss at the court named is partial where the other holders were cut", async () => {
    const elsewhere = regionalRow("Krajský soud v Českých Budějovicích", "226");
    const answer = await resolveDecision({
      readingLanguages: ["en"],
      admission,
      country: "CZE",
      identifier: "Krajský soud v Ostravě 65 A 3/2025-226",
      dependencies: {
        lookup: async ({ locator }) =>
          locator.kind === "docket" && locator.selector.kind === "none"
            ? [{ ...elsewhere, exactIdentityRead: "truncated" as const }]
            : [elsewhere],
        read: async () => panic("Wrong-court result must not fetch text"),
        readCoverage: async () => ({
          generatedAt: "2026-11-17T19:00:00.000Z",
          countries: [{ country: "CZE", sources: [] }],
        }),
      },
    });
    expect(answer).toMatchObject({
      status: "not_found",
      reason: "not_at_this_court",
      basis: { completeness: "partial" },
      coverage: { status: "read", sources: [] },
    });
  });

  test("a cut read at the court named still says what other courts hold", async () => {
    const [budejovice, olomouc] = regionalHolders().map((holder) => ({
      ...holder,
      exactIdentityRead: "truncated" as const,
    }));
    if (budejovice === undefined || olomouc === undefined) {
      panic("Missing regional fixture");
    }
    const answer = await resolveDecision({
      readingLanguages: ["en"],
      admission,
      country: "CZE",
      identifier: "65 A 3/2025 Krajský soud v Českých Budějovicích",
      dependencies: {
        lookup: async () => [budejovice, olomouc],
        read: readableDecision,
        readCoverage: async () => null,
      },
    });
    expect(answer).toMatchObject({
      status: "ambiguous",
      candidateSet: "truncated",
      candidates: [{ decisionId: budejovice.id }],
      otherCourtCandidates: [{ decisionId: olomouc.id }],
    });
  });
});

describe("court-prefixed unclaimed references", () => {
  test.each([
    {
      country: "CZE",
      court: "Úřad pro ochranu hospodářské soutěže",
      caseNumber: "ÚOHS-S0257/2023/VZ",
      identifier: "Úřad pro ochranu hospodářské soutěže ÚOHS-S0257/2023/VZ",
    },
    {
      country: "SVK",
      court: "Mestský súd Košice",
      caseNumber: "K2-10C/20/2019",
      identifier: "Mestský súd Košice K2-10C/20/2019",
    },
    {
      country: "SVK",
      court: "Mestský súd Bratislava IV",
      caseNumber: "B4-10C/20/2019",
      identifier: "Mestský súd Bratislava IV B4-10C/20/2019",
    },
  ])(
    "peels off the leading court name and resolves $identifier",
    async ({ country, court, caseNumber, identifier }) => {
      const seen: unknown[] = [];
      const holder: DecisionIdentityRow = {
        ...row(caseNumber),
        country,
        court,
        ecli: null,
      };
      const answer = await resolveDecision({
        readingLanguages: ["en"],
        admission,
        country,
        identifier,
        dependencies: {
          readCoverage: noCoverage,
          lookup: async ({ locator }) => {
            seen.push(locator);
            return locator.kind === "reference" && locator.value === caseNumber
              ? [holder]
              : [];
          },
          read: readableDecision,
        },
      });
      expect(seen).toEqual([{ kind: "reference", value: caseNumber }]);
      expect(answer).toMatchObject({
        status: "resolved",
        document: { decisionId: holder.id, court, caseNumber },
      });
    },
  );

  test("still constrains a court-prefixed unclaimed reference to the named court", async () => {
    const elsewhere: DecisionIdentityRow = {
      ...row("K2-10C/20/2019"),
      country: "SVK",
      court: "Okresný súd Prešov",
      ecli: null,
    };
    const answer = await resolveDecision({
      readingLanguages: ["en"],
      admission,
      country: "SVK",
      identifier: "Mestský súd Košice K2-10C/20/2019",
      dependencies: {
        lookup: async ({ locator }) =>
          locator.kind === "reference" && locator.value === "K2-10C/20/2019"
            ? [elsewhere]
            : [],
        read: async () => panic("A mismatched court must not fetch text"),
        readCoverage: async () => null,
      },
    });
    expect(answer).toMatchObject({
      status: "not_found",
      reason: "not_at_this_court",
      otherCourtCandidates: [{ decisionId: elsewhere.id }],
    });
  });
});
