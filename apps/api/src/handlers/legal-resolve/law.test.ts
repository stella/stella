import { panic, Result } from "better-result";
import { describe, expect, expectTypeOf, test } from "bun:test";

import {
  isLegislationWindowStatus,
  LEGISLATION_DOCUMENT_STATUSES,
  type LegislationDocumentStatus,
} from "@stll/api-contract/legislation-status";
import {
  PUBLIC_COUNTRIES,
  PUBLIC_COUNTRY_CAPABILITIES,
} from "@stll/api-contract/public-country-capability";
import type { Block, DocumentAst } from "@stll/legal-ast/document-ast";
import { WHOLE_DOCUMENT_WINDOW } from "@stll/legal-ast/document-window";
import {
  US_CODE_CONCURRENT_SECTIONS,
  usSectionIdentity,
} from "@stll/legal-atlas/us-code-citations";

import {
  admitLawRead,
  type LawReadAdmission,
} from "@/api/handlers/legal-resolve/admission";
import {
  locateLawCitations,
  resolveCzechLaw,
  resolveHungarianLaw,
  resolveLawCitation,
  resolveSlovakLaw,
  resolveUsLaw,
} from "@/api/handlers/legal-resolve/law";
import type { resolveStatuteExpression } from "@/api/handlers/legislation/by-eli";
import type { readPublicLegislationHandler } from "@/api/handlers/legislation/get";
import type {
  readDocumentRootPreviewHandler,
  readProvisionPreviewHandler,
} from "@/api/handlers/legislation/provision-preview";
import {
  projectProvisionPreview,
  projectStatuteReader,
} from "@/api/handlers/legislation/reader-response";
import { status } from "@/api/http/status";
import type { SafeId } from "@/api/lib/branded-types";
import { createSafeId } from "@/api/lib/branded-types";
import {
  provisionMiss,
  structureMiss,
  wordingBasis,
} from "@/api/lib/legal-search/legal-answer-basis";
import { AMENDMENTS_NOT_TRACKED } from "@/api/lib/legal-search/legislation-amendments";
import { buildProvisionPreview } from "@/api/lib/legal-search/legislation-provision-preview";
import { buildLegislationDocumentAppUrl } from "@/api/lib/legal-search/public-law-app-urls";
import { parseAuthProviderId } from "@/api/lib/safe-id-boundaries";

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
  type Options = Parameters<typeof resolveLawCitation>[0];
  expectTypeOf<Options["admission"]>().toEqualTypeOf<LawReadAdmission>();
  expectTypeOf<{
    country: string;
    input: { citation: string };
  }>().not.toExtend<Options>();
});

const documentId = createSafeId<"legislationDocument">();
const eli = "https://www.e-sbirka.cz/eli/cz/sb/2024/1";
const resolveExpression: typeof resolveStatuteExpression = async () => ({
  type: "expression",
  asOf: "2020-01-01",
  id: documentId,
});
/** An act printed whole, whose one section no test asks for. */
const ACT_AST = {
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
      type: "heading",
      id: "b999",
      anchorId: "par_999",
      level: 4,
      inlines: [{ type: "text", text: "§ 999" }],
      plainText: "§ 999",
    },
  ],
} as const satisfies DocumentAst;
const NOT_IN_ACT = { type: "absent", gaps: [] } as const;
const documentFor = (
  versionValidFrom: string | null,
  versionValidTo: string | null,
  asOf: string | null,
  storedStatus: LegislationDocumentStatus = "current",
) =>
  projectStatuteReader(
    {
      id: documentId,
      eli,
      slug: "act",
      title: "Act",
      country: "CZE",
      language: "cs",
      documentType: "act",
      status: storedStatus,
      statusDay: "2026-12-01",
      claimCutoff: null,
      effectiveDate: null,
      versionValidFrom,
      versionValidTo,
      expressionKind: "consolidation",
      windowDisposition: "effective",
      windowDispositionBasis: null,
      sourceUrl: null,
      documentUrl: null,
      documentAst: ACT_AST,
      fulltext: null,
      documentWindow: WHOLE_DOCUMENT_WINDOW,
      citedBy: {
        status: "counted" as const,
        count: 0,
        tracking: "partly_tracked" as const,
      },
      allowsDerivedAi: true,
      pendingChanges: AMENDMENTS_NOT_TRACKED,
      createdAt: new Date(0),
      updatedAt: new Date(0),
      sections: null,
    },
    asOf,
  );
const preview = projectProvisionPreview({
  country: "CZE",
  url: null,
  documentId,
  language: "cs",
  anchorId: "par_12a",
  citedAnchorId: null,
  wordingOnDay: { status: "undated" },
  headings: [],
  heading: null,
  blocks: [],
  otherGaps: [],
});
const dependencies = (
  anchor = "par_12a",
  versionValidFrom: string | null = null,
  versionValidTo: string | null = null,
) => ({
  resolveExpression,
  readDocument: (async (_id, _db, _surface, options) =>
    documentFor(
      versionValidFrom,
      versionValidTo,
      options?.asOf ?? null,
    )) satisfies typeof readPublicLegislationHandler,
  readPreview: (async (input) => {
    expect(input.anchor).toBe(anchor);
    return {
      ...preview,
      country: "CZE",
      url: buildLegislationDocumentAppUrl({
        country: "CZE",
        documentId,
        eli,
        slug: "act",
        version: versionValidFrom,
        anchor,
      }),
    };
  }) satisfies typeof readProvisionPreviewHandler,
});

describe("law citation resolution", () => {
  test("resolves current and outdated versions", async () => {
    const input = {
      collection: "sb",
      year: "2024",
      number: "1",
      section: "12 a",
    };
    const ordinary = await resolveCzechLaw(input, dependencies());
    if (ordinary.status === "resolved") {
      expect(Object.keys(ordinary.document).toSorted()).toEqual(
        [
          "documentId",
          "eli",
          "country",
          "kind",
          "section",
          "versionValidFrom",
          "versionValidTo",
          "wordingCheck",
          "inlineScriptWarning",
          "versionStatus",
          "inForce",
          "documentStatus",
          "readerUrl",
          "title",
          "blocks",
        ].toSorted(),
      );
    }
    expect(ordinary).toMatchObject({
      status: "resolved",
      document: {
        kind: "provision",
        section: "12a",
        versionValidFrom: null,
        versionValidTo: null,
        wordingCheck: "date_unchecked",
        inlineScriptWarning:
          "powers and indices may be missing in this text; check the official text",
        versionStatus: "date_unchecked",
      },
    });
    expect(
      await resolveCzechLaw(
        { ...input, asOf: "2023-01-01" },
        {
          ...dependencies("par_12a", "2020-01-01", null),
          today: () => "2026-01-01",
        },
      ),
    ).toMatchObject({
      status: "resolved",
      document: { versionStatus: "current" },
    });
    expect(
      await resolveCzechLaw(
        { ...input, asOf: "2023-01-01" },
        {
          ...dependencies("par_12a", "2020-01-01", "2024-01-01"),
          today: () => "2026-01-01",
        },
      ),
    ).toMatchObject({
      status: "resolved",
      document: { versionStatus: "outdated" },
    });
  });

  test("reports the publisher cutoff beside the unaltered dates when resolving earlier wording", async () => {
    const result = await resolveCzechLaw(
      {
        collection: "sb",
        year: "2024",
        number: "1",
        section: "12 a",
        asOf: "2024-03-01",
      },
      {
        ...dependencies("par_12a", "2024-01-01", null),
        readDocument: (async (_id, _db, _surface, options) => ({
          ...documentFor("2024-01-01", null, options?.asOf ?? null),
          claimCutoff: "2025-01-01",
        })) satisfies typeof readPublicLegislationHandler,
        today: () => "2025-01-01",
      },
    );
    expect(result).toMatchObject({
      status: "resolved",
      document: {
        windowEnd: { type: "stated-until", on: "2025-01-01" },
        versionValidTo: null,
        inForce: { from: "2024-01-01", to: null },
        versionStatus: "status_unknown",
      },
    });
  });

  test("labels a version that opens after today as not yet in force", async () => {
    const statusOn = async ({
      validFrom,
      validTo,
      today,
    }: {
      validFrom: string;
      validTo: string | null;
      today: string;
    }) => {
      const result = await resolveCzechLaw(
        {
          collection: "sb",
          year: "2024",
          number: "1",
          section: "12 a",
          asOf: "2027-01-02",
        },
        { ...dependencies("par_12a", validFrom, validTo), today: () => today },
      );
      return result.status === "resolved" &&
        result.document.kind === "provision"
        ? result.document.versionStatus
        : result.status;
    };
    expect(
      await statusOn({
        validFrom: "2027-01-01",
        validTo: null,
        today: "2026-12-07",
      }),
    ).toBe("not_yet_in_force");
    expect(
      await statusOn({
        validFrom: "2027-01-01",
        validTo: "2028-01-01",
        today: "2026-12-31",
      }),
    ).toBe("not_yet_in_force");
    expect(
      await statusOn({
        validFrom: "2027-01-01",
        validTo: null,
        today: "2027-01-01",
      }),
    ).toBe("current");
    expect(
      await statusOn({
        validFrom: "2027-01-01",
        validTo: "2028-01-01",
        today: "2028-01-01",
      }),
    ).toBe("outdated");
  });

  test("never labels a version current from its dates when its publisher states no window status", async () => {
    const input = {
      collection: "sb",
      year: "2024",
      number: "1",
      section: "12 a",
      asOf: "2023-01-01",
    };
    for (const stored of LEGISLATION_DOCUMENT_STATUSES) {
      const result = await resolveCzechLaw(input, {
        ...dependencies("par_12a", "2020-01-01", null),
        readDocument: (async (_id, _db, _surface, options) =>
          documentFor(
            "2020-01-01",
            null,
            options?.asOf ?? null,
            stored,
          )) satisfies typeof readPublicLegislationHandler,
        today: () => "2026-01-01",
      });
      expect(
        result.status === "resolved" && result.document.kind === "provision"
          ? result.document.versionStatus
          : result.status,
        stored,
      ).toBe(isLegislationWindowStatus(stored) ? "current" : "status_unknown");
    }
  });

  test.each([
    // A dated wording, and one whose date nothing could check: the status
    // reaches the reader either way.
    { versionValidFrom: "2020-01-01", wordingCheck: "dated_wording" },
    { versionValidFrom: null, wordingCheck: "date_unchecked" },
  ])(
    "names the publisher's own status beside a $wordingCheck window",
    async ({ versionValidFrom, wordingCheck }) => {
      for (const stored of LEGISLATION_DOCUMENT_STATUSES.filter(
        (candidate) => !isLegislationWindowStatus(candidate),
      )) {
        const result = await resolveCzechLaw(
          {
            collection: "sb",
            year: "2024",
            number: "1",
            section: "12 a",
            asOf: "2023-01-01",
          },
          {
            ...dependencies("par_12a", versionValidFrom, null),
            readDocument: (async (_id, _db, _surface, options) =>
              documentFor(
                versionValidFrom,
                null,
                options?.asOf ?? null,
                stored,
              )) satisfies typeof readPublicLegislationHandler,
            today: () => "2026-01-01",
          },
        );
        expect(result).toMatchObject({
          status: "resolved",
          document: {
            documentStatus: stored,
            versionValidFrom,
            versionValidTo: null,
            inForce: { from: versionValidFrom, to: null },
            wordingCheck,
          },
        });
      }
    },
  );

  test("returns the provision reader URL", async () => {
    const result = await resolveCzechLaw(
      { collection: "sb", year: "2024", number: "1", section: "12 a" },
      dependencies(),
    );
    expect(result).toMatchObject({
      status: "resolved",
      document: {
        readerUrl: buildLegislationDocumentAppUrl({
          country: "CZE",
          documentId,
          eli,
          slug: "act",
          version: null,
          anchor: "par_12a",
        }),
      },
    });
  });

  test.each([" 12 A ", "§ 12a", "§12 A"])(
    "normalizes section spelling %s",
    async (section) => {
      await resolveCzechLaw(
        { collection: "sb", year: "2024", number: "1", section },
        dependencies(),
      );
    },
  );

  test.each([
    ["čl. 38", "cl_38"],
    ["Čl. 95", "cl_95"],
    ["článku 4", "cl_4"],
    ["čl.3a", "cl_3a"],
  ])("reads the article %s as an article", async (section, anchor) => {
    expect(
      await resolveCzechLaw(
        { collection: "sb", year: "1993", number: "2", section },
        dependencies(anchor),
      ),
    ).toMatchObject({
      status: "resolved",
      document: { section: `čl. ${anchor.slice("cl_".length)}` },
    });
  });

  describe("cited subdivisions", () => {
    const blocksOf = (...anchorIds: string[]) =>
      projectProvisionPreview({
        country: "CZE",
        url: "https://example.test/preview",
        documentId,
        language: "cs",
        anchorId: "par_52",
        citedAnchorId: null,
        wordingOnDay: { status: "undated" },
        headings: [],
        heading: null,
        otherGaps: [],
        blocks: anchorIds.map((anchorId, index) => ({
          id: `b${String(index)}`,
          anchorId,
          text: anchorId,
        })),
      });
    const readSection = (
      asked: { anchor: string; citedAnchor: string | undefined }[],
    ) =>
      (async (input) => {
        asked.push({ anchor: input.anchor, citedAnchor: input.citedAnchor });
        if (
          input.citedAnchor === "par_52-pism_g" ||
          input.citedAnchor === "par_316-odst_2-pism_a"
        ) {
          return blocksOf(input.citedAnchor);
        }
        // The preview falls back to the whole section when the cited unit
        // is not in it.
        return blocksOf("par_52-frag_1", "par_52-pism_g", "par_52-pism_h");
      }) satisfies typeof readProvisionPreviewHandler;

    test.each([
      ["§ 52 písm. g)", "par_52", "par_52-pism_g", "52 písm. g)"],
      ["52 písm. g", "par_52", "par_52-pism_g", "52 písm. g)"],
      [
        "§ 316 odst. 2 písm. a)",
        "par_316",
        "par_316-odst_2-pism_a",
        "316 odst. 2 písm. a)",
      ],
      [
        "§ 316/2 písm. a)",
        "par_316",
        "par_316-odst_2-pism_a",
        "316 odst. 2 písm. a)",
      ],
    ])(
      "reads %s as the cited subdivision of its section",
      async (section, anchor, citedAnchor, echoed) => {
        const asked: { anchor: string; citedAnchor: string | undefined }[] = [];
        const result = await resolveCzechLaw(
          { collection: "sb", year: "2006", number: "262", section },
          { ...dependencies(), readPreview: readSection(asked) },
        );
        expect(asked).toEqual([{ anchor, citedAnchor }]);
        expect(result).toMatchObject({
          status: "resolved",
          document: {
            section: echoed,
            blocks: [{ anchorId: citedAnchor }],
          },
        });
      },
    );

    test("reads a cited subdivision the publisher files under a container", async () => {
      // e-Sbírka files the Charter (2/1993 Sb.) as an annex, so its blocks
      // carry `prilohy-cl_38-odst_2` where the citation names `cl_38-odst_2`.
      const asked: { anchor: string; citedAnchor: string | undefined }[] = [];
      const result = await resolveCzechLaw(
        {
          collection: "sb",
          year: "1993",
          number: "2",
          section: "čl. 38 odst. 2",
        },
        {
          ...dependencies(),
          readPreview: (async (input) => {
            asked.push({
              anchor: input.anchor,
              citedAnchor: input.citedAnchor,
            });
            return blocksOf("prilohy-cl_38-odst_2");
          }) satisfies typeof readProvisionPreviewHandler,
        },
      );
      expect(asked).toEqual([{ anchor: "cl_38", citedAnchor: "cl_38-odst_2" }]);
      expect(result).toMatchObject({
        status: "resolved",
        document: {
          section: "čl. 38 odst. 2",
          blocks: [{ anchorId: "prilohy-cl_38-odst_2" }],
        },
      });
    });

    test("does not read a container's other subdivision as the cited one", async () => {
      const result = await resolveCzechLaw(
        {
          collection: "sb",
          year: "1993",
          number: "2",
          section: "čl. 38 odst. 2",
        },
        {
          ...dependencies(),
          readPreview: (async () =>
            blocksOf(
              "prilohy-cl_38-odst_1",
              "prilohy-cl_38-odst_12",
            )) satisfies typeof readProvisionPreviewHandler,
        },
      );
      expect(result).toMatchObject({
        status: "not_found",
        reason: "unknown_section",
      });
    });

    test("does not answer a missing subdivision with its whole section", async () => {
      const asked: { anchor: string; citedAnchor: string | undefined }[] = [];
      expect(
        await resolveCzechLaw(
          {
            collection: "sb",
            year: "2006",
            number: "262",
            section: "§ 52 písm. z)",
          },
          { ...dependencies(), readPreview: readSection(asked) },
        ),
      ).toMatchObject({ status: "not_found", reason: "unknown_section" });
      expect(asked).toEqual([
        { anchor: "par_52", citedAnchor: "par_52-pism_z" },
      ]);
    });

    test("does not answer a subdivision its profile cannot spell with its whole section", async () => {
      // Six digits: no reader of the Czech profile prints this section, so
      // the cited subdivision names no provision and none is read.
      const asked: { anchor: string; citedAnchor: string | undefined }[] = [];
      expect(
        await resolveCzechLaw(
          {
            collection: "sb",
            year: "2006",
            number: "262",
            section: "§ 100000 odst. 1",
          },
          { ...dependencies(), readPreview: readSection(asked) },
        ),
      ).toMatchObject({ status: "not_found", reason: "unparsed_section" });
      expect(asked).toEqual([]);
    });

    test.each(["§ 52 písm. g) a h)", "§ 52 odst. 1, odst. 2", "§ 52 věty"])(
      "names no single provision in %s",
      async (section) => {
        const asked: { anchor: string; citedAnchor: string | undefined }[] = [];
        expect(
          await resolveCzechLaw(
            { collection: "sb", year: "2006", number: "262", section },
            { ...dependencies(), readPreview: readSection(asked) },
          ),
        ).toMatchObject({ status: "not_found", reason: "unparsed_section" });
        expect(asked).toEqual([]);
      },
    );

    test("reads a Slovak subdivision in the Slovak anchor grammar", async () => {
      const asked: { anchor: string; citedAnchor: string | undefined }[] = [];
      await resolveSlovakLaw(
        {
          collection: "Z. z.",
          year: "2005",
          number: "300",
          section: "§ 19 ods. 2 písm. l)",
        },
        { ...dependencies(), readPreview: readSection(asked) },
      );
      expect(asked).toEqual([
        { anchor: "paragraf-19", citedAnchor: "paragraf-19.odsek-2.pismeno-l" },
      ]);
    });
  });

  test("reads a Slovak article in the Slovak anchor grammar", async () => {
    expect(
      await resolveSlovakLaw(
        {
          collection: "Z. z.",
          year: "2005",
          number: "300",
          section: "článok 46",
        },
        dependencies("clanok-46"),
      ),
    ).toMatchObject({ status: "resolved", document: { section: "čl. 46" } });
  });

  test("reads a bare number as the article of an act without that section", async () => {
    const asked: string[] = [];
    const result = await resolveCzechLaw(
      { collection: "sb", year: "1993", number: "1", section: "95" },
      {
        ...dependencies(),
        readPreview: (async (input) => {
          asked.push(input.anchor);
          return input.anchor === "cl_95"
            ? { ...preview, url: "https://example.test/cl_95" }
            : status(
                404,
                provisionMiss(input.documentId, input.anchor, NOT_IN_ACT),
              );
        }) satisfies typeof readProvisionPreviewHandler,
      },
    );
    expect(asked).toEqual(["par_95", "cl_95"]);
    expect(result).toMatchObject({
      status: "resolved",
      document: { section: "čl. 95" },
    });
  });

  test("does not read a cited article as a section", async () => {
    const asked: string[] = [];
    expect(
      await resolveCzechLaw(
        { collection: "sb", year: "1993", number: "2", section: "čl. 38" },
        {
          ...dependencies(),
          readPreview: (async (input) => {
            asked.push(input.anchor);
            return status(
              404,
              provisionMiss(input.documentId, input.anchor, NOT_IN_ACT),
            );
          }) satisfies typeof readProvisionPreviewHandler,
        },
      ),
    ).toMatchObject({ status: "not_found", reason: "unknown_section" });
    expect(asked).toEqual(["cl_38"]);
  });

  test("uses only the supported Collection of Laws identifier", async () => {
    let resolveCount = 0;
    const checkedDependencies = {
      ...dependencies(),
      resolveExpression: (async (input) => {
        resolveCount += 1;
        expect(input.eli).toBe(eli);
        return { type: "expression", asOf: "2020-01-01", id: documentId };
      }) satisfies typeof resolveStatuteExpression,
    };

    expect(
      await resolveCzechLaw(
        { collection: "sb", year: "2024", number: "1", section: "12a" },
        checkedDependencies,
      ),
    ).toMatchObject({ status: "resolved" });
    expect(
      await resolveCzechLaw(
        {
          collection: "unknown",
          year: "2024",
          number: "1",
          section: "12a",
        },
        checkedDependencies,
      ),
    ).toMatchObject({ status: "not_found", reason: "unknown_document" });
    expect(resolveCount).toBe(1);
  });

  test.each(["", " ", "1e3", "0x10", "+1", "1junk", "1.5", "-1"])(
    "structured identities reject non-integer tokens %j",
    async (token) => {
      for (const field of ["year", "number"] as const) {
        expect(
          await resolveCzechLaw(
            {
              collection: "sb",
              year: "2024",
              number: "1",
              section: "12a",
              [field]: token,
            },
            dependencies(),
          ),
        ).toMatchObject({ status: "not_found", reason: "unknown_document" });
      }
    },
  );

  test.each([
    { structure: "unreadable", completeness: "partial" },
    { structure: "no-blocks", completeness: "unchecked" },
  ] as const)(
    "never answers an unknown section when the structure is $structure",
    async ({ structure, completeness }) => {
      const answer = await resolveCzechLaw(
        { collection: "sb", year: "2024", number: "1", section: "12" },
        {
          ...dependencies("par_12"),
          readPreview: async (read) =>
            status(404, structureMiss(read.documentId, structure)),
        },
      );
      expect(answer).toMatchObject({
        status: "not_found",
        reason: "document_unavailable",
        basis: {
          read: "document",
          scope: eli,
          sourceDocument: documentId,
          completeness,
        },
        hint: expect.stringContaining("was not checked"),
      });
    },
  );

  test("distinguishes unknown sections and documents", async () => {
    const input = {
      collection: "sb",
      year: "2024",
      number: "1",
      section: "12",
    };
    expect(
      await resolveCzechLaw(input, {
        ...dependencies("par_12"),
        readPreview: async (read) =>
          status(404, provisionMiss(read.documentId, read.anchor, NOT_IN_ACT)),
      }),
    ).toMatchObject({
      status: "not_found",
      reason: "unknown_section",
      basis: { read: "provision", completeness: "complete" },
    });
    expect(
      await resolveCzechLaw(input, {
        ...dependencies("par_12"),
        resolveExpression: async () => ({
          type: "unknown-work",
          basis: {
            read: "wordings",
            scope: eli,
            asOf: null,
            completeness: "complete",
          },
        }),
      }),
    ).toMatchObject({ status: "not_found", reason: "unknown_document" });
  });
});

const CONSTITUTIONAL_COURT_ACT_ELI =
  "https://www.e-sbirka.cz/eli/cz/sb/1993/182";
const VICTIMS_ACT_ELI = "https://www.e-sbirka.cz/eli/cz/sb/2013/45";

type WrittenCitationRead = {
  eli: string | undefined;
  namesRead: string[];
  reported: string[];
  response: Awaited<ReturnType<typeof resolveCzechLaw>>;
};

type ReadWrittenCitationOptions = {
  citation: string;
  asOf?: string;
  namedWorks?: readonly { eli: string; validUntil: string | null }[];
};

/** Resolves a written citation, recording the ELI opened, names read and misses reported. */
const readWrittenCitation = async ({
  citation,
  asOf,
  namedWorks = [],
}: ReadWrittenCitationOptions): Promise<WrittenCitationRead> => {
  let openedEli: string | undefined;
  const namesRead: string[] = [];
  const reported: string[] = [];
  const response = await resolveCzechLaw(
    { citation, section: "2", ...(asOf === undefined ? {} : { asOf }) },
    {
      ...dependencies("par_2"),
      resolveExpression: (async (input) => {
        openedEli = input.eli;
        return { type: "expression", asOf: "2020-01-01", id: documentId };
      }) satisfies typeof resolveStatuteExpression,
      readNamedWorks: async (name) => {
        namesRead.push(name);
        return await Promise.resolve(namedWorks);
      },
      reportUnresolvedAct: (actName) => {
        reported.push(actName);
      },
      today: () => "2026-10-26",
    },
  );
  return { eli: openedEli, namesRead, reported, response };
};

describe("written law citations", () => {
  test.each([
    "zákona o Ústavním soudu",
    "§ 43 odst. 1 písm. a) zákona o Ústavním soudu",
    "[§ 43 odst. 1 písm. a) zákona o Ústavním soudu]",
    "zákona č. 182/1993 Sb.",
  ])("%s opens 182/1993 Sb.", async (citation) => {
    const read = await readWrittenCitation({ citation, asOf: "2026-10-06" });
    expect(read.response.status).toBe("resolved");
    expect(read.eli).toBe(CONSTITUTIONAL_COURT_ACT_ELI);
    expect(read.namesRead).toEqual([]);
    expect(read.reported).toEqual([]);
  });

  test("a recodified title opens the act in force on the date asked about", async () => {
    expect(
      (
        await readWrittenCitation({
          citation: "občanského zákoníku",
          asOf: "2010-06-30",
        })
      ).eli,
    ).toBe("https://www.e-sbirka.cz/eli/cz/sb/1964/40");
    expect(
      (await readWrittenCitation({ citation: "občanského zákoníku" })).eli,
    ).toBe("https://www.e-sbirka.cz/eli/cz/sb/2012/89");
  });

  test("a short title the profile does not list is read from the corpus's titles", async () => {
    const read = await readWrittenCitation({
      citation: "§ 2 odst. 4 písm. b) zákona o obětech trestných činů",
      namedWorks: [{ eli: VICTIMS_ACT_ELI, validUntil: null }],
    });
    expect(read.namesRead).toEqual(["zákona o obětech trestných činů"]);
    expect(read.eli).toBe(VICTIMS_ACT_ELI);
    expect(read.response.status).toBe("resolved");
    expect(read.reported).toEqual([]);
  });

  test("a short title that names no act is reported, then answered as unknown", async () => {
    const read = await readWrittenCitation({
      citation: "zákona o obětech trestných činů",
    });
    expect(read.response).toMatchObject({
      status: "not_found",
      reason: "unknown_document",
    });
    expect(read.eli).toBeUndefined();
    expect(read.reported).toEqual(["zákona o obětech trestných činů"]);
  });

  test("a name the corpus gives several acts opens none and reports nothing", async () => {
    const read = await readWrittenCitation({
      citation: "zákona o obětech trestných činů",
      namedWorks: [
        { eli: VICTIMS_ACT_ELI, validUntil: null },
        { eli: CONSTITUTIONAL_COURT_ACT_ELI, validUntil: null },
      ],
    });
    expect(read.response).toMatchObject({
      status: "not_found",
      reason: "unknown_document",
    });
    expect(read.reported).toEqual([]);
  });

  test("the citing date picks the act a name meant then", async () => {
    const read = await readWrittenCitation({
      citation: "zákona o obětech trestných činů",
      namedWorks: [
        {
          eli: "https://www.e-sbirka.cz/eli/cz/sb/1963/57",
          validUntil: "1976-01-01",
        },
        { eli: VICTIMS_ACT_ELI, validUntil: null },
      ],
    });
    expect(read.eli).toBe(VICTIMS_ACT_ELI);
  });

  test("an act named only before it was issued, or after it ended, is not opened", async () => {
    const read = await readWrittenCitation({
      citation: "zákona o obětech trestných činů",
      namedWorks: [
        {
          eli: "https://www.e-sbirka.cz/eli/cz/sb/1963/57",
          validUntil: "1976-01-01",
        },
      ],
    });
    expect(read.eli).toBeUndefined();
    expect(read.reported).toEqual([]);
  });

  test.each([
    "89/2012 Sb. rozh.",
    "67/2013 Sb. m. s.",
    "§ 2 zákona č. 12/2020 Sb. NSS",
  ])(
    "%s names a reporter or treaty, not a statute, and opens nothing",
    async (citation) => {
      const read = await readWrittenCitation({ citation });
      expect(read.response).toMatchObject({
        status: "not_found",
        reason: "unknown_document",
      });
      expect(read.eli).toBeUndefined();
      expect(read.namesRead).toEqual([]);
      expect(read.reported).toEqual([]);
    },
  );

  test("text that is not shaped like an act name is not reported", async () => {
    const read = await readWrittenCitation({ citation: "unknown" });
    expect(read.response).toMatchObject({
      status: "not_found",
      reason: "unknown_document",
    });
    expect(read.reported).toEqual([]);
  });
});

type HungarianRead = {
  eli: string | undefined;
  anchors: string[];
  response: Awaited<ReturnType<typeof resolveHungarianLaw>>;
};

/** Resolves a Hungarian citation against a corpus holding every Work and the provisions named. */
const readHungarian = async (
  input: Parameters<typeof resolveHungarianLaw>[0],
  provisions: readonly string[] = [],
): Promise<HungarianRead> => {
  let openedEli: string | undefined;
  const anchors: string[] = [];
  const response = await resolveHungarianLaw(input, {
    ...dependencies(),
    resolveExpression: (async (expression) => {
      openedEli = expression.eli;
      return { type: "expression", asOf: "2020-01-01", id: documentId };
    }) satisfies typeof resolveStatuteExpression,
    readPreview: (async (read) => {
      anchors.push(read.anchor);
      return provisions.includes(read.anchor)
        ? {
            ...preview,
            country: "HUN",
            url: `https://example.test/${read.anchor}`,
          }
        : status(404, provisionMiss(read.documentId, read.anchor, NOT_IN_ACT));
    }) satisfies typeof readProvisionPreviewHandler,
    today: () => "2026-11-19",
  });
  return { eli: openedEli, anchors, response };
};

const CIVIL_CODE_URN = "urn:hu:magyar-kozlony:2013-evi-v-torveny";

describe("Hungarian law citations", () => {
  test.each([
    "2013. évi V. törvény",
    "a Polgári Törvénykönyvről szóló 2013. évi V. törvény",
    "Ptk.",
  ])(
    "%s opens the 2013 Civil Code at its book-numbered section",
    async (citation) => {
      const read = await readHungarian({ citation, section: "6:519. §" }, [
        "sz_6:519",
      ]);
      expect(read.eli).toBe(CIVIL_CODE_URN);
      expect(read.anchors).toEqual(["sz_6:519"]);
      expect(read.response).toMatchObject({
        status: "resolved",
        document: { country: "HUN", eli: CIVIL_CODE_URN, section: "6:519. §" },
      });
    },
  );

  test("a decree opens by its gazette designation", async () => {
    const read = await readHungarian(
      { citation: "123/2020. (IV. 30.) Korm. rendelet", section: "25/G. §" },
      ["sz_25/G"],
    );
    expect(read.eli).toBe("urn:hu:magyar-kozlony:123-2020-iv-30-korm-rendelet");
    expect(read.response).toMatchObject({
      status: "resolved",
      document: { section: "25/G. §" },
    });
  });

  test("an article is read in the gazette's article anchors", async () => {
    const read = await readHungarian(
      { citation: "2011. évi CXII. törvény", section: "IV. cikk" },
      ["cikk_IV"],
    );
    expect(read.anchors).toEqual(["cikk_IV"]);
    expect(read.response).toMatchObject({
      status: "resolved",
      document: { section: "IV. cikk" },
    });
  });

  test("a bare number is the section, else the article of that number", async () => {
    const read = await readHungarian(
      { citation: "2013. évi V. törvény", section: "3" },
      ["cikk_3"],
    );
    expect(read.anchors).toEqual(["sz_3", "cikk_3"]);
    expect(read.response).toMatchObject({
      status: "resolved",
      document: { section: "3. cikk" },
    });
  });

  test("the citing date picks the code an abbreviation named then", async () => {
    const read = await readHungarian({
      citation: "Ptk.",
      section: "339. §",
      asOf: "2010-01-01",
    });
    expect(read.eli).toBe("urn:hu:magyar-kozlony:1959-evi-iv-torveny");
  });

  test("a decree cited without its signing day asks for it and opens nothing", async () => {
    const read = await readHungarian({
      citation: "123/2020. Korm. rendelet",
      section: "1. §",
    });
    expect(read.eli).toBeUndefined();
    expect(read.response).toMatchObject({
      status: "not_found",
      reason: "unknown_document",
      hint: expect.stringContaining("(IV. 30.)"),
    });
  });

  test("a structured identity names a law by year and number", async () => {
    for (const number of ["5", "V"]) {
      const read = await readHungarian(
        { collection: "törvény", year: "2013", number, section: "6:519" },
        ["sz_6:519"],
      );
      expect(read.eli).toBe(CIVIL_CODE_URN);
    }
    const decree = await readHungarian({
      collection: "Korm. rendelet",
      year: "2020",
      number: "123",
      section: "1",
    });
    expect(decree.eli).toBeUndefined();
    expect(decree.response).toMatchObject({
      status: "not_found",
      reason: "unknown_document",
    });
  });

  test("a citation naming two acts opens neither", async () => {
    const read = await readHungarian({
      citation: "2013. évi V. törvény és 2012. évi I. törvény",
      section: "1. §",
    });
    expect(read.eli).toBeUndefined();
    expect(read.response).toMatchObject({
      status: "not_found",
      reason: "unknown_document",
    });
  });
});

const usHeading = (anchorId: string, text: string): Block => ({
  id: anchorId,
  anchorId,
  type: "heading",
  level: 1,
  inlines: [{ type: "text", text }],
  plainText: text,
});

const usParagraph = (anchorId: string, text: string): Block => ({
  id: anchorId,
  anchorId,
  type: "paragraph",
  inlines: [{ type: "text", text }],
  plainText: text,
});

/** One stored US section: its addresses, and every block of its text. */
type UsDocument = {
  id: SafeId<"legislationDocument">;
  /** The primary key. */
  eli: string;
  /** Further addresses of the same document: sections grouped in one entry. */
  aliases?: readonly string[];
  title: string;
  blocks: readonly Block[];
};

const CIVIL_ACTION: UsDocument = {
  id: createSafeId<"legislationDocument">(),
  eli: "/us/usc/t42/s1983",
  title: "Civil action for deprivation of rights",
  blocks: [
    usHeading("s1983", "§ 1983. Civil action for deprivation of rights"),
    usParagraph("s1983-text_2", "Every person who, under color of any statute"),
  ],
};

/** The levels the Code prints under `28 U.S.C. § 2244(b)(3)`, and one beside them. */
const FINALITY: UsDocument = {
  id: createSafeId<"legislationDocument">(),
  eli: "/us/usc/t28/s2244",
  title: "Finality of determination",
  blocks: [
    usHeading("s2244", "§ 2244. Finality of determination"),
    usParagraph(
      "s2244/a",
      "(a) No circuit or district judge shall be required",
    ),
    usParagraph("s2244/b", "(b)"),
    usParagraph("s2244/b/3", "(3)"),
    usParagraph("s2244/b/3/A", "(A) Before a second or successive application"),
    usParagraph("s2244/b/3/B", "(B) A motion in the court of appeals"),
  ],
};

/**
 * Resolves a US citation against a corpus holding the given documents, each
 * found by its own addresses alone and read through the preview the resolver
 * serves from.
 */
const readUs = async (
  input: Parameters<typeof resolveUsLaw>[0],
  corpus: readonly UsDocument[] = [CIVIL_ACTION, FINALITY],
) => {
  const asked: string[] = [];
  const stored = (id: UsDocument["id"]) =>
    corpus.find((document) => document.id === id) ??
    panic(`${id} is not in the corpus`);
  const response = await resolveUsLaw(input, {
    resolveExpression: (async (expression) => {
      asked.push(expression.eli);
      const document = corpus.find(({ eli: primary, aliases = [] }) =>
        [primary, ...aliases].includes(expression.eli),
      );
      return document === undefined
        ? {
            type: "unknown-work",
            basis: wordingBasis({ scope: expression.eli }),
          }
        : { type: "expression", asOf: "2020-01-01", id: document.id };
    }) satisfies typeof resolveStatuteExpression,
    readDocument: (async (id, _db, _surface, options) => {
      const document = stored(id);
      return {
        ...documentFor("2020-01-01", null, options?.asOf ?? null),
        id,
        eli: document.eli,
        title: document.title,
        country: "USA",
      };
    }) satisfies typeof readPublicLegislationHandler,
    readPreview: (async ({ documentId: id, anchor, citedAnchor, asOf }) => {
      const built = buildProvisionPreview({
        version: { id, country: "USA", language: "en" },
        blocks: stored(id).blocks,
        anchor,
        citedAnchor,
        day: asOf ?? "2026-12-20",
      });
      return built.blocks.length === 0
        ? status(404, provisionMiss(id, anchor, NOT_IN_ACT))
        : projectProvisionPreview({
            ...built,
            country: "USA",
            url: `https://example.test/${citedAnchor ?? anchor}`,
          });
    }) satisfies typeof readProvisionPreviewHandler,
    readRootPreview: (async ({ documentId: id, asOf }) => {
      const { blocks } = stored(id);
      const anchor = blocks.at(0)?.anchorId ?? panic(`${id} has no blocks`);
      const built = buildProvisionPreview({
        version: { id, country: "USA", language: "en" },
        blocks,
        anchor,
        citedAnchor: undefined,
        day: asOf ?? "2026-12-20",
      });
      return projectProvisionPreview({
        ...built,
        country: "USA",
        url: `https://example.test/${anchor}`,
      });
    }) satisfies typeof readDocumentRootPreviewHandler,
    reportUnresolvedAct: (name) => panic(`${name} was reported as a miss`),
    today: () => "2026-12-20",
  });
  return { asked, response };
};

/** A CFR appendix, anchored by the publisher's page id as stored. */
const SUPPLEMENT: UsDocument = {
  id: createSafeId<"legislationDocument">(),
  eli: "https://www.ecfr.gov/current/title-12/part-1026/appendix-Supplement%20I%20to%20Part%201026",
  title: "Supplement I to Part 1026 - Official Interpretations",
  blocks: [
    usHeading(
      "Supplement-I-to-Part-1026",
      "Supplement I to Part 1026 - Official Interpretations",
    ),
    usParagraph("Supplement-I-to-Part-1026-p_1", "Introduction"),
  ],
};

const CHAPTER_APPENDIX: UsDocument = {
  id: createSafeId<"legislationDocument">(),
  eli: "https://www.ecfr.gov/current/title-31/appendix-Appendix%20A%20to%20Chapter%20V",
  title:
    "Appendix A to Chapter V - Information Pertaining to the Sanctions Lists",
  blocks: [
    usHeading("Appendix-A-to-Chapter-V", "Appendix A to Chapter V"),
    usParagraph("Appendix-A-to-Chapter-V-p_1", "Note"),
  ],
};

describe("United States regulation appendices", () => {
  test.each([
    [{ citation: "12 C.F.R. pt. 1026, Supp. I" }, SUPPLEMENT],
    [{ citation: "12 C.F.R. pt. 1026", section: "Supp. I" }, SUPPLEMENT],
    [
      {
        citation: "12 C.F.R. pt. 1026, Supp. I",
        section: "Supplement I to Part 1026",
      },
      SUPPLEMENT,
    ],
    [
      {
        citation: "12 CFR Supplement I to Part 1026",
        section: "12 C.F.R. pt. 1026, Supp. I",
      },
      SUPPLEMENT,
    ],
    [{ citation: "12 CFR", section: "Supplement I to Part 1026" }, SUPPLEMENT],
    [{ citation: "12 CFR Supplement I to Part 1026" }, SUPPLEMENT],
    [{ citation: "31 C.F.R. ch. V, app. A" }, CHAPTER_APPENDIX],
    [{ citation: "Appendix A to Chapter V, Title 31" }, CHAPTER_APPENDIX],
  ])("%o opens the appendix whole", async (input, stored) => {
    const { asked, response } = await readUs(input, [
      SUPPLEMENT,
      CHAPTER_APPENDIX,
    ]);
    const [root, first] = stored.blocks;
    expect(asked).toEqual([stored.eli]);
    expect(response).toMatchObject({
      status: "resolved",
      document: {
        kind: "provision",
        eli: stored.eli,
        title: stored.title,
        section: decodeURIComponent(
          stored.eli.slice(stored.eli.indexOf("/appendix-") + 10),
        ),
        readerUrl: `https://example.test/${root?.anchorId ?? "none"}`,
        blocks: [{ anchorId: first?.anchorId }],
      },
    });
  });

  test.each([
    "12 C.F.R. Supp. I",
    "14 C.F.R. SFAR No. 108",
    "12 C.F.R. pt. 1026, Supp. I, cmt. 18(c)-1",
  ])("%s names an appendix it cannot place", async (citation) => {
    const { asked, response } = await readUs({ citation });
    expect(asked).toEqual([]);
    expect(response).toMatchObject({
      status: "not_found",
      reason: "unknown_document",
      hint: expect.stringContaining("Cite one CFR appendix"),
    });
  });

  test("the returned appendix identifier can be repeated verbatim", async () => {
    const citation = "10 CFR pt. 2, app. B";
    const section = "Appendix B to 10 CFR Part 2";
    const { asked } = await readUs({ citation, section });
    expect(asked).toEqual([
      "https://www.ecfr.gov/current/title-10/part-2/appendix-Appendix%20B%20to%2010%20CFR%20Part%202",
    ]);
  });

  test("an appendix not on file is an unknown Work", async () => {
    const { asked, response } = await readUs(
      { citation: "14 C.F.R. pt. 25, app. C" },
      [SUPPLEMENT],
    );
    expect(asked).toEqual([
      "https://www.ecfr.gov/current/title-14/part-25/appendix-Appendix%20C%20to%20Part%2025",
    ]);
    expect(response).toMatchObject({ status: "not_found" });
  });
});

describe("United States law citations", () => {
  test.each([
    { citation: "42 U.S.C. § 1983" },
    { citation: "42 USC 1983" },
    { citation: "42 U.S.C.", section: "1983" },
    { citation: "42 U.S.C. §", section: "1983" },
    { citation: "42 U.S.C.", section: "§ 1983" },
    { citation: "42 U.S.C. § 1983", section: "1983" },
    { citation: "42 U.S.C. § 1983", section: "§ 1983" },
    { citation: "section 1983 of title 42, United States Code" },
  ])(
    "$citation with section $section opens the whole section",
    async (input) => {
      const { asked, response } = await readUs(input);
      expect(asked).toEqual(["/us/usc/t42/s1983"]);
      expect(response).toMatchObject({
        status: "resolved",
        document: {
          country: "USA",
          documentId: CIVIL_ACTION.id,
          eli: "/us/usc/t42/s1983",
          section: "§ 1983",
          versionStatus: "current",
          blocks: [{ anchorId: "s1983-text_2" }],
        },
      });
    },
  );

  test.each([
    // As an opinion in `us-code-citations.courtlistener.ndjson.gz` cites it.
    { citation: "28 U.S.C. § 2244(b)(3)(A)" },
    { citation: "28 U.S.C.", section: "2244(b)(3)(A)" },
    { citation: "28 U.S.C. § 2244", section: "2244(b)(3)(A)" },
    { citation: "28 U.S.C. § 2244", section: "(b)(3)(A)" },
    { citation: "28 U.S.C. § 2244(b)(3)", section: "(b)(3)(A)" },
    // The more exact of the two wins, wherever it stands.
    { citation: "28 U.S.C. § 2244(b)(3)(A)", section: "2244" },
    { citation: "28 U.S.C. § 2244(b)(3)(A)", section: "2244(b)(3)" },
  ])("$citation with section $section opens that paragraph", async (input) => {
    const { response } = await readUs(input);
    expect(response).toMatchObject({
      status: "resolved",
      document: {
        documentId: FINALITY.id,
        section: "§ 2244(b)(3)(A)",
        readerUrl: "https://example.test/s2244/b/3/A",
        blocks: [{ anchorId: "s2244/b/3/A" }],
      },
    });
  });

  test("a paragraph opens with the levels printed under it, and no others", async () => {
    const { response } = await readUs({ citation: "28 U.S.C. § 2244(b)(3)" });
    expect(response).toMatchObject({
      status: "resolved",
      document: {
        section: "§ 2244(b)(3)",
        blocks: [
          { anchorId: "s2244/b/3" },
          { anchorId: "s2244/b/3/A" },
          { anchorId: "s2244/b/3/B" },
        ],
      },
    });
  });

  test.each([
    { citation: "12 C.F.R. § 1026.18(c)" },
    { citation: "12 C.F.R.", section: "1026.18(c)" },
  ])("$citation with section $section opens the regulation", async (input) => {
    const { asked, response } = await readUs(input, [
      {
        id: documentId,
        eli: "https://www.ecfr.gov/current/title-12/section-1026.18",
        title: "Content of disclosures",
        blocks: [
          usHeading("s1026.18", "§ 1026.18 Content of disclosures."),
          usParagraph("s1026.18/c", "(c) Itemization of amount financed."),
        ],
      },
    ]);
    expect(asked).toEqual([
      "https://www.ecfr.gov/current/title-12/section-1026.18",
    ]);
    expect(response).toMatchObject({
      status: "resolved",
      document: { section: "§ 1026.18(c)" },
    });
  });

  test.each([
    // Two provisions, never a pick between them.
    ["42 U.S.C. § 1983", "1985", "different provisions"],
    ["42 U.S.C. § 1983(a)", "1983(b)", "different provisions"],
    [
      "12 C.F.R. pt. 1026, Supp. I",
      "Appendix A to Part 1026",
      "different provisions",
    ],
    [
      "12 C.F.R. pt. 1026, Supp. I",
      "13 CFR Supplement I to Part 1026",
      "different provisions",
    ],
    ["12 C.F.R. pt. 1026, Supp. I", "1026.18", "different provisions"],
    ["42 U.S.C. §§ 1981-1983", undefined, "range"],
    ["42 U.S.C. § 1983 et seq.", "1983", "range"],
    ["42 U.S.C.", "1981-1983", "range"],
    ["42 U.S.C. §§ 1983, 1985", "1983", "several"],
    ["28 U.S.C. § 1331 (2018)", "1331", "without other words"],
    // A number the reader declined is not replaced by the section beside it.
    ["42 U.S.C. § 2000-5", "1983", "Cite one section"],
    ["50 U.S.C. App. § 1", "1", "Cite one section"],
    ["15 U.S.C. ch. 2", "1", "Cite one section"],
    ["Clayton Act", "5", "Cite one section"],
    ["42 U.S.C.", "civil rights", "Cite one section"],
    ["§ 1983", "1983", "Cite one section"],
    ["0/0000", undefined, "Cite one section"],
  ])("%s with section %s opens nothing", async (citation, section, hint) => {
    const { asked, response } = await readUs({ citation, section });
    expect(asked).toEqual([]);
    expect(response).toMatchObject({
      status: "not_found",
      reason: "unknown_document",
      hint: expect.stringContaining(hint),
    });
  });

  test("a title and code alone asks for the section", async () => {
    for (const citation of ["42 U.S.C.", "12 C.F.R."]) {
      const { asked, response } = await readUs({ citation });
      expect(asked).toEqual([]);
      expect(response).toEqual({
        status: "incomplete_identifier",
        missing: ["section"],
      });
    }
  });

  test("a section that reads as none never answers with the whole section", async () => {
    const { asked, response } = await readUs({
      citation: "42 U.S.C. § 1983",
      section: "civil rights",
    });
    expect(asked).toEqual([]);
    expect(response).toMatchObject({
      status: "not_found",
      reason: "unparsed_section",
      basis: { scope: "/us/usc/t42/s1983" },
    });
  });

  test("a paragraph the section does not have is unknown, never the whole section", async () => {
    const { response } = await readUs({ citation: "42 U.S.C. § 1983(z)" });
    expect(response).toMatchObject({
      status: "not_found",
      reason: "unknown_section",
      basis: { read: "provision", completeness: "complete" },
    });
  });

  test("a structured identity is answered with how to cite", async () => {
    const { asked, response } = await readUs({
      collection: "U.S.C.",
      year: "2024",
      number: "42",
      section: "1983",
    });
    expect(asked).toEqual([]);
    expect(response).toMatchObject({
      status: "not_found",
      reason: "unknown_document",
      hint: expect.stringContaining("42 U.S.C. § 1983"),
    });
  });

  // The Code prints `[§§ 75, 76. Transferred]` as one entry that carries the
  // two addresses `/us/usc/t45/s75 /us/usc/t45/s76`.
  const TRANSFERRED_TOGETHER: UsDocument = {
    id: createSafeId<"legislationDocument">(),
    eli: "/us/usc/t45/s75",
    aliases: ["/us/usc/t45/s76"],
    title: "Transferred",
    blocks: [
      usHeading("s75", "§§ 75, 76. Transferred"),
      usParagraph("s75-text_2", "Section 75 was transferred to section 466a"),
    ],
  };

  test("a section grouped with others opens the document that holds it, and says so", async () => {
    const corpus = [CIVIL_ACTION, TRANSFERRED_TOGETHER];
    const own = await readUs({ citation: "45 U.S.C. § 75" }, corpus);
    const other = await readUs({ citation: "45 U.S.C. § 76" }, corpus);
    const paragraph = await readUs({ citation: "45 U.S.C. § 76(a)" }, corpus);
    expect(own.response).toMatchObject({
      status: "resolved",
      document: { documentId: TRANSFERRED_TOGETHER.id, section: "§ 75" },
    });
    expect(other.asked).toEqual(["/us/usc/t45/s76"]);
    expect(other.response).toMatchObject({
      status: "resolved",
      document: {
        documentId: TRANSFERRED_TOGETHER.id,
        eli: "/us/usc/t45/s76",
        section: "§ 76 (filed under § 75)",
        blocks: [{ anchorId: "s75-text_2" }],
      },
    });
    expect(paragraph.response).toMatchObject({
      status: "not_found",
      reason: "unknown_section",
    });
  });

  test.each(["45 U.S.C. § 74", "45 U.S.C. § 77", "42 U.S.C. § 75"])(
    "%s, which the group does not carry, is not on file",
    async (citation) => {
      const { response } = await readUs({ citation }, [
        CIVIL_ACTION,
        TRANSFERRED_TOGETHER,
      ]);
      expect(response).toMatchObject({
        status: "not_found",
        reason: "unknown_document",
      });
    },
  );

  /** Both pages of a number the Code prints twice: same anchors, two addresses. */
  const printedTwice = (
    address: string,
    paragraphs: readonly [first: readonly string[], second: readonly string[]],
  ) => {
    const section = address.slice(address.lastIndexOf("/") + 1);
    const page = (
      pageEli: string,
      title: string,
      letters: readonly string[],
    ): UsDocument => ({
      id: createSafeId<"legislationDocument">(),
      eli: pageEli,
      title,
      blocks: [
        usHeading(section, title),
        usParagraph(`${section}-text_2`, title),
        ...letters.map((letter) =>
          usParagraph(`${section}/${letter}`, `(${letter}) ${title}`),
        ),
      ],
    });
    return [
      page(address, "The first enactment", paragraphs[0]),
      page(`${address}/other`, "The second enactment", paragraphs[1]),
    ] as const;
  };

  const citationOf = (address: string) => {
    const identity = usSectionIdentity(address);
    return identity.type === "section"
      ? {
          code: `${String(identity.work.title)} U.S.C.`,
          section: identity.work.section,
        }
      : panic(`${address} is no section`);
  };

  test.each([...US_CODE_CONCURRENT_SECTIONS])(
    "%s, printed twice, answers with both sections and picks neither",
    async (address) => {
      const [first, second] = printedTwice(address, [["a"], ["a"]]);
      const { code, section } = citationOf(address);
      for (const [path, anchor] of [
        ["", ""],
        ["(a)", "/a"],
      ] as const) {
        for (const input of [
          { citation: `${code} § ${section}${path}` },
          { citation: code, section: `${section}${path}` },
          { citation: `${code} § ${section}${path}`, section },
        ]) {
          const { asked, response } = await readUs(input, [second, first]);
          expect(asked).toEqual([address, `${address}/other`]);
          expect(response).toEqual({
            status: "ambiguous",
            candidates: [],
            provisionCandidates: [first, second].map(
              ({ id, eli: own, title }) => ({
                consolidationId: id,
                eli: own,
                title,
                section: `§ ${section}${path}`,
                readerUrl: `https://example.test/s${section}${anchor}`,
              }),
            ),
          });
        }
      }
    },
  );

  test("a paragraph only one of the two sections has names that section", async () => {
    // 5 U.S.C. § 3598 is printed with paragraphs (a) to (f), and again with
    // (a) to (g).
    const [first, second] = printedTwice("/us/usc/t5/s3598", [
      ["a", "b", "c", "d", "e", "f"],
      ["a", "b", "c", "d", "e", "f", "g"],
    ]);
    const corpus = [first, second];
    const shared = await readUs({ citation: "5 U.S.C. § 3598(f)" }, corpus);
    const own = await readUs({ citation: "5 U.S.C. § 3598(g)" }, corpus);
    const neither = await readUs({ citation: "5 U.S.C. § 3598(h)" }, corpus);
    expect(shared.response).toMatchObject({
      status: "ambiguous",
      provisionCandidates: [
        { consolidationId: first.id },
        { consolidationId: second.id },
      ],
    });
    expect(own.response).toMatchObject({
      status: "resolved",
      document: {
        documentId: second.id,
        eli: "/us/usc/t5/s3598/other",
        section: "§ 3598(g)",
      },
    });
    expect(neither.response).toMatchObject({
      status: "not_found",
      reason: "unknown_section",
    });
  });

  test("a section on file never stands in for its missing twin", async () => {
    const [first, second] = printedTwice("/us/usc/t28/s1932", [[], ["1"]]);
    for (const only of [first, second]) {
      for (const citation of ["28 U.S.C. § 1932", "28 U.S.C. § 1932(1)"]) {
        const { response } = await readUs({ citation }, [only]);
        if (citation.endsWith("(1)") && only === first) {
          // The missing section may be the one that has the paragraph.
          expect(response).toMatchObject({
            status: "not_found",
            reason: "unknown_document",
          });
          continue;
        }
        expect(response).toMatchObject({
          status: "ambiguous",
          provisionCandidates: [{ consolidationId: only.id }],
          candidateSet: "truncated",
        });
      }
    }
    const { response } = await readUs({ citation: "28 U.S.C. § 1932" }, []);
    expect(response).toMatchObject({
      status: "not_found",
      reason: "unknown_document",
    });
  });

  test("a section on file with no text is not called unknown", async () => {
    const { response } = await readUs({ citation: "12 C.F.R. § 1026.50" }, [
      {
        id: documentId,
        eli: "https://www.ecfr.gov/current/title-12/section-1026.50",
        title: "[Reserved]",
        blocks: [usHeading("s1026.50", "§ 1026.50 [Reserved]")],
      },
    ]);
    expect(response).toMatchObject({
      status: "not_found",
      reason: "document_unavailable",
      hint: expect.stringContaining('"[Reserved]"'),
    });
  });
});

describe("country admission", () => {
  test("a resolver alone opens no country", async () => {
    expect(PUBLIC_COUNTRY_CAPABILITIES.USA.legislation).not.toBe("admitted");
    expect(
      await resolveLawCitation({
        admission,
        country: "USA",
        input: { citation: "42 U.S.C. § 1983" },
      }),
    ).toEqual({ status: "country_unavailable" });
  });

  test("returns country unavailable for an unsupported country", async () => {
    expect(
      await resolveLawCitation({
        admission,
        country: "DEU",
        input: { citation: "unknown" },
      }),
    ).toEqual({
      status: "country_unavailable",
    });
  });
});

for (const country of PUBLIC_COUNTRIES.filter(
  (candidate) =>
    PUBLIC_COUNTRY_CAPABILITIES[candidate].legislation === "admitted",
)) {
  test(`advertised legislation country ${country} has a citation resolver`, async () => {
    expect(
      await resolveLawCitation({
        admission,
        country,
        input: { citation: "0/0000" },
      }),
    ).toMatchObject({ status: "not_found", reason: "unknown_document" });
  });
}

for (const country of PUBLIC_COUNTRIES.filter(
  (candidate) =>
    PUBLIC_COUNTRY_CAPABILITIES[candidate].legislation !== "admitted",
)) {
  test(`legislation country ${country} answers unavailable until admitted`, async () => {
    // A citation the Hungarian grammar reads: a resolver alone opens nothing.
    expect(
      await resolveLawCitation({
        admission,
        country,
        input: { citation: "2013. évi V. törvény", section: "6:519. §" },
      }),
    ).toEqual({ status: "country_unavailable" });
  });
}

describe("provision citations in skill prose", () => {
  const legalDay = () => "2026-10-14";

  test.each([
    "§ 204/1 o. s. ř.",
    "§ 204 odst. 1 OSŘ",
    "§ 204 odst. 1 zákona č. 99/1963 Sb.",
  ])("%s keeps its exact paragraph and original offset", (citation) => {
    const prefix = "Lhůta podle ";
    expect(locateLawCitations(prefix + citation, legalDay)).toMatchObject([
      {
        start: prefix.length,
        target: {
          country: "CZE",
          eli: "https://www.e-sbirka.cz/eli/cz/sb/1963/99",
          anchor: "par_204-odst_1",
        },
      },
    ]);
  });

  test("the first section retains its preceding act identifier", () => {
    const mentions = locateLawCitations(
      "Zákon č. 99/1963 Sb., § 204 odst. 1; § 205 odst. 1 OSŘ",
      legalDay,
    );
    expect(mentions.map((item) => item.target?.anchor)).toEqual([
      "par_204-odst_1",
      "par_205-odst_1",
    ]);
  });

  test("each clause keeps its own leading act and absolute offset", () => {
    const line =
      "Zákon č. 99/1963 Sb., § 204 odst. 1; zákon č. 89/2012 Sb., § 205 odst. 1";
    expect(locateLawCitations(line, legalDay)).toMatchObject([
      {
        start: line.indexOf("§"),
        target: {
          eli: "https://www.e-sbirka.cz/eli/cz/sb/1963/99",
          anchor: "par_204-odst_1",
        },
      },
      {
        start: line.lastIndexOf("§"),
        target: {
          eli: "https://www.e-sbirka.cz/eli/cz/sb/2012/89",
          anchor: "par_205-odst_1",
        },
      },
    ]);
  });

  test("an unresolved mention does not borrow a later act", () => {
    const mentions = locateLawCitations(
      "§ 77 neznámého předpisu; § 204/1 OSŘ; § 204/1 OSŘ",
      legalDay,
    );
    expect(mentions.map(({ target }) => target?.anchor)).toEqual([
      undefined,
      "par_204-odst_1",
      "par_204-odst_1",
    ]);
  });
});
