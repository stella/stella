import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";
import * as v from "valibot";

import { exactDecisionMatches } from "@stll/api-contract/decision-query-intent";
import {
  decodeSourceRawEnvelope,
  type IngestionResult,
  type StoredRawReparseInput,
} from "@stll/case-law-ingestion-core/ingestion-types";
import { RTF_RESIDUE_RULE_ID } from "@stll/case-law-ingestion-core/shared-text-rule-identity";
import { OPINION_TYPES } from "@stll/case-law-parsers/courtlistener/vocabulary";
import { guardParser } from "@stll/case-law-parsers/parser-reader-guard";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import { documentAstSchema } from "@stll/legal-ast/document-ast";
import { assertProperty } from "@stll/property-testing";

import { decisionIdentityReadKeys } from "@/api/handlers/case-law/decisions/lookup-by-identity";
import {
  isSelfCitation,
  normalizeDecisionIdentifierIn,
} from "@/api/handlers/case-law/ingestion/citation-extractor";
import { decisionDocketColumns } from "@/api/handlers/case-law/ingestion/pipeline/decision-docket-columns";
import { toPlainTextMetadata } from "@/api/lib/case-law/plain-text";
import { sanitizeResult } from "@/api/lib/legal-search/ingestion-normalization";
import { readSourceRawField } from "@/api/lib/legal-search/source-raw-field";

import {
  getAdapter,
  getSourceRegistration,
  listAdapters,
} from "../adapter-registry";
import { COURTLISTENER_SOURCE_FIELD_INVENTORY } from "./inventory";
import {
  COURTLISTENER_IMPORT_KEY,
  courtListenerTextRejectionReason,
  mapCourtListenerRecord as uncheckedMapCourtListenerRecord,
  reparseStoredRaw,
} from "./map";
import { planCourtListenerRecord } from "./plan";
import {
  citationRow,
  clusterRow,
  courtListenerRecord,
  docketRow,
  opinionRow,
  recordedClusters,
} from "./test-records";

const mapCourtListenerRecord = guardParser(uncheckedMapCourtListenerRecord);

const stored = (result: IngestionResult): StoredRawReparseInput => ({
  raw: new TextEncoder().encode(result.sourceRaw),
  contentType: result.sourceRawContentType ?? null,
  caseNumber: result.caseNumber,
  sourceDocumentId: result.sourceDocumentId ?? null,
  language: result.language,
  court: result.court,
  ecli: null,
  decisionDate: result.decisionDate ?? null,
  decisionType: result.decisionType ?? null,
  sourceUrl: result.sourceUrl ?? null,
  documentUrl: result.documentUrl ?? null,
  metadata: result.metadata,
});

describe("complete CourtListener import mapping", () => {
  test("keeps a grouped solo primary and stores its published docket remarks", () => {
    const result = mapCourtListenerRecord(
      courtListenerRecord({
        citations: [],
        docket: docketRow({
          docket_number: "No. 6,871; August Term, 2017; Filed July 3, 2018",
        }),
      }),
    ).unwrap();
    expect(result.caseNumber.toString()).toBe("No. 6,871");
    expect(
      result.identifiers?.map(({ type, value }) => ({
        type,
        value: value.toString(),
      })),
    ).toEqual([{ type: "case-number", value: "No. 6,871" }]);
    expect(result.metadata["docketRemarks"]).toEqual(
      toPlainTextMetadata([
        { type: "term", value: "August Term, 2017" },
        { type: "date", value: "Filed July 3, 2018" },
      ]).unwrap(),
    );
  });

  test("keeps court labels and suffixes as typed publisher aliases of bare indexed keys", () => {
    const result = mapCourtListenerRecord(
      courtListenerRecord({
        citations: [],
        docket: docketRow({
          docket_number: "No. 74-82651. Tax Ct. Nos. 8574-76 (CON)",
        }),
      }),
    ).unwrap();
    expect(
      result.identifiers?.map((identifier) =>
        normalizeDecisionIdentifierIn("USA", identifier),
      ),
    ).toEqual(["74-82651", "8574-76"]);
    expect(result.metadata["docketAliases"]).toEqual(
      toPlainTextMetadata([
        {
          original: "No. 74-82651.",
          number: "74-82651",
          key: "74-82651",
          suffixQualifiers: [],
          qualifier: { type: "docket-label", value: "No." },
        },
        {
          original: "Tax Ct. Nos. 8574-76 (CON)",
          number: "8574-76",
          key: "8574-76",
          suffixQualifiers: [{ type: "docket-suffix", value: "(CON)" }],
          qualifier: { type: "docket-label", value: "Tax Ct. Nos." },
        },
      ]).unwrap(),
    );
  });

  test("a source record survives mapping without becoming a citation or a docket", () => {
    const result = mapCourtListenerRecord(
      courtListenerRecord({
        citations: [],
        docket: docketRow({ docket_number: "" }),
      }),
    ).unwrap();
    const value = "CourtListener #9114912";
    expect(result.caseNumber.toString()).toBe(value);
    expect(result.fulltext).toContain("Certiorari denied");
    const { caseNumberType, identifiers } = result;
    if (!caseNumberType || !identifiers) {
      throw new Error("Missing record identity");
    }
    expect(
      decisionDocketColumns({
        caseNumber: value,
        caseNumberType,
        country: "USA",
      }),
    ).toMatchObject({ citationKey: null, docketFamilyKey: null });
    expect(normalizeDecisionIdentifierIn("USA", identifiers[0])).toBe(value);
    expect(isSelfCitation(value, identifiers)).toBe(false);
    for (const spelling of [value, "9114912"]) {
      const locator = { kind: "reference", value: spelling } as const;
      expect(
        decisionIdentityReadKeys({
          country: "USA",
          locator,
        }).identifierRows.some((row) => row.type === caseNumberType),
      ).toBe(false);
      expect(
        exactDecisionMatches({ type: "identifier", ...locator }, [
          {
            caseNumber: value,
            caseNumberType,
            identifiers,
            country: "USA",
            ecli: null,
          },
        ]),
      ).toEqual([]);
    }
  });

  test("finds every split docket by its bare indexed key", () => {
    const caseNumberType = DECISION_IDENTIFIER_TYPES.CASE_NUMBER;
    const country = "USA";
    const numbers = ["92-1502", "92-1512", "92-1517"];
    const result = mapCourtListenerRecord(
      courtListenerRecord({
        citations: [],
        docket: docketRow({
          docket_number: "Docket No. 92-1502, 92-1512 and 92-1517",
        }),
      }),
    ).unwrap();
    expect(result.caseNumber.toString()).toBe("Docket No. 92-1502");
    expect(result.metadata).not.toHaveProperty("docketRemarks");
    const storedKeys = result.identifiers?.map((identifier) =>
      normalizeDecisionIdentifierIn(country, identifier),
    );
    expect(storedKeys).toEqual(numbers);

    const hit = {
      caseNumber: result.caseNumber,
      country,
      ecli: null,
      identifiers: result.identifiers,
    };
    for (const value of numbers) {
      for (const spelling of [value, `No. ${value}`]) {
        const keys = decisionIdentityReadKeys({
          country,
          locator: { kind: "reference", value: spelling },
        });
        expect(
          keys.identifierRows.find(({ type }) => type === caseNumberType)?.keys,
        ).toEqual([value]);
        expect(keys.ownColumn?.keys).toEqual([value]);
        expect(
          exactDecisionMatches(
            { type: "identifier", kind: "reference", value: spelling },
            [hit],
          ),
        ).toEqual([hit]);
      }
    }
  });

  test.each([
    {
      text: "Unable to extract document content",
      reason: "source-placeholder",
    },
    { text: "Zqvvvv, C.J.", reason: "no-ruling-text" },
    { text: "ÿþc", reason: "undecodable" },
  ])("junk opinion carries $reason in rejection detail", ({ text, reason }) => {
    const result = mapCourtListenerRecord(
      courtListenerRecord({
        cluster: clusterRow({
          id: "9000000002",
          docket_id: "9000000003",
          case_name: "Zqvral v. Zqlorn",
          slug: "synthetic-short-order",
        }),
        docket: docketRow({ id: "9000000003", docket_number: "No. 88-8888" }),
        citations: [
          citationRow({
            id: "9000000004",
            cluster_id: "9000000002",
            volume: "888",
            page: "888",
          }),
        ],
        opinions: [
          opinionRow({
            id: "9000000001",
            cluster_id: "9000000002",
            xml_harvard: "",
            plain_text: text,
          }),
        ],
      }),
    );
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error).toMatchObject({
        reason: "no-usable-text",
        diagnostics: [
          { path: "opinions", detail: "held" },
          { path: "opinions.9000000001.plain_text", detail: reason },
        ],
      });
      expect(JSON.stringify(result.error.diagnostics)).not.toContain(text);
    }
  });

  test("a rejected label returns a typed cluster rejection while other records map", () => {
    const bad = mapCourtListenerRecord(
      courtListenerRecord({
        cluster: clusterRow({ case_name: "\\par\\pard broken" }),
      }),
    );
    expect(bad.isErr()).toBe(true);
    if (bad.isErr()) {
      expect(bad.error).toMatchObject({
        reason: "plain-text-rejected",
        sourceRecordKey: "cluster:9114912",
        clusterId: "9114912",
        diagnostics: [{ path: "labels-or-metadata", detail: "rtf-syntax" }],
      });
    }
    expect(mapCourtListenerRecord(courtListenerRecord()).isOk()).toBe(true);
    // One backslashed word is the publisher's text (OCR noise), not RTF.
    expect(
      mapCourtListenerRecord(
        courtListenerRecord({
          cluster: clusterRow({ case_name: "In re D\\vas" }),
        }),
      ).isOk(),
    ).toBe(true);
  });

  test("a short order maps completely and replay is a fixed point", () => {
    const input = courtListenerRecord({
      cluster: clusterRow({
        headmatter: "<p>Caption</p>",
        headnotes: "<p>Headnote</p>",
        syllabus: "Syllabus",
        summary: "Summary",
      }),
    });
    const result = mapCourtListenerRecord(input).unwrap();
    expect(result.decisionType).toBeUndefined();
    expect(result.metadata["decisionType"]).toEqual(
      toPlainTextMetadata({
        status: "not-stated",
        asPublished: null,
        reason: "source-does-not-state-decision-type",
      }).unwrap(),
    );
    expect(result.sourceDocumentId).toBe("9114912");
    expect(result.courtId).toBe("scotus");
    expect(result.fulltext).toContain("Caption");
    expect(result.fulltext).toContain("Certiorari denied.");
    expect(result.textFields).toMatchObject({
      headnote: { type: "present", text: "Headnote" },
      abstract: { type: "present", text: "Syllabus" },
    });
    expect(v.is(documentAstSchema, result.documentAst)).toBe(true);
    expect(result.sections?.map(({ index }) => index)).toEqual(
      result.sections?.map((_, index) => index),
    );
    expect(
      reparseStoredRaw({ ...stored(result), decisionType: "opinion" }),
    ).toEqual({
      type: "parsed",
      result,
    });
  });
  test("recorded eligible clusters map to exact replay fixed points", () => {
    let mapped = 0;
    for (const record of recordedClusters()) {
      const outcome = mapCourtListenerRecord(record);
      if (Result.isError(outcome)) {
        expect(["requires-assets", "no-usable-text"]).toContain(
          outcome.error.reason,
        );
        continue;
      }
      mapped += 1;
      expect(v.is(documentAstSchema, outcome.value.documentAst)).toBe(true);
      expect(outcome.value.decisionType).toBeUndefined();
      expect(outcome.value.metadata["decisionType"]).toEqual(
        toPlainTextMetadata({
          status: "not-stated",
          asPublished: null,
          reason: "source-does-not-state-decision-type",
        }).unwrap(),
      );
      expect(outcome.value.metadata["structure"]).toMatchObject({
        principalLength: expect.any(Number),
        bodyParagraphCount: expect.any(Number),
        inBodyCitationCount: { status: "counted", count: expect.any(Number) },
        opinionTypes: expect.any(Array),
        scdbPresent: expect.any(Boolean),
      });
      expect(reparseStoredRaw(stored(outcome.value))).toEqual({
        type: "parsed",
        result: outcome.value,
      });
    }
    expect(mapped).toBeGreaterThan(0);
  });
  test("recorded clusters are dated by one choice, and date_filed is kept beside it", () => {
    const sources: string[] = [];
    for (const record of recordedClusters()) {
      const outcome = mapCourtListenerRecord(record);
      if (Result.isError(outcome)) {
        continue;
      }
      const { decisionDate, documentAst, metadata } = outcome.value;
      const source = metadata["decisionDateSource"];
      expect(source).toMatchObject({ date: decisionDate });
      expect(documentAst.metadata).toMatchObject({
        decisionDate: decisionDate ?? null,
      });
      expect(metadata["dateFiled"]).toMatchObject({
        value: record.cluster.date_filed,
      });
      sources.push(`${record.cluster.id}:${JSON.stringify(source)}`);
    }
    // United States v. Saylor: CourtListener files it on 1944-05-29, a week
    // after the day its front matter prints.
    expect(sources).toContainEqual(
      `103998:${JSON.stringify({
        source: "printed-line",
        date: "1944-05-22",
        line: "Decided May 22, 1944.",
      })}`,
    );
  });
  test("unclassified page chrome yields a typed cluster rejection", () => {
    const result = mapCourtListenerRecord(
      courtListenerRecord({
        opinions: [
          opinionRow({
            xml_harvard: "",
            html: "<main><h1>Opinion</h1><p>The judgment is reversed.</p></main><aside><nav>Sidebar links</nav><p>Publisher sidebar</p></aside>",
          }),
        ],
      }),
    );
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.reason).toBe("no-usable-text");
      expect(result.error.diagnostics).toEqual([
        { path: "opinions", detail: "held" },
      ]);
    }
  });
  test("image dependence rejects the whole cluster", () => {
    const cases = [
      [
        courtListenerRecord({
          opinions: [
            opinionRow({
              xml_harvard:
                '<opinion><p>Figure</p><img src="diagram.png"/></opinion>',
            }),
          ],
        }),
        "requires-assets",
      ],
    ] as const;
    for (const [input, reason] of cases) {
      const result = mapCourtListenerRecord(input);
      expect(Result.isError(result)).toBe(true);
      if (Result.isError(result)) {
        expect(result.error.reason).toBe(reason);
      }
    }
  });
  test("replay refuses a changed record identity, court, language, or unsupported raw", () => {
    const row = stored(mapCourtListenerRecord(courtListenerRecord()).unwrap());
    for (const mutation of [
      { sourceDocumentId: "123" },
      { language: "de" },
      { court: "Different court" },
    ]) {
      expect(reparseStoredRaw({ ...row, ...mutation })).toMatchObject({
        type: "rejected",
        rejection: "identity-mismatch",
      });
    }
    expect(
      reparseStoredRaw({
        ...row,
        raw: new TextEncoder().encode("not an envelope"),
      }),
    ).toMatchObject({ type: "rejected", rejection: "unsupported-content" });
    expect(
      reparseStoredRaw({ ...row, raw: new Uint8Array([0xff]) }),
    ).toMatchObject({ type: "rejected", rejection: "raw-fidelity-lost" });
  });
  test("a retained plain-text refusal names the shared rule", () => {
    const row = stored(mapCourtListenerRecord(courtListenerRecord()).unwrap());
    const rejected = courtListenerRecord({
      cluster: clusterRow({ case_name: "A synthetic\u0003 opinion" }),
    });
    const plan = planCourtListenerRecord(rejected).unwrap();
    expect(
      reparseStoredRaw({
        ...row,
        raw: new TextEncoder().encode(plan.sourceRaw),
        contentType: plan.sourceRawContentType,
      }),
    ).toMatchObject({
      type: "rejected",
      rejection: "no-document",
      refusedTextRule: RTF_RESIDUE_RULE_ID,
    });
  });
  test("raw paths retain exact alternate columns, including control characters", () => {
    const record = courtListenerRecord({
      opinions: [opinionRow({ plain_text: "\u0000unselected\u200btext" })],
    });
    const result = mapCourtListenerRecord(record).unwrap();
    const parts = decodeSourceRawEnvelope(result.sourceRaw ?? "") ?? {};
    const disposition =
      COURTLISTENER_SOURCE_FIELD_INVENTORY.fields["opinions[].plain_text"];
    expect(disposition?.disposition).toBe("stored");
    if (
      disposition?.disposition !== "stored" ||
      disposition.target.type !== "raw"
    ) {
      throw new Error("Expected raw field target");
    }
    expect(readSourceRawField(parts, disposition.target)).toEqual([
      record.opinions[0]?.plain_text,
    ]);
    expect(
      readSourceRawField(parts, {
        ...disposition.target,
        path: ["*", "missing"],
      }),
    ).toEqual([undefined]);
  });
  test("opinion order changes neither canonical document nor content fingerprint", () => {
    const first = opinionRow();
    const second = opinionRow({
      id: "9109420",
      type: "040dissent",
      xml_harvard: '<opinion type="dissent"><p>I dissent.</p></opinion>',
    });
    const a = mapCourtListenerRecord(
      courtListenerRecord({ opinions: [first, second] }),
    ).unwrap();
    const b = mapCourtListenerRecord(
      courtListenerRecord({ opinions: [second, first] }),
    ).unwrap();
    expect(a.documentAst).toEqual(b.documentAst);
    expect(a.metadata).toEqual(b.metadata);
    expect(a.rawHash).toBe(b.rawHash);
    expect(a.citationScopes).toEqual(b.citationScopes);
  });
});

test("the importer participates in conformance and replay but has no crawl capability", () => {
  const registration = getSourceRegistration(COURTLISTENER_IMPORT_KEY);
  expect(registration?.capability).toBe("import");
  expect(registration?.source.reparseStoredRaw).toBe(reparseStoredRaw);
  expect(getAdapter(COURTLISTENER_IMPORT_KEY)).toBeUndefined();
  const crawlAdapterKeys: readonly string[] = listAdapters().map(
    ({ key }) => key,
  );
  expect(crawlAdapterKeys).not.toContain(COURTLISTENER_IMPORT_KEY);
  expect(registration?.source).not.toHaveProperty("fetchPage");
  expect(registration?.source).not.toHaveProperty("reconciliation");
});

test("parser scope defects remain distinct from missing or unsupported source text", () => {
  expect(
    courtListenerTextRejectionReason({
      status: "scope-defect",
      defect: "duplicate-block-id",
      opinions: [],
    }),
  ).toBe("scope-defect");
  expect(
    courtListenerTextRejectionReason({
      status: "held",
      reason: "no-usable-text",
      opinions: [],
    }),
  ).toBe("no-usable-text");
});

test("CourtListener source types and text never infer a decision type", async () => {
  await assertProperty(
    "CourtListener source types and text never infer a decision type",
    fc.property(
      fc.constantFrom(...Object.keys(OPINION_TYPES)),
      fc.constantFrom(
        "Certiorari denied.",
        "ORDER",
        "The court explains its reasons.",
        "Judgment affirmed.",
        "OPINION",
      ),
      fc.integer({ min: 1, max: 20 }),
      fc.boolean(),
      (type, text, paragraphs, scdb) => {
        const record = courtListenerRecord({
          cluster: clusterRow({ scdb_id: scdb ? "1991-001" : "" }),
          opinions: [
            opinionRow({
              type,
              xml_harvard: `<opinion type="majority">${Array.from({ length: paragraphs }, () => `<p>${text}</p>`).join("")}</opinion>`,
            }),
          ],
        });
        const result = mapCourtListenerRecord(record).unwrap();
        expect(result.decisionType).toBeUndefined();
        const sanitized = sanitizeResult(result).unwrap();
        expect(sanitized.decisionType).toBeUndefined();
        expect(sanitized.metadata["decisionType"]).toEqual(
          result.metadata["decisionType"],
        );
        expect(result.documentAst.metadata).toMatchObject({
          decisionType: null,
        });
        expect(result.metadata["decisionType"]).toEqual(
          toPlainTextMetadata({
            status: "not-stated",
            asPublished: null,
            reason: "source-does-not-state-decision-type",
          }).unwrap(),
        );
        expect(result.metadata).not.toHaveProperty("classification");
        expect(result.metadata["structure"]).toMatchObject({
          opinionTypes: [type],
          scdbPresent: scdb,
        });
        expect(
          mapCourtListenerRecord(record).unwrap().metadata["structure"],
        ).toEqual(result.metadata["structure"]);
      },
    ),
    { numRuns: 60 },
  );
});

test("principal structure counts exclude separate opinions and apparatus", () => {
  const result = mapCourtListenerRecord(
    courtListenerRecord({
      cluster: clusterRow({ scdb_id: "1991-001" }),
      opinions: [
        opinionRow({
          xml_harvard:
            '<casebody><headnotes><p>Publisher: 500 U.S. 1.</p></headnotes><opinion type="majority"><p>First: 410 U.S. 113.</p><p>Second: Id. at 120.</p><footnote label="1"><p>Note: 500 U.S. 1.</p></footnote><opinion type="dissent"><p>Separate: 500 U.S. 1.</p></opinion></opinion></casebody>',
        }),
      ],
    }),
  ).unwrap();
  expect(result.metadata["structure"]).toEqual(
    toPlainTextMetadata({
      principalLength: "First: 410 U.S. 113. Second: Id. at 120.".length,
      bodyParagraphCount: 2,
      inBodyCitationCount: { status: "counted", count: 2 },
      opinionTypes: ["020lead"],
      scdbPresent: true,
    }).unwrap(),
  );
});

test("recorded CourtListener fixtures preserve unstated types and deterministic structure", async () => {
  await assertProperty(
    "recorded CourtListener fixtures preserve unstated types and deterministic structure",
    fc.property(
      fc.constantFrom(...recordedClusters()),
      fc.boolean(),
      fc.option(fc.string(), { nil: null }),
      (record, reverse, storedDecisionType) => {
        const input = {
          ...record,
          opinions: reverse ? record.opinions.toReversed() : record.opinions,
        };
        const result = mapCourtListenerRecord(input);
        if (Result.isError(result)) {
          expect(["requires-assets", "no-usable-text"]).toContain(
            result.error.reason,
          );
          return;
        }
        expect(result.value.decisionType).toBeUndefined();
        expect(result.value.metadata["decisionType"]).toEqual(
          toPlainTextMetadata({
            status: "not-stated",
            asPublished: null,
            reason: "source-does-not-state-decision-type",
          }).unwrap(),
        );
        expect(result.value.metadata["structure"]).toMatchObject({
          principalLength: expect.any(Number),
          bodyParagraphCount: expect.any(Number),
          inBodyCitationCount: { status: "counted", count: expect.any(Number) },
          opinionTypes: expect.any(Array),
          scdbPresent: expect.any(Boolean),
        });
        const replay = reparseStoredRaw({
          ...stored(result.value),
          decisionType: storedDecisionType,
        });
        expect(replay).toEqual({ type: "parsed", result: result.value });
      },
    ),
    { numRuns: 30 },
  );
});
