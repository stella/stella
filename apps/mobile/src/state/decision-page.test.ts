import { describe, expect, test } from "bun:test";

import type { Decision } from "./case-law";
import { decisionPage } from "./decision-page";

const LABELS = {
  headnote: "Headnote",
  courtSentencesReadFailed: "Sentences unreadable",
  openSource: "Open the source",
  textUnavailable: "No text",
};

const decision = (overrides: Partial<Decision> = {}): Decision => ({
  id: "d1",
  caseNumber: "I. ÚS 1/20",
  court: "Ústavní soud",
  ecli: "ECLI:CZ:US:2020:1.US.1.20.1",
  decisionDate: "2020-05-04",
  decisionType: "Nález",
  headnote: "The court annuls.",
  blocks: null,
  documentAst: null,
  caseNumberType: "case-number",
  textFields: {
    abstract: { type: "absent", reason: "not_published" },
    headnote: { type: "absent", reason: "not_published" },
    legalSentence: { type: "absent", reason: "not_published" },
    summary: { type: "absent", reason: "not_published" },
  },
  courtLegalSentences: { type: "none" },
  fulltext: "First\n\nSecond",
  sourceUrl: "https://nalus.usoud.cz/Search/ResultDetail.aspx?id=1",
  webPath: "/law/cz/us/i-us-1-20",
  ...overrides,
});

describe("decisionPage", () => {
  test("names each court sentence record with its own source, apart from the text", () => {
    const record = {
      source: { name: "Court index", url: "https://court.example/index" },
      retrievedAt: "2026-12-22T10:00:00.000Z",
      allowsDerivedAi: true,
      sentences: [{ kind: "decision" as const, text: "A synthetic sentence." }],
      keywords: ["one", "two"],
    };
    const page = decisionPage({
      decision: decision({
        courtLegalSentences: {
          type: "records",
          records: [
            record,
            { ...record, source: { name: "Unlinked", url: "not-a-link" } },
          ],
        },
      }),
      decided: null,
      labels: LABELS,
    });
    const drawn = {
      label: "Headnote",
      paragraphs: ["A synthetic sentence."],
      keywords: "one · two",
    };
    expect(page.courtSentences).toEqual({
      type: "records",
      records: [
        {
          ...drawn,
          source: { label: "Court index", href: "https://court.example/index" },
        },
        { ...drawn, source: { label: "Unlinked", href: null } },
      ],
    });
    expect(JSON.stringify(page.blocks)).not.toContain("synthetic");
  });

  test("says a court sentence record could not be read, and says nothing where there is none", () => {
    const sentencesOf = (
      courtLegalSentences: Decision["courtLegalSentences"],
    ) =>
      decisionPage({
        decision: decision({ courtLegalSentences }),
        decided: null,
        labels: LABELS,
      }).courtSentences;
    expect(sentencesOf({ type: "unreadable" })).toEqual({
      type: "unreadable",
      label: "Headnote",
      message: "Sentences unreadable",
    });
    expect(sentencesOf({ type: "none" })).toEqual({ type: "none" });
  });

  test("names the decision, its headnote, text and source as plain data", () => {
    const page = decisionPage({
      decision: decision(),
      decided: "4 May 2020",
      labels: LABELS,
    });
    expect(page).toEqual({
      caseNumber: "I. ÚS 1/20",
      details: ["Ústavní soud", "Nález", "4 May 2020"],
      ecli: "ECLI:CZ:US:2020:1.US.1.20.1",
      headnote: { label: "Headnote", text: "The court annuls." },
      courtSentences: { type: "none" },
      blocks: [
        {
          kind: "paragraph",
          id: "0",
          number: null,
          depth: 0,
          quote: false,
          runs: [
            {
              id: "0",
              text: "First",
              strong: false,
              emphasis: false,
              href: null,
            },
          ],
        },
        {
          kind: "paragraph",
          id: "1",
          number: null,
          depth: 0,
          quote: false,
          runs: [
            {
              id: "0",
              text: "Second",
              strong: false,
              emphasis: false,
              href: null,
            },
          ],
        },
      ],
      unavailable: "No text",
      source: {
        label: "Open the source",
        href: "https://nalus.usoud.cz/Search/ResultDetail.aspx?id=1",
      },
    });
  });

  test("leaves out the details, headnote and source a decision lacks", () => {
    const page = decisionPage({
      decision: decision({
        decisionType: "",
        ecli: null,
        headnote: null,
        fulltext: null,
        sourceUrl: "ftp://nalus.usoud.cz/1",
      }),
      decided: null,
      labels: LABELS,
    });
    expect(page.details).toEqual(["Ústavní soud"]);
    expect(page.ecli).toBeNull();
    expect(page.headnote).toBeNull();
    expect(page.blocks).toEqual([]);
    expect(page.source).toBeNull();
  });

  test.each([
    { ecli: "ECLI:CZ:NSS:2026:1.As.1.2026.1", expected: "A & B" },
    { ecli: "ECLI:CZ:US:2026:1.US.1.26.1", expected: "A \uF026 B" },
    { ecli: null, expected: "A \uF026 B" },
  ])(
    "renders symbol-font text within its publisher ($ecli)",
    ({ ecli, expected }) => {
      const text = "A \uF026 B";
      const inlines = [{ type: "text", text }];
      const page = decisionPage({
        decision: decision({
          ecli,
          headnote: text,
          blocks: [
            {
              type: "paragraph",
              inlines: [{ type: "bold", children: inlines }],
            },
            { type: "table", rows: [[{ inlines }]] },
          ],
        }),
        decided: null,
        labels: LABELS,
      });
      expect(page.headnote?.text).toBe(expected);
      expect(page.blocks).toMatchObject([
        { runs: [{ text: expected, strong: true }] },
        { rows: [{ cells: [{ text: expected }] }] },
      ]);
      const plain = decisionPage({
        decision: decision({ ecli, fulltext: text }),
        decided: null,
        labels: LABELS,
      });
      expect(plain.blocks).toMatchObject([{ runs: [{ text: expected }] }]);
    },
  );

  test("keeps links in structured text to the decision's publisher alone", () => {
    const link = (href: string, words: string) => ({
      type: "link",
      href,
      children: [{ type: "text", text: words }],
    });
    const page = decisionPage({
      decision: decision({
        blocks: [
          {
            id: "p",
            type: "paragraph",
            inlines: [
              link("https://nalus.usoud.cz/x", "nález"),
              { type: "text", text: " and " },
              link("https://database.example/y", "statute"),
            ],
          },
        ],
      }),
      decided: null,
      labels: LABELS,
    });
    const [block] = page.blocks;
    expect(
      block?.kind === "paragraph"
        ? block.runs.map((run) => [run.text, run.href])
        : null,
    ).toEqual([
      ["nález", "https://nalus.usoud.cz/x"],
      [" and statute", null],
    ]);
  });
});
