import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import { Temporal } from "@stll/time";

import {
  extractCitations,
  normalizeDecisionIdentifierValueIn,
} from "@/api/handlers/case-law/ingestion/citation-extractor";
import { createSafeId } from "@/api/lib/branded-types";

import { extractLibraryRevisionCitations } from "./extract-citations";
import { nothingStated } from "./section-statements";

describe("extractLibraryRevisionCitations", () => {
  test("extracts explicit and implicit statute provisions and preserves case-law occurrences across sections without deduplication", async () => {
    const section1Id = createSafeId<"librarySection">();
    const section2Id = createSafeId<"librarySection">();
    const fakeDecisionId = "11111111-1111-4111-8111-111111111111";

    const result = await extractLibraryRevisionCitations({
      sections: [
        {
          id: section1Id,
          sectionIndex: 0,
          slug: "par-1729",
          title: "§ 1729 Předsmluvní odpovědnost",
          stated: nothingStated(),
          blocks: [
            {
              id: "b-1",
              anchorId: "b-1",
              type: "heading",
              level: 1,
              plainText: "§ 1729 Předsmluvní odpovědnost",
              inlines: [
                { type: "text", text: "§ 1729 Předsmluvní odpovědnost" },
              ],
            },
            {
              id: "b-2",
              anchorId: "b-2",
              type: "paragraph",
              plainText:
                "Podle § 1729 odst. 1 zák. č. 89/2012 Sb. a rozsudku NS sp. zn. 25 Cdo 1234/2020 platí culpa in contrahendo. Srov. též § 1729 odst. 2.",
              inlines: [
                {
                  type: "text",
                  text: "Podle § 1729 odst. 1 zák. č. 89/2012 Sb. a rozsudku NS sp. zn. 25 Cdo 1234/2020 platí culpa in contrahendo. Srov. též § 1729 odst. 2.",
                },
              ],
            },
          ],
          notes: [
            {
              noteId: "fn:1",
              kind: "footnote",
              label: "1",
              blocks: [
                {
                  id: "fn-1-b-1",
                  anchorId: "fn-1-b-1",
                  type: "paragraph",
                  plainText: "Viz § 1728 a nález ÚS sp. zn. 25 Cdo 1234/2020.",
                  inlines: [
                    {
                      type: "text",
                      text: "Viz § 1728 a nález ÚS sp. zn. 25 Cdo 1234/2020.",
                    },
                  ],
                },
              ],
            },
          ],
        },
        {
          id: section2Id,
          sectionIndex: 1,
          slug: "par-1730",
          title: "§ 1730",
          stated: nothingStated(),
          blocks: [
            {
              id: "b-3",
              anchorId: "b-3",
              type: "paragraph",
              plainText:
                "Rozsudek Nejvyššího soudu sp. zn. 25 Cdo 1234/2020 se vztahuje i na tento případ.",
              inlines: [
                {
                  type: "text",
                  text: "Rozsudek Nejvyššího soudu sp. zn. 25 Cdo 1234/2020 se vztahuje i na tento případ.",
                },
              ],
            },
          ],
          notes: [],
        },
      ],
      workKind: "commentary",
      workPrimaryActEli: "eli/cz/sb/2012/89",
      editionPrimaryActEliOverride: null,
      jurisdiction: "CZE",
      language: "cs",
      editorialCutoffDate: "2025-01-01",
      extractedAt: Temporal.Now.instant(),
      caseLawExtractor: {
        extractCitations,
        normalizeDecisionIdentifierValueIn,
      },
      resolveDecisionIds: (keys) => {
        const map = new Map<string, string>();
        for (const key of keys) {
          if (key.includes("1234/2020")) {
            map.set(key, fakeDecisionId);
          }
        }
        return Result.ok(map);
      },
    });

    expect(Result.isOk(result)).toBe(true);
    const occurrences = Result.isOk(result) ? result.value : [];

    const headingHit = occurrences.find(
      (o) =>
        o.targetKind === "statute_provision" &&
        o.evidence === "heading" &&
        o.targetProvisionAnchor === "par_1729",
    );
    expect(headingHit).toBeDefined();
    expect(headingHit?.relation).toBe("comments_on");
    expect(headingHit?.actContextBasis).toBe("edition_primary_act");
    expect(headingHit?.temporalBasis).toBe("editorial_cutoff");

    const explicitHit = occurrences.find(
      (o) =>
        o.targetKind === "statute_provision" &&
        o.actContextBasis === "explicit" &&
        o.targetProvisionAnchor === "par_1729-odst_1",
    );
    expect(explicitHit).toBeDefined();
    expect(explicitHit?.targetEli).toBe("eli/cz/sb/2012/89");
    expect(explicitHit?.targetJurisdiction).toBe("CZE");

    const implicitProseHit = occurrences.find(
      (o) =>
        o.targetKind === "statute_provision" &&
        o.actContextBasis === "edition_primary_act" &&
        o.targetProvisionAnchor === "par_1729-odst_2",
    );
    expect(implicitProseHit).toBeDefined();

    const footnoteHit = occurrences.find(
      (o) =>
        o.targetKind === "statute_provision" &&
        o.evidence === "footnote" &&
        o.noteId === "fn:1" &&
        o.targetProvisionAnchor === "par_1728",
    );
    expect(footnoteHit).toBeDefined();
    // No reader was given, so no provision could be confirmed.
    expect(
      occurrences.filter(
        ({ targetKind, resolutionStatus }) =>
          targetKind === "statute_provision" && resolutionStatus === "resolved",
      ),
    ).toEqual([]);

    // Case-law decision 25 Cdo 1234/2020 appears in section 1 prose, section 1 footnote, and section 2 prose (3 occurrences).
    const decisionHits = occurrences.filter(
      (o) =>
        o.targetKind === "case_law_decision" &&
        o.targetDecisionId === fakeDecisionId,
    );
    expect(decisionHits).toHaveLength(3);
    expect(decisionHits.map((d) => d.sectionId)).toEqual([
      section1Id,
      section1Id,
      section2Id,
    ]);
  });

  test("resolves ISO-2 jurisdiction codes and bounds oversized reference labels", async () => {
    const sectionId = createSafeId<"librarySection">();
    const longIdentifier = `25 Cdo ${"9".repeat(600)}/2020`;
    const result = await extractLibraryRevisionCitations({
      sections: [
        {
          id: sectionId,
          sectionIndex: 0,
          slug: "sec-1",
          title: "§ 655",
          blocks: [
            {
              id: "b-0",
              anchorId: "b-0",
              type: "paragraph",
              plainText: "Viz § 655 a 25 Cdo 1/2020.",
              inlines: [{ type: "text", text: "Viz § 655 a 25 Cdo 1/2020." }],
            },
          ],
          notes: [],
          stated: nothingStated(),
        },
      ],
      workKind: "commentary",
      workPrimaryActEli: "eli/cz/sb/2012/89",
      editionPrimaryActEliOverride: null,
      jurisdiction: "CZ",
      language: "cs",
      editorialCutoffDate: null,
      extractedAt: Temporal.Now.instant(),
      resolveDecisionIds: () => Result.ok(new Map()),
      caseLawExtractor: {
        extractCitations: () => [
          {
            citationText: "25 Cdo 1/2020",
            identifierType: "case-number",
            identifierValue: longIdentifier,
          },
        ],
        normalizeDecisionIdentifierValueIn: (_j, _t, value) => value,
      },
    });
    expect(Result.isOk(result)).toBe(true);
    if (Result.isError(result)) {
      return;
    }
    const statuteHit = result.value.find(
      (o) =>
        o.targetKind === "statute_provision" &&
        o.targetProvisionAnchor === "par_655",
    );
    expect(statuteHit).toBeDefined();
    const caseHit = result.value.find(
      (o) => o.targetKind === "case_law_decision",
    );
    expect(caseHit?.targetReferenceLabel?.length).toBe(512);
  });
});

test.each([
  "Article 12",
  "Article 12. Powers",
  "Article 12: Powers",
  "Article 12 – Powers",
])(
  "links only the reference in %s and keeps ambiguous prose unbound",
  async (title) => {
    const text = "See Article 7 of Directive 95/46/EC. Compare Article 3.";
    const scoped = "eli/treaty/teu_2016/oj";
    const extract = async (scopeActEli: string | null) =>
      (
        await extractLibraryRevisionCitations({
          sections: [
            {
              id: createSafeId<"librarySection">(),
              sectionIndex: 0,
              slug: "chapter",
              title,
              stated: {
                ...nothingStated(),
                actScope:
                  scopeActEli === null
                    ? { type: "edition" }
                    : { type: "act", eli: scopeActEli },
              },
              notes: [],
              blocks: [
                {
                  id: "h",
                  anchorId: "h",
                  plainText: title,
                  type: "heading",
                  level: 1,
                  inlines: [{ type: "text", text: title }],
                },
                {
                  id: "p",
                  anchorId: "p",
                  note: { type: "footnote", label: "2", noteId: "p" },
                  plainText: text,
                  type: "paragraph",
                  inlines: [{ type: "text", text }],
                },
              ],
            },
          ],
          workKind: "commentary",
          workPrimaryActEli: null,
          editionPrimaryActEliOverride: null,
          jurisdiction: "EU",
          language: "en",
          editorialCutoffDate: "2020-01-01",
          extractedAt: Temporal.Now.instant(),
        })
      ).unwrap();
    const hits = await extract(scoped);
    expect(hits).toHaveLength(2);
    expect(hits.at(0)).toMatchObject({
      targetEli: scoped,
      targetProvisionAnchor: "art_12",
      rawText: "Article 12",
      targetReferenceLabel: "12016M/TXT",
      relation: "comments_on",
      actContextBasis: "section_scope",
    });
    expect(hits.at(1)).toMatchObject({
      targetEli: "eli/dir/1995/46/oj",
      targetProvisionAnchor: "art_7",
      evidence: "footnote",
      noteId: "p",
      targetReferenceLabel: "31995L0046",
      relation: "cites",
      actContextBasis: "explicit",
    });
    for (const hit of hits) {
      expect(
        (hit.blockAnchorId === "h" ? title : text).slice(
          hit.startOffset,
          hit.endOffset,
        ),
      ).toBe(hit.rawText);
    }
    expect(await extract(null)).toHaveLength(1);
  },
);
