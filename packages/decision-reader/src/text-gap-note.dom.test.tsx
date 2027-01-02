import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, describe, expect, test } from "bun:test";

import type { Block, Inline } from "@stll/legal-ast/document-ast";
import { OBJECT_SIGN, TEXT_GAP_KINDS } from "@stll/legal-ast/inline";
import type { TextGap } from "@stll/legal-ast/inline";
import { E_SBIRKA_ANCHORS } from "@stll/legal-ast/statute-anchor-scheme";
import {
  inlinesOfTextWithGaps,
  officialTextLacks,
  textGapInline,
} from "@stll/legal-ast/text-gap";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import { renderReaderFixture } from "../tests/reader-adapters";
import { BlockRenderer, inlinesToPlainText } from "./document-ast-text";
import { SourceLinkPolicyProvider } from "./source-link-policy";
import { GapsAroundLines } from "./text-gap-sentence";

GlobalRegistrator.register();

const ACT = "https://acts.example.gov/2012/evidence";

const render = (inlines: Inline[], urls: string[] = [ACT]) => {
  const block: Block = {
    anchorId: "par_1",
    id: "b1",
    inlines,
    plainText: inlinesToPlainText(inlines),
    type: "paragraph",
  };
  const root = document.createElement("div");
  // safe-html: React renderToStaticMarkup escapes the fixture text.
  root.innerHTML = renderReaderFixture(
    <SourceLinkPolicyProvider urls={urls}>
      <BlockRenderer
        activeMatchIndex={-1}
        anchorPresentation="embedded"
        block={block}
        rangesByPieceId={{}}
        statuteAnchors={E_SBIRKA_ANCHORS}
        variant="statute"
      />
    </SourceLinkPolicyProvider>,
  );
  return root;
};

const between = (gap: TextGap): Inline[] => [
  { type: "text", text: "The fee is" },
  textGapInline(gap),
  { type: "text", text: "a day." },
];

/** What a screen reader is given: every text outside a hidden element. */
const spoken = (root: HTMLElement): string => {
  const copy = root.cloneNode(true);
  if (!(copy instanceof HTMLElement)) {
    return "";
  }
  for (const hidden of copy.querySelectorAll('[aria-hidden="true"]')) {
    hidden.remove();
  }
  return copy.textContent;
};

afterAll(async () => {
  await unregisterDomEnvironment();
});

describe("a place where words of the source are missing", () => {
  test("every kind says so in words of its own, between the printed words", () => {
    const sentences = TEXT_GAP_KINDS.map((kind) => {
      const text = spoken(render(between({ kind })));
      expect(text).toStartWith("The fee is [");
      expect(text).toEndWith("] a day.");
      expect(text).not.toContain(OBJECT_SIGN);
      return text;
    });
    expect(new Set(sentences).size).toBe(TEXT_GAP_KINDS.length);
  });

  test("leads to the act at its publisher, and to the part's own file there", () => {
    const file = "https://acts.example.gov/2012/fee.pdf";
    const linkOf = (gap: TextGap, urls?: string[]) =>
      render(between(gap), urls).querySelector("a")?.getAttribute("href");

    expect(linkOf({ kind: "picture" })).toBe(ACT);
    expect(linkOf({ kind: "separate-file", file })).toBe(file);
    // A file elsewhere is no part of the official database.
    expect(
      linkOf({ kind: "separate-file", file: "https://files.example.com/a" }),
    ).toBe(ACT);
    expect(linkOf({ kind: "picture" }, [])).toBeUndefined();
  });

  test("sends nobody to the official text for words it lacks itself", () => {
    const linkOf = (kind: TextGap["kind"]) =>
      render(between({ kind })).querySelector("a");
    for (const kind of TEXT_GAP_KINDS) {
      expect({ kind, linked: linkOf(kind) !== null }).toEqual({
        kind,
        linked: !officialTextLacks({ kind }),
      });
    }
  });

  test("names the page of the official PDF, where one is known", () => {
    // Not every browser opens a PDF at the page its address names.
    const file = "https://acts.example.gov/2012/fees.pdf#page=390";
    const root = render(between({ file, kind: "table", page: 390 }));
    expect(spoken(root)).toBe(
      "The fee is [Table missing See page 390 of the official PDF. Open the official file] a day.",
    );
    expect(root.querySelector("a")?.getAttribute("href")).toBe(file);

    expect(spoken(render(between({ kind: "table" })))).toBe(
      "The fee is [Table missing Open the official text] a day.",
    );
  });

  test("inside a link the sentence stands without a second one", () => {
    const root = render([
      { type: "link", href: ACT, children: between({ kind: "formula" }) },
    ]);
    expect(root.querySelectorAll("a")).toHaveLength(1);
    expect(spoken(root)).toContain("The fee is [");
  });

  test("the act's own text keeps one sign there, so the words after it keep their place", () => {
    const root = render(between({ kind: "picture" }));
    for (const note of root.querySelectorAll("[data-reader-chrome]")) {
      note.remove();
    }
    expect(root.textContent).toBe(`The fee is${OBJECT_SIGN}a day.`);
  });
});

describe("a mark of a kind a later release adds", () => {
  // A server newer than the open page sends kinds the page does not know.
  const later: TextGap = JSON.parse('{ "kind": "added-later" }');
  const general = "Text missing";

  test("reads as the general sentence in a passage", () => {
    const text = `The fee is ${OBJECT_SIGN} a day.`;
    const gaps = [{ ...later, at: text.indexOf(OBJECT_SIGN) }];
    expect(spoken(render(inlinesOfTextWithGaps({ gaps, text })))).toContain(
      general,
    );
  });

  test("reads as the general sentence before a passage", () => {
    const html = renderReaderFixture(
      <SourceLinkPolicyProvider urls={[ACT]}>
        <GapsAroundLines gaps={[{ ...later, anchorId: "part" }]} />
      </SourceLinkPolicyProvider>,
    );
    expect(html).toContain(general);
  });
});

test("marks around a passage that say the same are one line", () => {
  const html = renderReaderFixture(
    <SourceLinkPolicyProvider urls={[ACT]}>
      <GapsAroundLines
        gaps={[
          { kind: "missing-in-source-part", anchorId: "par_1" },
          { kind: "missing-in-source-part", anchorId: "par_1" },
          { kind: "missing-in-source-part", anchorId: "par_2" },
          { kind: "most-of-act", anchorId: "act" },
        ]}
      />
    </SourceLinkPolicyProvider>,
  );
  expect(html.match(/data-slot="gap-around"/gu)).toHaveLength(2);
});
