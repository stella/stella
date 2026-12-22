import { expect, test } from "bun:test";

import { withCurrentDecisionFields } from "./body-resolution-ai-use";
import {
  canonicalOracleJson,
  oracleComparableSurface,
} from "./body-resolution-oracle-snapshot";

type Paragraph = {
  className: string;
  id: string;
  expanded: "true" | "false";
  text: string;
};

const RECORDED: Paragraph = {
  className: "pointer-coarse:after:size-full pointer-coarse:after:min-h-11",
  id: "paragraph-1",
  expanded: "true",
  text: 'The court held "that" <the> claim & costs fail.',
};

// Server-rendered shape: double-quoted attributes, escaped text and values.
const markup = ({ className, id, expanded, text }: Paragraph) =>
  [
    `<article class="reader-case-law" lang="sk">`,
    `<button type="button" class="${Bun.escapeHTML(className)}"`,
    ` aria-controls="${id}-panel" aria-expanded="${expanded}"`,
    ` data-slot="collapsible-trigger">Legal sentence</button>`,
    `<p id="${id}" data-anchor-id="${id}" class="${Bun.escapeHTML(className)}">`,
    `${Bun.escapeHTML(text)}</p></article>`,
  ].join("");

const surface = (paragraph: Paragraph) => ({
  kind: "read",
  rawResponse: { id: "decision" },
  web: [
    { hydrated: false, annotated: false, html: markup(paragraph) },
    { hydrated: true, annotated: false, html: markup(paragraph) },
  ],
});

const sameVisibleContent = (recorded: Paragraph, current: Paragraph) =>
  canonicalOracleJson(oracleComparableSurface(surface(recorded))) ===
  canonicalOracleJson(oracleComparableSurface(surface(current)));

test("a class-only difference in reader markup is outside the oracle", () => {
  const restyled = {
    ...RECORDED,
    className: "pointer-coarse:after:-inset-0.5 [&_svg]:size-4",
  };
  expect(markup(restyled)).not.toBe(markup(RECORDED));
  expect(sameVisibleContent(RECORDED, restyled)).toBe(true);
});

test.each([
  ["text", { text: "The court held the claim succeeds." }],
  ["id", { id: "paragraph-2" }],
  ["aria", { expanded: "false" }],
] as const)("a %s difference in reader markup still fails", (_kind, change) => {
  expect(sameVisibleContent(RECORDED, { ...RECORDED, ...change })).toBe(false);
});

test("text spelling a class attribute and data-* attributes stay compared", () => {
  const quoted = { ...RECORDED, text: 'Literal class="x" in the judgment.' };
  expect(sameVisibleContent(RECORDED, quoted)).toBe(false);
  const comparable = canonicalOracleJson(
    oracleComparableSurface(surface(quoted)),
  );
  expect(comparable).toContain("Literal class=&quot;x&quot; in the judgment.");
  expect(comparable).toContain(String.raw`data-anchor-id=\"paragraph-1\"`);
  expect(comparable).not.toContain("pointer-coarse");
});

test("an output without web views compares unchanged", () => {
  const notFound = { kind: "not_found", rawResponse: null };
  expect(oracleComparableSurface(notFound)).toBe(notFound);
});

test.each(["rawResponse", "wireResponse"] as const)(
  "%s keeps positive citation counts and serves a recorded zero as unknown",
  (field) => {
    const source = { allowsDerivedAi: true };
    const aiUse = { text: true, publisherFields: true };
    for (const [recorded, served] of [
      [0, null],
      [3, 3],
    ] as const) {
      const response = { source, citationCount: recorded };
      const expected = withCurrentDecisionFields({
        rawResponse: response,
        wireResponse: response,
        web: [],
      });
      const current = {
        rawResponse: { source: {}, aiUse, citationCount: served },
        wireResponse: { source, aiUse, citationCount: served },
        web: [],
      };
      const matches = (actual: unknown) =>
        canonicalOracleJson(oracleComparableSurface(actual)) ===
        canonicalOracleJson(oracleComparableSurface(expected));
      expect(matches(current)).toBe(true);
      const { citationCount, ...missing } = current[field];
      expect(matches({ ...current, [field]: missing })).toBe(false);
      for (const wrong of [0, 4, citationCount === null ? 3 : null]) {
        expect(
          matches({
            ...current,
            [field]: { ...missing, citationCount: wrong },
          }),
        ).toBe(false);
      }
    }
  },
);
