import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import {
  TEXT_ABSENCE_REASON,
  TEXT_FIELD_TYPE,
} from "@stll/api-contract/case-law-text-field";
import type { ReaderDecision } from "@stll/decision-reader/reader-types";
import type { DocumentAst, Inline } from "@stll/legal-ast/document-ast";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/" });

const { cleanup, render } = await import("@testing-library/react");
const { DecisionText } = await import("@stll/decision-reader/decision-text");
const { DecisionReaderProvider } =
  await import("@stll/decision-reader/reader-adapters");
const { fakeReaderAdapters } =
  await import("../../../../../packages/decision-reader/tests/reader-adapters");

afterEach(cleanup);
afterAll(unregisterDomEnvironment);

const link = (href: string, text: string): Inline => ({
  type: "link",
  href,
  children: [{ type: "text", text }],
});

const paragraph = (anchorId: string, inlines: Inline[]) => ({
  type: "paragraph" as const,
  id: anchorId,
  anchorId,
  inlines,
  plainText: inlines
    .flatMap((inline) => ("children" in inline ? inline.children : [inline]))
    .map((inline) => ("text" in inline ? inline.text : ""))
    .join(""),
});

/** A decision with one paragraph to link to, called and linked by name. */
const readDecision = (id: string, target: string) => {
  const documentAst = {
    version: 1,
    source: { documentId: id, printUrl: "", system: "test", webUrl: "" },
    metadata: {
      caseNumber: id,
      court: "Test court",
      decisionDate: null,
      decisionType: "Judgment",
      ecli: null,
      keywords: [],
      statutes: [],
    },
    blocks: [
      paragraph("opening", [
        link("#first", "see first"),
        { type: "text", text: " and " },
        link("#second", "see second"),
      ]),
      paragraph(target, [{ type: "text", text: `Paragraph of ${id}.` }]),
    ],
  } satisfies DocumentAst;
  const absent = {
    type: TEXT_FIELD_TYPE.ABSENT,
    reason: TEXT_ABSENCE_REASON.NOT_PUBLISHED,
  } as const;
  let reads = 0;
  const decision = {
    caseNumber: id,
    caseNumberType: "case-number",
    country: "CZE",
    court: "Test court",
    courtAbbreviation: null,
    courtTier: "supreme",
    get documentAst() {
      reads += 1;
      return documentAst;
    },
    documentPending: false,
    documentReadFailed: false,
    documentUnavailable: false,
    fulltext: null,
    id,
    judges: [],
    language: "cs",
    sourceAttributionUrl: "https://court.example/decision",
    bodySource: { textSource: "host" },
    textFields: {
      abstract: absent,
      headnote: absent,
      legalSentence: absent,
      summary: absent,
    },
  } satisfies ReaderDecision;
  return { decision, reads: () => reads };
};

const placements = {
  anchorsByPieceId: {},
  drawnAnswerIds: new Set<string>(),
  provisionsByAnchorId: new Map(),
  failures: [],
};

const page = (decision: ReaderDecision, landingAnchorId?: string) => (
  <DecisionReaderProvider adapters={fakeReaderAdapters}>
    <DecisionText
      decision={decision}
      decisionId={decision.id}
      isHydrated
      landingAnchorId={landingAnchorId}
      placements={placements}
    />
  </DecisionReaderProvider>
);

const linksOf = (container: HTMLElement) => {
  const opening =
    container.querySelector('[data-anchor="opening"]') ??
    panic("The opening paragraph is drawn");
  return [...opening.querySelectorAll("a[href^='#']")]
    .filter((anchor) => anchor.textContent.startsWith("see "))
    .map((anchor) => anchor.getAttribute("href"));
};

test("a second decision in the same page links by its own text", () => {
  const first = readDecision("first-decision", "first");
  const second = readDecision("second-decision", "second");
  const view = render(page(first.decision));
  expect(linksOf(view.container)).toEqual(["#first"]);
  view.rerender(page(second.decision));
  expect(linksOf(view.container)).toEqual(["#second"]);
  view.rerender(page(first.decision));
  expect(linksOf(view.container)).toEqual(["#first"]);
});

test("a redraw of the same decision does not read its text again", () => {
  const { decision, reads } = readDecision("one-decision", "first");
  const view = render(page(decision));
  const once = reads();
  expect(once).toBeGreaterThan(0);
  view.rerender(page(decision, "opening"));
  view.rerender(page(decision, "first"));
  expect(reads()).toBe(once);
  expect(linksOf(view.container)).toEqual(["#first"]);
});
