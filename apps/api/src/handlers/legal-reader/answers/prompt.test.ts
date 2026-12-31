import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import { unwrapUntrustedContentFence } from "@stll/api-contract/untrusted-content-fence";

import {
  buildReaderAnswerPrompt,
  READER_ANSWER_CONTEXT_CHARS,
  validateReaderAnswerCitations,
} from "@/api/handlers/legal-reader/answers/prompt";
import { toSafeId } from "@/api/lib/branded-types";

const decisionId = toSafeId<"caseLawDecision">(
  "11111111-1111-4111-8111-111111111111",
);
const relatedId = toSafeId<"caseLawDecision">(
  "22222222-2222-4222-8222-222222222222",
);
const anchor = {
  paragraphId: "p-2",
  quote: "selected passage",
  startOffset: 0,
  endOffset: 16,
};

const readContext = (context: string): unknown =>
  JSON.parse(unwrapUntrustedContentFence(context) ?? "");

const contextParagraphs = (context: string) =>
  v.parse(v.object({ paragraphs: v.array(v.unknown()) }), readContext(context))
    .paragraphs;

describe("reader answer evidence", () => {
  test("selected text retains its offsets through the assembled message", () => {
    const prefix = "A < B\u200b, ";
    const selected = {
      ...anchor,
      startOffset: prefix.length,
      endOffset: prefix.length + anchor.quote.length,
    };
    const prompt = buildReaderAnswerPrompt({
      decision: {
        language: "cs",
        decisionId,
        court: null,
        decisionDate: null,
        paragraphs: [
          { paragraphId: anchor.paragraphId, text: prefix + anchor.quote },
        ],
      },
      anchor: [selected],
      locale: undefined,
    });
    const data = v.parse(
      v.object({
        paragraphs: v.tuple([v.object({ text: v.string() })]),
        selection: v.object({
          spans: v.tuple([
            v.object({ startOffset: v.number(), endOffset: v.number() }),
          ]),
        }),
      }),
      readContext(prompt.context),
    );
    const [span] = data.selection.spans;
    expect(
      data.paragraphs[0].text.slice(span.startOffset, span.endOffset),
    ).toBe(anchor.quote);
  });

  test.each(["sk", "cs", "pl"])(
    "uses document language %s when no answer preference is supplied",
    (language) => {
      const decision = {
        decisionId,
        language,
        court: null,
        decisionDate: null,
        paragraphs: [{ paragraphId: anchor.paragraphId, text: anchor.quote }],
      };
      const prompt = buildReaderAnswerPrompt({
        decision,
        anchor: [anchor],
        locale: undefined,
      });
      expect(prompt.system).toContain(`Respond in locale ${language}.`);
      expect(prompt.system).toContain("regardless of the interface language");
      const explicit = buildReaderAnswerPrompt({
        decision,
        anchor: [anchor],
        locale: "en",
      });
      expect(explicit.system).toContain("Respond in locale en.");
      expect(explicit.system).toContain("overrides the document language");
    },
  );

  test("uses the caller locale and the selected passage's decision context", () => {
    const prompt = buildReaderAnswerPrompt({
      decision: {
        language: "cs",
        decisionId,
        court: "Test court",
        decisionDate: "2026-01-01",
        paragraphs: [
          { paragraphId: "p-1", text: "The facts" },
          { paragraphId: "p-2", text: "selected passage" },
          { paragraphId: "p-3", text: "The holding" },
        ],
      },
      anchor: [anchor],
      locale: "cs-CZ",
    });
    expect(prompt.system).toContain("Respond in locale cs-CZ");
    expect(prompt.system).toContain(
      '"cited" means a decision cited by THIS decision',
    );
    expect(prompt.system).toContain(
      '"citing" means a decision that cites THIS decision',
    );
    expect(readContext(prompt.context)).toEqual({
      decisionId,
      court: "Test court",
      decisionDate: "2026-01-01",
      selection: { spans: [anchor] },
      paragraphs: [
        { paragraphId: "p-1", text: "The facts" },
        { paragraphId: "p-2", text: "selected passage" },
        { paragraphId: "p-3", text: "The holding" },
      ],
    });
    expect(prompt.citations).toEqual(
      ["p-1", "p-2", "p-3"].map((paragraphId) => ({ decisionId, paragraphId })),
    );
  });

  test("the model receives each paragraph's court number beside its anchor", () => {
    const numbered = {
      paragraphId: "n10",
      quote: "selected passage",
      startOffset: 0,
      endOffset: 16,
    };
    const prompt = buildReaderAnswerPrompt({
      decision: {
        language: "cs",
        decisionId,
        court: "Test court",
        decisionDate: "2026-01-01",
        paragraphs: [
          { paragraphId: "n10", number: 10, text: anchor.quote },
          { paragraphId: "p-3", text: "The holding" },
        ],
      },
      anchor: [numbered],
      locale: "cs-CZ",
    });
    expect(contextParagraphs(prompt.context)).toEqual([
      { paragraphId: "n10", number: 10, text: anchor.quote },
      { paragraphId: "p-3", text: "The holding" },
    ]);
  });

  test("a paragraph sliced to the context bound keeps its court number", () => {
    const long = "a".repeat(READER_ANSWER_CONTEXT_CHARS + 10);
    const prompt = buildReaderAnswerPrompt({
      decision: {
        language: "cs",
        decisionId,
        court: null,
        decisionDate: null,
        paragraphs: [{ paragraphId: "n10", number: 10, text: long }],
      },
      anchor: [
        { paragraphId: "n10", quote: "a", startOffset: 0, endOffset: 1 },
      ],
      locale: undefined,
    });
    expect(contextParagraphs(prompt.context)).toEqual([
      {
        paragraphId: "n10",
        number: 10,
        text: "a".repeat(READER_ANSWER_CONTEXT_CHARS),
      },
    ]);
  });

  test("prioritizes the selected paragraph when the decision exceeds the context bound", () => {
    const prompt = buildReaderAnswerPrompt({
      decision: {
        language: "cs",
        decisionId,
        court: "Test court",
        decisionDate: "2026-01-01",
        paragraphs: [
          { paragraphId: "p-1", text: "a".repeat(READER_ANSWER_CONTEXT_CHARS) },
          { paragraphId: "p-2", text: anchor.quote },
          { paragraphId: "p-3", text: "The holding" },
        ],
      },
      anchor: [anchor],
      locale: "en-GB",
    });
    expect(prompt.context).toContain(anchor.quote);
    expect(prompt.citations).toEqual([
      { decisionId, paragraphId: "p-2" },
      { decisionId, paragraphId: "p-3" },
    ]);
    expect(prompt.context).not.toContain("a".repeat(100));
  });

  test("every selected paragraph remains citable when surrounding context fills the budget", () => {
    const spans = [
      { paragraphId: "p-1", quote: "a", startOffset: 0, endOffset: 1 },
      anchor,
    ] as const;
    const prompt = buildReaderAnswerPrompt({
      decision: {
        language: "cs",
        decisionId,
        court: "Test court",
        decisionDate: "2026-01-01",
        paragraphs: [
          { paragraphId: "p-1", text: "a".repeat(READER_ANSWER_CONTEXT_CHARS) },
          { paragraphId: "p-2", text: anchor.quote },
        ],
      },
      anchor: [spans[0], spans[1]],
      locale: "cs-CZ",
    });
    const context = v.parse(
      v.object({
        selection: v.object({
          spans: v.array(v.object({ quote: v.string() })),
        }),
        paragraphs: v.array(
          v.object({ paragraphId: v.string(), text: v.string() }),
        ),
      }),
      readContext(prompt.context),
    );
    expect(context.paragraphs.map(({ paragraphId }) => paragraphId)).toEqual([
      "p-1",
    ]);
    expect(context.paragraphs.at(0)?.text).toHaveLength(
      READER_ANSWER_CONTEXT_CHARS,
    );
    expect(context.selection.spans.map(({ quote }) => quote)).toEqual(
      spans.map(({ quote }) => quote),
    );
    const content = `[[${decisionId}#p-1]] [[${decisionId}#p-2]]`;
    expect(
      validateReaderAnswerCitations({
        content,
        allowed: prompt.citations,
        decision: { decisionId, paragraphs: [] },
        thread: [],
      }),
    ).toEqual({
      content,
      citations: spans.map(({ paragraphId }) => ({ decisionId, paragraphId })),
      invalidCitationCount: 0,
    });
  });

  test("an oversized selected paragraph remains evidence around the actual selection", () => {
    const prefix = "Background ".repeat(4000);
    const selectedAnchor = {
      ...anchor,
      startOffset: prefix.length,
      endOffset: prefix.length + anchor.quote.length,
    };
    const prompt = buildReaderAnswerPrompt({
      decision: {
        language: "cs",
        decisionId,
        court: "Test court",
        decisionDate: "2026-01-01",
        paragraphs: [
          {
            paragraphId: anchor.paragraphId,
            text: `${prefix}${anchor.quote}${"Further context ".repeat(4000)}`,
          },
        ],
      },
      anchor: [selectedAnchor],
      locale: "cs-CZ",
    });
    expect(prompt.citations).toEqual([
      { decisionId, paragraphId: anchor.paragraphId },
    ]);
    expect(readContext(prompt.context)).toMatchObject({
      paragraphs: [
        {
          paragraphId: anchor.paragraphId,
          text: expect.stringContaining(anchor.quote),
        },
      ],
    });
    expect(prompt.context.length).toBeLessThan(
      READER_ANSWER_CONTEXT_CHARS + 1000,
    );
  });

  test.each([
    { prefixLength: 0, suffixLength: 10 },
    {
      prefixLength: READER_ANSWER_CONTEXT_CHARS,
      suffixLength: READER_ANSWER_CONTEXT_CHARS,
    },
    { prefixLength: 2 * READER_ANSWER_CONTEXT_CHARS, suffixLength: 0 },
  ])(
    "selection offsets address the supplied text with %j",
    ({ prefixLength, suffixLength }) => {
      const selectedAnchor = {
        ...anchor,
        startOffset: prefixLength,
        endOffset: prefixLength + anchor.quote.length,
      };
      const prompt = buildReaderAnswerPrompt({
        decision: {
          language: "cs",
          decisionId,
          court: "Test court",
          decisionDate: "2026-01-01",
          paragraphs: [
            {
              paragraphId: anchor.paragraphId,
              text: `${"x".repeat(prefixLength)}${anchor.quote}${"y".repeat(suffixLength)}`,
            },
          ],
        },
        anchor: [selectedAnchor],
        locale: "cs-CZ",
      });
      const context = v.parse(
        v.object({
          selection: v.object({
            spans: v.tuple([
              v.object({
                startOffset: v.number(),
                endOffset: v.number(),
                quote: v.string(),
              }),
            ]),
          }),
          paragraphs: v.array(v.object({ text: v.string() })),
        }),
        readContext(prompt.context),
      );
      const [selected] = context.selection.spans;
      expect(context.paragraphs).toHaveLength(1);
      expect(context.paragraphs.at(0)?.text.length).toBeLessThanOrEqual(
        READER_ANSWER_CONTEXT_CHARS,
      );
      expect(
        context.paragraphs
          .at(0)
          ?.text.slice(selected.startOffset, selected.endOffset),
      ).toBe(anchor.quote);
      expect(selected.quote).toBe(anchor.quote);
    },
  );

  test("a selection over several paragraphs reaches the model whole, with its neighbours first", () => {
    const spans = [
      {
        paragraphId: "p-2",
        quote: "end of two",
        startOffset: 4,
        endOffset: 14,
      },
      { paragraphId: "p-3", quote: "Three", startOffset: 0, endOffset: 5 },
    ] as const;
    const prompt = buildReaderAnswerPrompt({
      decision: {
        language: "cs",
        decisionId,
        court: "Test court",
        decisionDate: "2026-01-01",
        paragraphs: [
          {
            paragraphId: "p-0",
            text: "z".repeat(READER_ANSWER_CONTEXT_CHARS - 10),
          },
          { paragraphId: "p-1", text: "One." },
          { paragraphId: "p-2", text: "The end of two" },
          { paragraphId: "p-3", text: "Three." },
          { paragraphId: "p-4", text: "Four." },
        ],
      },
      anchor: [spans[0], spans[1]],
      locale: "cs-CZ",
    });
    expect(readContext(prompt.context)).toMatchObject({
      selection: { spans },
    });
    // The far paragraph no longer fits once the selection's neighbours are in.
    expect(prompt.citations.map(({ paragraphId }) => paragraphId)).toEqual([
      "p-1",
      "p-2",
      "p-3",
      "p-4",
    ]);
  });

  test.each([
    "Note [[ see below. Holding ",
    "[[ first [[ second ",
    "[[[[ unfinished ",
  ])("unfinished openings preserve a later citation after %s", (prefix) => {
    const citation = { decisionId, paragraphId: "p-2" };
    const content = `${prefix}[[${decisionId}#p-2]].`;
    const result = validateReaderAnswerCitations({
      content,
      allowed: [citation],
      decision: { decisionId, paragraphs: [] },
      thread: [],
    });
    expect(result).toEqual({
      content,
      citations: [citation],
      invalidCitationCount: 0,
    });
    expect(
      validateReaderAnswerCitations({
        content: result.content,
        allowed: [citation],
        decision: { decisionId, paragraphs: [] },
        thread: [],
      }),
    ).toEqual(result);
  });

  test("keeps only supplied paragraph identities and deduplicates their chips", () => {
    const own = { decisionId, paragraphId: "p-2" };
    const related = { decisionId: relatedId, paragraphId: "p-1" };
    const original = `Holding [[${decisionId}#p-2]]. Related [[${relatedId}#p-1]]. Again [[${decisionId}#p-2]]. Invented [[${decisionId}#p-99]].`;
    const result = validateReaderAnswerCitations({
      content: original,
      allowed: [own, related],
      decision: { decisionId, paragraphs: [] },
      thread: [],
    });
    expect(result.citations).toEqual([own, related]);
    expect(result.invalidCitationCount).toBe(1);
    expect(result.content).toContain(`[[${relatedId}#p-1]]`);
    expect(result.content).not.toContain("p-99");
  });

  test("a paragraph identity from another decision needs its own evidence", () => {
    const content = `Related [[${relatedId}#p-2]].`;
    const before = validateReaderAnswerCitations({
      content,
      allowed: [{ decisionId, paragraphId: "p-2" }],
      decision: { decisionId, paragraphs: [] },
      thread: [],
    });
    expect(before).toEqual({
      content: "Related .",
      citations: [],
      invalidCitationCount: 1,
    });
    const after = validateReaderAnswerCitations({
      content,
      allowed: [{ decisionId: relatedId, paragraphId: "p-2" }],
      decision: { decisionId, paragraphs: [] },
      thread: [],
    });
    expect(after).toEqual({
      content,
      citations: [{ decisionId: relatedId, paragraphId: "p-2" }],
      invalidCitationCount: 0,
    });
  });
  test("malformed markers remain literal while complete markers retain their provenance", () => {
    const citation = { decisionId, paragraphId: "p-2" };
    const marker = `[[${decisionId}#p-2]]`;
    const malformed = "[[]] [[unfinished\n[[single] text ";
    const result = validateReaderAnswerCitations({
      content: `${malformed}${marker} [[[invented]] ${marker}`,
      allowed: [citation],
      decision: { decisionId, paragraphs: [] },
      thread: [],
    });
    expect(result).toEqual({
      content: `${malformed}${marker}  ${marker}`,
      citations: [citation],
      invalidCitationCount: 1,
    });
  });

  const numbered = {
    decisionId,
    paragraphs: [
      { paragraphId: "n10", number: 10, text: "a" },
      { paragraphId: "n7", number: 7, text: "b" },
      { paragraphId: "p-12", number: 9, text: "c" },
      { paragraphId: "fulltext:3", text: "d" },
    ],
  };

  test("prose that names a paragraph by its anchor names the court's number instead", () => {
    const citation = { decisionId, paragraphId: "n10" };
    const marker = `[[${decisionId}#n10]]`;
    const result = validateReaderAnswerCitations({
      content: `**Co říká vybraná pasáž (odst. n10)** Soud v odst. n10 a n7 ${marker}; **Odst. n10:** n7-n10, _n7_; n100 a fulltext:3 zůstávají.`,
      allowed: [citation],
      decision: numbered,
      thread: [],
    });
    expect(result.content).toBe(
      `**Co říká vybraná pasáž (odst. 10)** Soud v odst. 10 a 7 ${marker}; **Odst. 10:** 7-10, _7_; n100 a fulltext:3 zůstávají.`,
    );
    expect(result.citations).toEqual([citation]);
    // Renamed prose is renamed once: validating it again changes nothing.
    expect(
      validateReaderAnswerCitations({
        ...result,
        allowed: [citation],
        decision: numbered,
        thread: [],
      }).content,
    ).toBe(result.content);
  });

  test.each([
    "Viz `n10`, [zdroj](https://example.org/doc#n10) a www.example.org/a#n7.",
    "Kód ``n10`` a `n7\nn10`.",
    "```\nodst. n10\n```",
    "```\nodst. n10",
    "[zdroj](https://example.org/a_(b)#n10)",
    `Nedokončeno [[${decisionId}#n10`,
  ])(
    "code, link destinations, addresses and unclosed markers keep an anchor as written: %p",
    (content) => {
      expect(
        validateReaderAnswerCitations({
          content,
          allowed: [],
          decision: numbered,
          thread: [],
        }).content,
      ).toBe(content);
    },
  );

  test("an anchor a related decision also uses is left for that decision's paragraph", () => {
    const related = { decisionId: relatedId, paragraphId: "p-12" };
    const marker = `[[${relatedId}#p-12]]`;
    const result = validateReaderAnswerCitations({
      content: `V odst. p-12 citovaného rozsudku ${marker} a v odst. n7.`,
      allowed: [related],
      decision: numbered,
      thread: [],
    });
    expect(result.content).toBe(
      `V odst. p-12 citovaného rozsudku ${marker} a v odst. 7.`,
    );
  });

  test("an anchor a related decision used earlier in the thread is left as written", () => {
    const result = validateReaderAnswerCitations({
      content: "Odst. p-12 citovaného rozsudku to zúžil, odst. n7 ne.",
      allowed: [],
      decision: numbered,
      thread: [
        { content: "Co říká citovaný rozsudek?" },
        {
          content: `V odst. p-12 citovaného rozsudku [[${relatedId}#p-12]].`,
        },
      ],
    });
    expect(result.content).toBe(
      "Odst. p-12 citovaného rozsudku to zúžil, odst. 7 ne.",
    );
  });

  test("an anchor an earlier message kept in prose is left as written", () => {
    // Turn one kept "p-12" beside a related citation; turn two names it
    // again without a marker and must not turn it into this decision's 9.
    const result = validateReaderAnswerCitations({
      content: "Odst. p-12 citovaného rozsudku to zúžil, odst. n7 ne.",
      allowed: [],
      decision: numbered,
      thread: [{ content: "V odst. p-12 a p-13 citovaného rozsudku se píše…" }],
    });
    expect(result.content).toBe(
      "Odst. p-12 citovaného rozsudku to zúžil, odst. 7 ne.",
    );
  });
});
