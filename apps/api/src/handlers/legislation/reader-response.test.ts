import { expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import {
  isEligibleLegislationExpression,
  LEGISLATION_EXPRESSION_KINDS,
  LEGISLATION_WINDOW_DISPOSITIONS,
  statedUntilFields,
} from "@stll/api-contract/legislation-expression";
import { LEGISLATION_DOCUMENT_STATUSES } from "@stll/api-contract/legislation-status";
import type { DocumentAst } from "@stll/legal-ast/document-ast";
import { WHOLE_DOCUMENT_WINDOW } from "@stll/legal-ast/document-window";
import { E_SBIRKA_ANCHORS } from "@stll/legal-ast/statute-anchor-scheme";
import { assertProperty } from "@stll/property-testing";

import {
  everyPrintedReading,
  readProvision,
} from "@/api/handlers/legislation/provision-text";
import {
  PREVIEW_BLOCK_MAX,
  PREVIEW_HEADING_MAX,
  projectProvisionHistoryItem,
  projectProvisionPreview,
  projectStatuteAmendments,
  projectStatuteReader,
  projectStatuteVersion,
  provisionHistorySuccessResponseSchema,
  provisionPreviewSuccessResponseSchema,
  readerTextBytes,
  statuteReaderSuccessResponseSchema,
  statuteVersionsSuccessResponseSchema,
} from "@/api/handlers/legislation/reader-response";
import { createHttpApp } from "@/api/http/app";
import { routes } from "@/api/http/route";
import { createSafeId } from "@/api/lib/branded-types";
import { toRouteJsonSchema } from "@/api/lib/json-schema/valibot-to-json-schema";
import { canonicalCorpusJson } from "@/api/lib/legal-search/corpus-aggregate-cache";
import { wordingCheck } from "@/api/lib/legal-search/legal-answer-basis";
import { legislationAmendmentEffectSchema } from "@/api/lib/legal-search/legislation-amendment-effect";
import { AMENDMENTS_NOT_TRACKED } from "@/api/lib/legal-search/legislation-amendments";
import type { LegislationAmendmentRelation } from "@/api/lib/legal-search/legislation-ingestion-types";
import { buildProvisionPreview } from "@/api/lib/legal-search/legislation-provision-preview";
import { effectOpensVersion } from "@/api/lib/legal-search/legislation-validity-window";
import { LIMITS } from "@/api/lib/limits";
import { errorBoundary } from "@/api/lib/observability/request-lifecycle";
import { brandPersistedLegislationDocumentId } from "@/api/lib/safe-id-boundaries";
import { projectPublicErrorBody } from "@/api/lib/search/public-error-response";
import { truncateTextBytes } from "@/api/lib/search/response-text-bounds";
import { responseSchemaByteBound } from "@/api/tests/helpers/response-schema-byte-bound";
import { serveForTest } from "@/api/tests/helpers/test-server";
import { scriptAct } from "@/api/tests/inline-script-act";

import {
  projectInconsistentVersion,
  projectResolveStatutesResponse,
  projectStatuteListItem,
} from "./catalog-response";
import { projectLegislationSearchHit } from "./search-response";

/** The serialized bound the response schema's JSON Schema rendering implies. */
const byteBound = (schema: v.GenericSchema) =>
  responseSchemaByteBound(toRouteJsonSchema(schema));

const id = brandPersistedLegislationDocumentId(
  "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
);
const hostileText = fc
  .array(
    fc.constantFrom(
      "ř",
      "😀",
      "\u0000",
      "\ud800",
      '"',
      "\\",
      "&amp;",
      "&#x1f600;",
    ),
    {
      minLength: 1,
      maxLength: 30,
    },
  )
  .map((parts) => parts.join(""));
const version = (text: string) =>
  ({
    id,
    eli: text,
    slug: text,
    title: text,
    country: text,
    language: text,
    documentType: text,
    status: "historical",
    statusDay: "2026-12-01",
    claimCutoff: null,
    effectiveDate: text,
    versionValidFrom: text,
    versionValidTo: text,
    expressionKind: "consolidation",
    windowDisposition: "effective",
    windowDispositionBasis: null,
    sourceUrl: text,
    documentUrl: text,
    isDefault: true,
    amendedBy: AMENDMENTS_NOT_TRACKED,
  }) as const;

test("reader metadata is byte bounded while complete official text survives", async () => {
  await assertProperty(
    "reader metadata is byte bounded while complete official text survives",
    fc.property(hostileText, (fragment) => {
      const text = fragment.repeat(8000);
      const {
        isDefault: _isDefault,
        amendedBy: _amendedBy,
        ...metadata
      } = version(text);
      const body = {
        ...metadata,
        createdAt: new Date(0),
        pendingChanges: AMENDMENTS_NOT_TRACKED,
        updatedAt: new Date(0),
        citedBy: {
          status: "counted" as const,
          count: 0,
          tracking: "partly_tracked" as const,
        },
        allowsDerivedAi: true,
        sections: [{ index: 0, type: "unknown" as const, title: text, text }],
        documentAst: {},
        fulltext: text,
        documentWindow: WHOLE_DOCUMENT_WINDOW,
      };
      const result = projectStatuteReader(body);
      expect(v.is(statuteReaderSuccessResponseSchema, result)).toBe(true);
      expect(result.fulltext).toBe(text);
      expect(result.documentAst).toBe(body.documentAst);
      expect(result.sections?.at(0)?.text).toBe(text);
      const envelope = {
        ...result,
        fulltext: null,
        documentAst: null,
        sections: result.sections?.map((section) => ({ ...section, text: "" })),
      };
      const metadataSchema = v.omit(statuteReaderSuccessResponseSchema, [
        "fulltext",
        "documentAst",
        "sections",
      ]);
      const sectionSchema =
        statuteReaderSuccessResponseSchema.entries.sections.options[0].item;
      const projectedSectionSchema = v.omit(sectionSchema, ["text"]);
      const metadataEnvelope = { ...envelope, sections: undefined };
      const metadataBytes = Buffer.byteLength(JSON.stringify(metadataEnvelope));
      const section = result.sections?.at(0);
      expect(metadataBytes).toBeLessThanOrEqual(byteBound(metadataSchema));
      expect(
        Buffer.byteLength(
          JSON.stringify({
            index: section?.index,
            type: section?.type,
            title: section?.title,
          }),
        ),
      ).toBeLessThanOrEqual(byteBound(projectedSectionSchema));
    }),
  );
});

test("version pages serialize within the bound derived from every metadata field", async () => {
  await assertProperty(
    "version pages serialize within the bound derived from every metadata field",
    fc.property(hostileText, (fragment) => {
      const text = fragment.repeat(8000);
      const count = LIMITS.legislationVersionsPageSizeMax;
      const item = projectStatuteVersion(version(text));
      const result = {
        items: Array.from({ length: count }, () => item),
        limit: count,
        nextCursor: "x".repeat(readerTextBytes.cursor),
      };
      expect(v.is(statuteVersionsSuccessResponseSchema, result)).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(
        byteBound(statuteVersionsSuccessResponseSchema),
      );
    }),
  );
});

test("a version list row states its kind and never a tested date", () => {
  for (const expressionKind of LEGISLATION_EXPRESSION_KINDS) {
    for (const windowDisposition of LEGISLATION_WINDOW_DISPOSITIONS) {
      const row = {
        ...version("2024-01-01"),
        versionValidTo: null,
        expressionKind,
        windowDisposition,
      };
      expect(projectStatuteVersion(row).wordingCheck).toBe(
        wordingCheck(row, null),
      );
      expect(projectStatuteVersion(row).wordingCheck).not.toBe("dated_wording");
    }
  }
});

test("provision history pages keep each preview wording inside its byte budget", async () => {
  await assertProperty(
    "provision history pages keep each preview wording inside its byte budget",
    fc.property(hostileText, (fragment) => {
      const text = fragment.repeat(8000);
      const row = {
        documentId: id,
        allowsDerivedAi: true,

        claimCutoff: null,
        documentStatus: "historical",
        versionValidFrom: text,
        versionValidTo: text,
        expressionKind: "consolidation",
        windowDisposition: "effective",
        windowDispositionBasis: null,
        status: "found",
        statusDay: "2026-12-01",
        wordingChange: "changed",
        text,
      } as const;
      const count = LIMITS.legislationProvisionHistoryPageSizeMax;
      const item = projectProvisionHistoryItem({
        otherGaps: [],
        ...row,
        governingText: [{ anchor: text, position: "closing", text }],
        country: "CZE",
        slug: "89-2012-sb",
        sourceUrl: "https://www.e-sbirka.cz/sb/2012/89",
      });
      const result = {
        items: Array.from({ length: count }, () => item),
        limit: count,
        nextCursor: "x".repeat(readerTextBytes.cursor),
      };
      expect(v.is(provisionHistorySuccessResponseSchema, result)).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(
        byteBound(provisionHistorySuccessResponseSchema),
      );
    }),
  );
});

test("citation previews cap block count and serialize within their derived byte budget", async () => {
  await assertProperty(
    "citation previews cap block count and serialize within their derived byte budget",
    fc.property(hostileText, (fragment) => {
      const text = fragment.repeat(8000);
      const heading = { id: text, anchorId: text, level: 1 as const, text };
      const result = projectProvisionPreview({
        otherGaps: [],
        country: text,
        url: text,
        documentId: id,
        language: text,
        anchorId: text,
        citedAnchorId: text,
        windowEnd: { type: "stated-until", on: "2030-01-01" },
        wordingOnDay: { status: "undated" },
        headings: Array.from(
          { length: PREVIEW_HEADING_MAX + 1 },
          () => heading,
        ),
        heading,
        blocks: Array.from({ length: PREVIEW_BLOCK_MAX + 1 }, () => ({
          id: text,
          anchorId: text,
          text,
        })),
      });
      expect(v.is(provisionPreviewSuccessResponseSchema, result)).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(
        byteBound(provisionPreviewSuccessResponseSchema),
      );
    }),
  );
});

test("citation previews preserve their metadata through response encoding", async () => {
  const preview = {
    documentId: id,
    country: "CZE",
    url: "https://example.test/statutes/fixture#par_1",
    language: "cs",
    anchorId: "par_1",
    citedAnchorId: null,
    wordingOnDay: { status: "undated" as const },
    headings: [],
    heading: null,
    blocks: [
      { id: "paragraph-1", anchorId: "par_1", text: "Text ustanovení." },
    ],
  };
  const encoded = projectProvisionPreview({ ...preview, otherGaps: [] });
  await using server = serveForTest(
    createHttpApp({
      routes: routes({
        "/preview": {
          GET: {
            access: "public",
            config: {
              effect: "read",
              response: { 200: provisionPreviewSuccessResponseSchema },
            },
            run: async () => await Promise.resolve(encoded),
          },
        },
      }),
      middleware: [errorBoundary],
    }),
  );
  const response = await server.fetch(new Request("http://localhost/preview"));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual(preview);
});

test("reader plain text keeps literal markup and entities as text", async () => {
  await assertProperty(
    "reader plain text keeps literal markup and entities as text",
    fc.property(
      fc.array(fc.constantFrom("<mark>", "</mark>", "&amp;", "x", "ř"), {
        minLength: 1,
        maxLength: 40,
      }),
      fc.integer({ min: 1, max: 4000 }),
      (tokens, repeat) => {
        const text = tokens.join("").repeat(repeat);
        const preview = projectProvisionPreview({
          otherGaps: [],
          country: "CZE",
          url: null,
          documentId: id,
          language: "cs",
          anchorId: "par_1",
          citedAnchorId: null,
          wordingOnDay: { status: "undated" },
          headings: [],
          heading: null,
          blocks: [{ id: "1", anchorId: "par_1", text }],
        }).blocks.at(0)?.text;
        const history = projectProvisionHistoryItem({
          otherGaps: [],
          country: "CZE",
          slug: "89-2012-sb",
          sourceUrl: "https://www.e-sbirka.cz/sb/2012/89",
          documentId: id,
          allowsDerivedAi: true,

          claimCutoff: null,
          documentStatus: "unknown",
          versionValidFrom: null,
          versionValidTo: null,
          expressionKind: "consolidation",
          windowDisposition: "effective",
          windowDispositionBasis: null,
          status: "found",
          wordingChange: "unchanged",
          text,
          governingText: [],
        });
        if (history.status !== "found") {
          throw new Error("Expected a found history item");
        }
        for (const [projected, maxBytes] of [
          [preview, readerTextBytes.previewText],
          [history.text, readerTextBytes.provisionText],
        ] as const) {
          expect(text.startsWith(projected ?? "")).toBe(true);
          expect(Buffer.byteLength(projected ?? "")).toBeLessThanOrEqual(
            maxBytes,
          );
          if (Buffer.byteLength(text) <= maxBytes) {
            expect(projected).toBe(text);
          }
        }
      },
    ),
  );
});

test("reader response serialization preserves the complete official AST and text while bounding metadata", async () => {
  const officialText = "§ 1 Řádné znění zákona 👩‍⚖️ &amp; ".repeat(10_000);
  const documentAst = {
    version: 1,
    source: {
      system: "official-publisher",
      documentId: "act-1",
      webUrl: "https://example.test/act/1",
      printUrl: "https://example.test/act/1/print",
    },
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
        id: "paragraph-1",
        anchorId: "par_1",
        type: "paragraph",
        inlines: [{ type: "text", text: officialText }],
        plainText: officialText,
      },
    ],
  } satisfies DocumentAst;
  const {
    isDefault: _isDefault,
    amendedBy: _amendedBy,
    ...metadata
  } = version(officialText);
  const projected = projectStatuteReader({
    ...metadata,
    createdAt: new Date(0),
    pendingChanges: AMENDMENTS_NOT_TRACKED,
    updatedAt: new Date(0),
    citedBy: { status: "counted", count: 0, tracking: "partly_tracked" },
    allowsDerivedAi: true,
    documentAst,
    fulltext: officialText,
    documentWindow: WHOLE_DOCUMENT_WINDOW,
    sections: [
      { index: 0, type: "unknown", title: officialText, text: officialText },
    ],
  });
  expect(Buffer.byteLength(officialText)).toBeGreaterThan(
    readerTextBytes.provisionText,
  );
  expect(Buffer.byteLength(projected.title)).toBeLessThanOrEqual(
    readerTextBytes.title,
  );
  expect(
    Buffer.byteLength(projected.sections?.at(0)?.title ?? ""),
  ).toBeLessThanOrEqual(readerTextBytes.sectionTitle);
  await using server = serveForTest(
    createHttpApp({
      routes: routes({
        "/statute": {
          GET: {
            access: "public",
            config: {
              effect: "read",
              response: { 200: statuteReaderSuccessResponseSchema },
            },
            run: async () => await Promise.resolve(projected),
          },
        },
      }),
      middleware: [errorBoundary],
    }),
  );
  const response = await server.fetch(new Request("http://localhost/statute"));
  expect(response.status).toBe(200);
  // Compare the actual wire object, including all inline text, to the complete
  // source fixture: schema encoding must not clean or narrow the AST payload.
  expect(await response.json()).toEqual({
    ...projected,
    documentAst,
    fulltext: officialText,
    sections: [
      {
        index: 0,
        type: "unknown",
        title: projected.sections?.at(0)?.title,
        text: officialText,
      },
    ],
  });
});

test("amendment previews preserve same-day actors, staged starts, and source gaps", () => {
  const sourceId = createSafeId<"legislationSource">();
  const relation = {
    sourceId,
    targetEli: "/eli/cz/sb/2012/89",
    language: "cs",
    publisherId: "effect-a",
    amendingEli: "/eli/cz/sb/2026/159",
    amendingTitle: "Amending act",
    amendingAnchor: null,
    affectedAnchor: "par_1830a",
    changeKind: "inserted",
    effectiveType: "date",
    effectiveDate: "2027-01-01",
    effectiveText: null,
    publisherInstruction: null,
    effectDetails: null,
    observations: null,
  } as const;
  const page = {
    items: [
      relation,
      {
        ...relation,
        publisherId: "effect-b",
        amendingEli: "/eli/cz/sb/2026/160",
      },
      {
        ...relation,
        publisherId: "effect-c",
        effectiveDate: "2027-07-01",
        affectedAnchor: "par_1830b",
      },
    ],
    limit: 500,
    nextCursor: null,
  };
  const snapshot = {
    observedAt: new Date("2026-10-16T10:00:00Z"),
    coverage: {
      type: "partial",
      unlocatedRelations: 1,
      reason: "Publisher relation has no provision",
    },
  } as const;
  const result = projectStatuteAmendments({ page, snapshot });
  expect(
    result.items.map(({ amendingEli, effectiveDate }) => [
      amendingEli,
      effectiveDate,
    ]),
  ).toEqual([
    ["/eli/cz/sb/2026/159", "2027-01-01"],
    ["/eli/cz/sb/2026/160", "2027-01-01"],
    ["/eli/cz/sb/2026/159", "2027-07-01"],
  ]);
  expect(result.coverage).toEqual(snapshot.coverage);
  // Nothing was read for the act: the answer says so instead of an empty list
  // that reads as no amendment.
  expect(projectStatuteAmendments({ page, snapshot: null })).toEqual({
    items: [],
    observedAt: null,
    coverage: { type: "not-tracked" },
    truncated: false,
  });
  expect(
    projectStatuteAmendments({ page: { ...page, items: [] }, snapshot })
      .coverage.type,
  ).toBe("partial");
  // A stored coverage carrying a key the closed response schema refuses
  // projects to its known fields only.
  const widened = {
    ...snapshot,
    coverage: { ...snapshot.coverage, publisherNote: "extra" },
  };
  expect(
    projectStatuteAmendments({ page, snapshot: widened }).coverage,
  ).toEqual(snapshot.coverage);
});

test.each(["ř", "漢", "🧑"] as const)(
  "a bounded conditional excerpt keeps nonblank %s evidence without changing the admitted text",
  (glyph) => {
    const sourceText = `${" ".repeat(8192 - glyph.length)}${glyph}`;
    const effective = v.parse(legislationAmendmentEffectSchema, {
      type: "conditional",
      condition: { text: sourceText, label: null },
      workingDate: "2999-01-01",
      actualDate: null,
    });
    if (effective.type !== "conditional") {
      throw new Error("Expected a conditional fixture");
    }
    expect(effective.condition.text).toBe(sourceText);
    expect(Buffer.byteLength(sourceText)).toBeGreaterThan(8192);
    expect(truncateTextBytes(sourceText, 8192).trim()).toBe("");
    const relation = {
      publisherId: "publisher:condition-1",
      amendingEli: "https://example.test/acts/2026/101",
      amendingTitle: null,
      amendingAnchor: null,
      affectedAnchor: "section-5",
      changeKind: "changed",
      effective,
      publisherInstruction: null,
    } satisfies LegislationAmendmentRelation;
    const row = {
      sourceId: createSafeId<"legislationSource">(),
      targetEli: "https://example.test/acts/2020/10",
      language: "en",
      publisherId: relation.publisherId,
      amendingEli: relation.amendingEli,
      amendingTitle: relation.amendingTitle,
      amendingAnchor: relation.amendingAnchor,
      affectedAnchor: relation.affectedAnchor,
      changeKind: relation.changeKind,
      publisherInstruction: relation.publisherInstruction,
      effectiveType: "not-stated",
      effectiveDate: null,
      effectiveText: sourceText,
      effectDetails: effective,
      observations: [
        {
          status: "present",
          channel: "bulk",
          observedAt: "2026-10-20T10:00:00Z",
          relation,
        },
      ],
    } satisfies Parameters<
      typeof projectStatuteAmendments
    >[0]["page"]["items"][number];
    const projected = projectStatuteAmendments({
      page: { items: [row], limit: 1, nextCursor: null },
      snapshot: {
        observedAt: new Date("2026-10-20T10:00:00Z"),
        coverage: { type: "complete" },
      },
    });
    expect(
      v.is(
        statuteReaderSuccessResponseSchema.entries.pendingChanges,
        projected,
      ),
    ).toBe(true);
    expect(projected.items.at(0)?.effective).toMatchObject({
      type: "conditional",
      condition: { text: glyph },
    });
    expect(projected.items.at(0)?.observations.at(0)).toMatchObject({
      relation: {
        effective: { type: "conditional", condition: { text: glyph } },
      },
    });
    expect(effective.condition.text).toBe(sourceText);
    expect(row.observations.at(0)?.relation.effective).toEqual(effective);
    const ordinary = {
      ...effective,
      condition: { ...effective.condition, text: `  ${glyph}` },
    };
    const ordinaryRow = {
      ...row,
      effectiveText: ordinary.condition.text,
      effectDetails: ordinary,
      observations: [
        {
          status: "present",
          channel: "bulk",
          observedAt: "2026-10-20T10:00:00Z",
          relation: { ...relation, effective: ordinary },
        },
      ],
    } satisfies Parameters<
      typeof projectStatuteAmendments
    >[0]["page"]["items"][number];
    const ordinaryPage = projectStatuteAmendments({
      page: { items: [ordinaryRow], limit: 1, nextCursor: null },
      snapshot: {
        observedAt: new Date("2026-10-20T10:00:00Z"),
        coverage: { type: "complete" },
      },
    });
    expect(ordinaryPage.items.at(0)?.effective).toMatchObject({
      type: "conditional",
      condition: { text: ordinary.condition.text },
    });
  },
);

test("an instruction the publisher restates under several links reads once and keeps every link", () => {
  const sourceId = createSafeId<"legislationSource">();
  // 408/2023 Sb. amends § 5 písm. e) of 435/2004 Sb. on 2024-01-01; the
  // publisher's link dataset states it again under another link id.
  const relation = {
    sourceId,
    targetEli: "https://www.e-sbirka.cz/eli/cz/sb/2004/435",
    language: "cs",
    publisherId: "cz-esbirka:link/981085",
    amendingEli: "https://www.e-sbirka.cz/eli/cz/sb/2023/408",
    amendingTitle: "408/2023 Sb.",
    amendingAnchor: null,
    affectedAnchor: "par_5-pism_e",
    changeKind: "changed",
    effectiveType: "date",
    effectiveDate: "2024-01-01",
    effectiveText: null,
    publisherInstruction: "UPRAVUJE",
    effectDetails: null,
    observations: null,
  } as const;
  const page = {
    items: [
      relation,
      { ...relation, publisherId: "cz-esbirka:link/1310442" },
      {
        ...relation,
        publisherId: "cz-esbirka:link/981086",
        changeKind: "inserted" as const,
      },
      {
        ...relation,
        publisherId: "cz-esbirka:link/981087",
        affectedAnchor: "par_5-pism_f",
      },
    ],
    limit: 500,
    nextCursor: null,
  };
  const snapshot = {
    observedAt: new Date("2026-11-18T06:00:00Z"),
    coverage: { type: "complete" },
  } as const;
  const result = projectStatuteAmendments({ page, snapshot });
  expect(
    result.items.map(
      ({ publisherId, duplicatePublisherIds, affectedAnchor, changeKind }) => [
        publisherId,
        duplicatePublisherIds,
        affectedAnchor,
        changeKind,
      ],
    ),
  ).toEqual([
    [
      "cz-esbirka:link/981085",
      ["cz-esbirka:link/1310442"],
      "par_5-pism_e",
      "changed",
    ],
    ["cz-esbirka:link/981086", [], "par_5-pism_e", "inserted"],
    ["cz-esbirka:link/981087", [], "par_5-pism_f", "changed"],
  ]);
  // Every stored link is still named.
  expect(
    result.items.flatMap(({ publisherId, duplicatePublisherIds }) => [
      publisherId,
      ...duplicatePublisherIds,
    ]),
  ).toHaveLength(page.items.length);
});

test("effect dates label only eligible version openings across every expression state", () => {
  for (const expressionKind of LEGISLATION_EXPRESSION_KINDS) {
    for (const windowDisposition of LEGISLATION_WINDOW_DISPOSITIONS) {
      const candidate = {
        expressionKind,
        windowDisposition,
        versionValidFrom: "2027-01-01",
      };
      expect(effectOpensVersion("2027-01-01", candidate)).toBe(
        isEligibleLegislationExpression(candidate),
      );
      expect(effectOpensVersion("2027-07-01", candidate)).toBe(false);
      expect(effectOpensVersion(null, candidate)).toBe(false);
    }
  }
});

test("ordinary legislation keeps the recorded public response fields", async () => {
  await assertProperty(
    "ordinary legislation keeps the recorded public response fields",
    fc.property(
      fc.constantFrom(null, "2024-12-01"),
      fc.constantFrom(...LEGISLATION_DOCUMENT_STATUSES),
      fc.string({ maxLength: 30 }),
      (versionValidTo, status, title) => {
        const identity = {
          id,
          eli: "CZ/2024/15",
          slug: null,
          country: "CZE",
          language: "cs",
          title,
        };
        const dates = { versionValidFrom: "2024-01-01", versionValidTo };
        const expression = {
          expressionKind: "consolidation",
          windowDisposition: "effective",
          windowDispositionBasis: null,
        } as const;
        const metadata = {
          ...identity,
          ...dates,
          status,
          documentType: null,
          effectiveDate: null,
          sourceUrl: null,
        };
        const reader = { ...metadata, ...expression, documentUrl: null };
        const versionRow = {
          ...reader,
          isDefault: true,
          amendedBy: AMENDMENTS_NOT_TRACKED,
        };
        const detail = {
          ...reader,
          createdAt: new Date(0),
          updatedAt: new Date(0),
          pendingChanges: AMENDMENTS_NOT_TRACKED,
          citedBy: { status: "counted", count: 0, tracking: "partly_tracked" },
          allowsDerivedAi: true,
          sections: null,
          documentAst: {},
          fulltext: title,
          documentWindow: WHOLE_DOCUMENT_WINDOW,
        } as const;
        const history = {
          ...dates,
          ...expression,
          documentId: id,
          documentStatus: status,
          country: "CZE",
          slug: null,
          sourceUrl: null,
          allowsDerivedAi: true,
          status: "unavailable",
        } as const;
        const listing = {
          ...metadata,
          documentUrl: null,
          citedBy: detail.citedBy,
          firstVersionValidFrom: null,
          amendmentCount: 0,
          lastAmendedOn: null,
          validity: "in-force",
        } as const;
        const statute = {
          ...identity,
          ...dates,
          ...expression,
          status,
          wordingCheck: "dated_wording",
        } as const;
        const work = {
          country: "CZE",
          eli: identity.eli,
          asOf: dates.versionValidFrom,
          basis: {
            read: "wordings",
            scope: identity.eli,
            asOf: dates.versionValidFrom,
            completeness: "complete",
          },
          unresolvedReason: null,
        } as const;
        const gap = { id, language: "cs", ...dates, basis: null };
        const { id: documentId, ...fields } = metadata;
        const hit = {
          ...fields,
          documentId,
          match: { type: "strict" },
          headline: null,
          score: 1,
        } as const;
        const preview = {
          documentId,
          country: "CZE",
          language: "cs",
          url: null,
          anchorId: "par_1",
          citedAnchorId: null,
          wordingOnDay: { status: "undated" },
          headings: [],
          heading: null,
          blocks: [],
        } as const;
        const claimCutoff = null;
        const statusDay = "2026-12-01";
        const actual = {
          version: projectStatuteVersion({
            ...versionRow,
            claimCutoff,
            statusDay,
          }),
          detail: projectStatuteReader({
            ...detail,
            claimCutoff,
            statusDay,
          }),
          history: projectProvisionHistoryItem({
            ...history,
            claimCutoff,
            otherGaps: [],
          }),
          listing: projectStatuteListItem({ ...listing, claimCutoff }),
          resolved: projectResolveStatutesResponse({
            items: [{ ...work, statute: { ...statute, claimCutoff } }],
          }),
          error: projectPublicErrorBody({
            message: title,
            versions: [{ ...gap, claimCutoff }],
          }),
          gap: projectInconsistentVersion({ ...gap, claimCutoff }),
          search: projectLegislationSearchHit({
            ...hit,
            claimCutoff,
            windowDispositionBasis: null,
          }),
          preview: projectProvisionPreview({
            ...preview,
            headings: [],
            otherGaps: [],
            blocks: [],
            ...statedUntilFields({ ...dates, ...expression, claimCutoff }),
          }),
        };
        const unchecked = { wordingCheck: "date_unchecked" };
        const recorded = {
          version: {
            ...versionRow,
            ...unchecked,
            statusDay,
            changes: null,
          },
          detail: { ...detail, ...unchecked, statusDay },
          history,
          listing,
          resolved: { items: [{ ...work, statute }] },
          error: { message: title, versions: [gap] },
          gap,
          search: { ...hit, ...unchecked },
          preview,
        };
        expect(canonicalCorpusJson(actual)).toBe(canonicalCorpusJson(recorded));
      },
    ),
  );
});

test("provision history keeps the limits and the table boundaries of the printed act", () => {
  const reading = everyPrintedReading(
    readProvision(
      { blocks: scriptAct.blocks, scheme: E_SBIRKA_ANCHORS },
      { anchorId: "par_5a", day: "2026-01-01" },
    ),
  );
  if (reading === null) {
    throw new TypeError("No provision for § 5a");
  }
  const item = projectProvisionHistoryItem({
    otherGaps: [],
    documentId: id,
    allowsDerivedAi: true,
    claimCutoff: null,
    documentStatus: "historical",
    versionValidFrom: "2025-01-01",
    versionValidTo: "2026-01-02",
    expressionKind: "consolidation",
    windowDisposition: "effective",
    windowDispositionBasis: null,
    status: "found",
    wordingChange: "changed",
    text: reading.body.text,
    governingText: [],
    country: "CZE",
    slug: null,
    sourceUrl: null,
  });
  expect(item.status === "found" && item.text).toContain(
    "10^6\t222Rn\t10^-6\t10^2,6",
  );
});

test("citation previews carry the raised article number and formula in the act", () => {
  const read = (anchor: string) =>
    buildProvisionPreview({
      version: { country: "CZE", id, language: "cs" },
      blocks: scriptAct.blocks,
      anchor,
      citedAnchor: undefined,
      day: "2026-01-01",
    });
  expect(read("cl_18").heading?.text).toBe("Čl. 18^3a");
  expect(
    read("par_5a")
      .blocks.map((block) => block.text)
      .join(" "),
  ).toContain("10^x−1");
});
