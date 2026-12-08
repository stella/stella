import { renderToStaticMarkup } from "react-dom/server";

import { expect, test } from "bun:test";

import type { ReaderAnswerCitation } from "@stll/api-contract/reader-answers";

import { MessageResponseImpl } from "@/components/ai-elements/message-response";
import { toSafeId } from "@/lib/safe-id";

import {
  readerAnswerCopyText,
  readerAnswerMarkdownOptions,
  readerAnswerPreviewText,
} from "./reader-answer-markdown";
import type { ReaderAnswerCitationProse } from "./reader-answer-markdown";

const citation = {
  decisionId: toSafeId<"caseLawDecision">(
    "00000000-0000-4000-8000-000000000003",
  ),
  paragraphId: "p-3",
} satisfies ReaderAnswerCitation;
const marker = `[[${citation.decisionId}#${citation.paragraphId}]]`;
const renderAnswer = (
  content: string,
  streaming: boolean,
  citations = [citation],
) =>
  renderToStaticMarkup(
    <MessageResponseImpl
      {...readerAnswerMarkdownOptions({
        citations,
        renderCitation: ({ paragraphId }, { citingText }) => (
          <>
            {citingText}
            <button type="button" data-citation={paragraphId}>
              {paragraphId}
            </button>
          </>
        ),
      })}
      isAnimating={streaming}
    >
      {content}
    </MessageResponseImpl>,
  );

test("verified reader markers become inline chips in streamed and reloaded Markdown", () => {
  const content = `- **Legal conclusion** ${marker}\n- *Further reasoning*\n\nAnother paragraph ${marker}`;
  const outputs = [true, false].map((streaming) =>
    renderAnswer(content, streaming),
  );
  expect(outputs.at(0)).toBe(outputs.at(1));
  for (const html of outputs) {
    expect(html).toContain("<ul");
    expect(html).toContain('data-streamdown="strong"');
    expect(html).toContain("<em");
    expect(html).not.toContain(citation.decisionId);
    expect(html).not.toContain("[[");
    expect(html.match(/data-citation=/gu)).toHaveLength(2);
    expect(html.indexOf('data-citation="p-3"')).toBeLessThan(
      html.indexOf("Further reasoning"),
    );
  }
});

test("citations without prose markers retain their footer chips", () => {
  const html = renderAnswer("**An answer without an inline marker.**", false);
  expect(html).toContain('data-citation="p-3"');
  expect(html.indexOf('data-citation="p-3"')).toBeGreaterThan(
    html.indexOf("An answer"),
  );
});

test("code markers remain literal and unverified markers never become chips", () => {
  const html = renderAnswer(
    `\`${marker}\`\n\n\`\`\`text\n${marker}\n\`\`\`\n\n[[unverified#p-99]]`,
    false,
  );
  expect(html).toContain("<code");
  expect(html).toContain("[[unverified#p-99]]");
  expect(html.match(/data-citation=/gu)).toHaveLength(1);
});

test("the words before a verified marker stay in the answer", () => {
  const html = renderAnswer(`Another paragraph ${marker}.`, false);
  expect(html).toMatch(/Another paragraph <button[^>]*data-citation="p-3"/u);
});

test("a later citation's lead-in includes the words an earlier citation draws", () => {
  const later = { ...citation, paragraphId: "p-9" };
  const html = renderToStaticMarkup(
    <MessageResponseImpl
      {...readerAnswerMarkdownOptions({
        citations: [citation, later],
        renderCitation: ({ paragraphId }, { leadIn, citingText }) => (
          <>
            {citingText}
            <button
              type="button"
              data-citation={paragraphId}
              data-lead={leadIn}
            />
          </>
        ),
      })}
      isAnimating={false}
    >
      {`Ústavní soud ${marker} v nálezu [[${later.decisionId}#p-9]] uvedl.`}
    </MessageResponseImpl>,
  );
  expect(html).toMatch(/data-citation="p-9" data-lead="Ústavní soud "/u);
});

test("parentheses around a marker stay tight", () => {
  const html = renderAnswer(`Soud ( ${marker} ) uvedl.`, false);
  expect(html).toContain("Soud (<button");
  expect(html).toMatch(/<\/button>\) uvedl\./u);
});

test.each([
  [
    `**Co říká vybraná pasáž (odst. 10)**\n\nSoud uvedl ${marker}, že *nelze*.`,
    "Co říká vybraná pasáž (odst. 10) · Soud uvedl, že nelze.",
  ],
  [
    `## Holding\n\n- First ${marker}\n- Second [[00000000-0000-4000-8000-000000000009#n10`,
    "Holding · First · Second",
  ],
  // A paragraph's soft line break is a space, not a new line.
  [
    `Soud posuzoval smlouvu podle § 2\nodst. 1 zákona.\n\nNárok je důvodný.`,
    "Soud posuzoval smlouvu podle § 2 odst. 1 zákona. Nárok je důvodný.",
  ],
  // Closing punctuation inside a quote or bracket still closes the block.
  [
    `Soud uvedl: „Nelze.“\n\n(Viz výše.)\n\n- Bod jedna;\n- bod dva`,
    "Soud uvedl: „Nelze.“ (Viz výše.) Bod jedna; bod dva",
  ],
  // An ellipsis closes a block as a full stop does.
  [`Soud váhal…\n\nNakonec rozhodl.`, "Soud váhal… Nakonec rozhodl."],
])(
  "a preview reads the answer's words, not its Markdown: %#",
  (content, text) => {
    expect(readerAnswerPreviewText({ content, citations: [citation] })).toBe(
      text,
    );
  },
);

const copiedWith = (content: string, words: string) => {
  const seen: ReaderAnswerCitationProse[] = [];
  const copied = readerAnswerCopyText(
    { content, citations: [citation] },
    (cited, prose) => {
      expect(cited).toEqual(citation);
      seen.push(prose);
      return `${prose.citingText}${words}`;
    },
  );
  return { copied, seen };
};

test("a copied answer gives each citation its words, in the answer's blocks", () => {
  const { copied, seen } = copiedWith(
    `**Holding**\n\nSoud uvedl ${marker}, že *nelze*.\n\n- Bod ${marker}`,
    "[3]",
  );
  expect(copied).toBe("Holding\n\nSoud uvedl [3], že nelze.\n\nBod [3]");
  // A citation's prose is read within its own line, as on the card.
  expect(seen.map((prose) => `${prose.leadIn}${prose.citingText}`)).toEqual([
    "Soud uvedl ",
    "Bod ",
  ]);
});

test("a copied citation's words start after the citation before it, its lead-in does not", () => {
  const { copied, seen } = copiedWith(
    `Soud uvedl ${marker} a znovu ${marker}.`,
    "[3]",
  );
  expect(copied).toBe("Soud uvedl [3] a znovu [3].");
  // As on the card: the lead-in holds the line's words before the citing
  // text, an earlier citation's words included, never what a chip drew.
  expect(seen).toEqual([
    { leadIn: "", citingText: "Soud uvedl " },
    { leadIn: "Soud uvedl ", citingText: " a znovu " },
  ]);
});

test("a copied citation's lead-in keeps bracketed words and drops pending markers as the card does", () => {
  const { seen } = copiedWith(
    `Podle NS ${marker} viz [[pozn]] a [[00000000-0000-4000-8000-000000000009#p-1]] dále ${marker}.`,
    "[3]",
  );
  // A short run since the last citation is all citing text; the lead-in is
  // what came before it, whatever the run holds.
  expect(seen).toEqual([
    { leadIn: "", citingText: "Podle NS " },
    { leadIn: "Podle NS ", citingText: " viz [[pozn]] a dále " },
  ]);
});

test("emphasis beside a marker reads as the card reads it", () => {
  // The marker opens with punctuation, so the closing delimiters close.
  expect(copiedWith(`**Holding.**${marker} Next`, "[3]").copied).toBe(
    "Holding.[3] Next",
  );
  expect(copiedWith(`_nelze_${marker}`, "[3]").copied).toBe("nelze[3]");
});

test("a copied citation's words are never read as Markdown", () => {
  expect(copiedWith(`Viz ${marker}.`, "**[1]** _x_").copied).toBe(
    "Viz **[1]** _x_.",
  );
});

test("a marker not yet verified takes the space before it along", () => {
  expect(
    copiedWith(
      `Soud uvedl [[00000000-0000-4000-8000-000000000009#p-1]] dále.`,
      "[3]",
    ).copied,
  ).toBe("Soud uvedl dále.");
});

test("bracketed words that are no marker stay as written", () => {
  expect(copiedWith(`Pojem [[ne-marker]] zůstává.`, "[3]").copied).toBe(
    "Pojem [[ne-marker]] zůstává.",
  );
});
