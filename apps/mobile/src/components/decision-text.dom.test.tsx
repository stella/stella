import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";

import type { DecisionPage } from "@/state/decision-page";

import DecisionText from "./decision-text.dom";

const NOTICE = "Sentences unreadable";
const SENTENCE = "A synthetic sentence.";
const BODY = "The decision's own words.";

const markupOf = (courtSentences: DecisionPage["courtSentences"]) =>
  renderToStaticMarkup(
    <DecisionText
      appearance="light"
      onLink={() => undefined}
      page={{
        caseNumber: "1 A 1/2026",
        details: ["Court"],
        ecli: null,
        headnote: null,
        courtSentences,
        blocks: [
          {
            id: "body",
            kind: "paragraph",
            depth: 0,
            quote: false,
            number: null,
            runs: [
              {
                id: "run",
                text: BODY,
                emphasis: false,
                strong: false,
                href: null,
              },
            ],
          },
        ],
        unavailable: "No text",
        source: null,
      }}
      textScale={1}
    />,
  ).replaceAll("&#x27;", "'");

describe("the court's legal sentences on a decision's page", () => {
  test("an unreadable record says so, above the decision's text", () => {
    const markup = markupOf({
      type: "unreadable",
      label: "Headnote",
      message: NOTICE,
    });
    expect(markup).toContain(NOTICE);
    expect(markup.indexOf(BODY)).toBeGreaterThan(markup.indexOf(NOTICE));
  });

  test("each record shows its sentences and source, and no notice", () => {
    const markup = markupOf({
      type: "records",
      records: ["First index", "Second index"].map((label) => ({
        label: "Headnote",
        paragraphs: [`${SENTENCE} ${label}`],
        keywords: "",
        source: { label, href: null },
      })),
    });
    for (const label of ["First index", "Second index"]) {
      expect(markup).toContain(`${SENTENCE} ${label}`);
      expect(markup).toContain(`<p class="caption">${label}</p>`);
    }
    expect(markup).not.toContain(NOTICE);
    expect(markup).toContain(BODY);
  });

  test("a decision without them shows neither", () => {
    const markup = markupOf({ type: "none" });
    expect(markup).not.toContain('class="headnote"');
    expect(markup).toContain(BODY);
  });
});
