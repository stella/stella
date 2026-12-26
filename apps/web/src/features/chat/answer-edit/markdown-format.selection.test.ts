import { panic } from "better-result";
import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { fromMarkdown } from "mdast-util-from-markdown";
import type { CompileContext } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";

import {
  CHAT_MESSAGE_EDIT_FORMAT,
  CHAT_MESSAGE_EDIT_STYLES,
  CHAT_MESSAGE_LINK_INTENT,
} from "@stll/api-contract/chat-message-revisions";
import { assertProperty } from "@stll/property-testing";

import { markdownTextLeaves } from "@/components/chat/markdown-selection.logic";

import {
  answerFormatAvailability,
  answerStyleAvailability,
  formatAnswerSpan,
} from "./markdown-format.logic";

type MarkdownNode = Parameters<CompileContext["enter"]>[0];

const parsed = (source: string) =>
  fromMarkdown(source, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });

type RenderedLink = Extract<MarkdownNode, { type: "link" }>;

type RenderedChar = {
  value: string;
  start: number;
  end: number;
  prose: boolean;
  marks: Set<string>;
  link: RenderedLink | undefined;
};

/** Each rendered character with the inline marks a reader sees on it. */
const renderedChars = (source: string) => {
  const leaves = new Map(
    markdownTextLeaves(source).map((leaf) => [leaf.sourceStart, leaf]),
  );
  const chars: RenderedChar[] = [];
  const walk = (
    node: MarkdownNode,
    marks: Set<string>,
    link?: RenderedLink,
  ) => {
    const start = node.position?.start.offset ?? -1;
    const end = node.position?.end.offset ?? -1;
    if (node.type === "text") {
      const leaf = leaves.get(start);
      for (let index = 0; index < node.value.length; index += 1) {
        chars.push({
          value: node.value.charAt(index),
          start: leaf?.offsets.at(index) ?? start,
          end: leaf?.offsets.at(index + 1) ?? end,
          prose: true,
          marks,
          link,
        });
      }
      return;
    }
    if (node.type === "inlineCode") {
      // A reader selects the code between its backticks.
      const offsets = leaves.get(start)?.offsets;
      for (let index = 0; index < node.value.length; index += 1) {
        chars.push({
          value: node.value.charAt(index),
          start: offsets?.at(0) ?? start,
          end: offsets?.at(-1) ?? end,
          prose: false,
          marks,
          link,
        });
      }
      return;
    }
    if (
      node.type === "strong" ||
      node.type === "emphasis" ||
      node.type === "link"
    ) {
      const nested = new Set(marks).add(
        node.type === "link" ? `link:${node.url}` : node.type,
      );
      for (const child of node.children) {
        walk(child, nested, node.type === "link" ? node : link);
      }
      return;
    }
    if ("children" in node) {
      for (const child of node.children) {
        walk(child, marks, link);
      }
    }
  };
  walk(parsed(source), new Set());
  return chars;
};

const blockShape = (node: MarkdownNode): string => {
  if (node.type === "paragraph" || node.type === "heading") {
    return node.type;
  }
  return "children" in node
    ? `${node.type}(${node.children.map(blockShape).join(",")})`
    : node.type;
};

const GENERATED_MIN_ITEMS = 1;
const GENERATED_MAX_SEGMENTS = 5;
const GENERATED_MAX_LIST_ITEMS = 3;
const GENERATED_MAX_BLOCKS = 4;
const WORDS = ["Kupní", "smlouva", "lhůta", "notice", "délka", "zástava"];
const word = fc.constantFrom(...WORDS);
const segment = fc.oneof(
  word,
  word,
  word.map((text) => `**${text}**`),
  word.map((text) => `*${text}*`),
  word.map((text) => `[${text}](https://example.test/${text.length})`),
  word.map((text) => `\`${text}\``),
  fc.tuple(word, word).map(([outer, inner]) => `**${outer} *${inner}***`),
  fc.tuple(word, word).map(([first, second]) => `${first}, ${second}.`),
);
const itemText = fc
  .tuple(
    fc.option(
      word.map((text) => `**${text}:**`),
      { nil: undefined },
    ),
    fc.array(segment, {
      minLength: GENERATED_MIN_ITEMS,
      maxLength: GENERATED_MAX_SEGMENTS,
    }),
  )
  .map(([label, parts]) =>
    [...(label === undefined ? [] : [label]), ...parts].join(" "),
  );
const block = fc.oneof(
  itemText,
  fc
    .array(itemText, {
      minLength: GENERATED_MIN_ITEMS,
      maxLength: GENERATED_MAX_LIST_ITEMS,
    })
    .map((items) => items.map((item) => `- ${item}`).join("\n")),
  fc
    .array(itemText, {
      minLength: GENERATED_MIN_ITEMS,
      maxLength: GENERATED_MAX_LIST_ITEMS,
    })
    .map((items) =>
      items.map((item, index) => `${index + 1}. ${item}`).join("\n"),
    ),
);
const PROSE_SEPARATOR = "\n\nZávěrečný odstavec.\n\n";

/** Answers with paragraphs, bullet and numbered lists, bold labels, emphasis,
 * links and code, and a selection between any two rendered text offsets, as
 * the DOM mapping produces them. */
const selections = fc
  .tuple(
    fc.array(block, {
      minLength: GENERATED_MIN_ITEMS,
      maxLength: GENERATED_MAX_BLOCKS,
    }),
    fc.nat(),
    fc.nat(),
  )
  .map(([blocks, first, second]) => {
    const source = blocks.join(PROSE_SEPARATOR);
    const offsets = [
      ...new Set(markdownTextLeaves(source).flatMap((leaf) => leaf.offsets)),
    ].toSorted((left, right) => left - right);
    const start = offsets.at(Math.min(first, second) % offsets.length) ?? 0;
    const end = offsets.at(Math.max(first, second) % offsets.length) ?? 0;
    return { source, start, end };
  })
  .filter(
    ({ start, end, source }) =>
      start < end && /\S/u.test(source.slice(start, end)),
  );

const applied = (
  source: string,
  result: { start: number; end: number; replacement: string },
) =>
  source.slice(0, result.start) + result.replacement + source.slice(result.end);

const isWhitespace = (value: string) => /\s/u.test(value);
const marksWithout = (marks: ReadonlySet<string>, ignored: string) =>
  JSON.stringify([...marks].filter((mark) => mark !== ignored).toSorted());

const MARK_FORMATS = [
  { format: CHAT_MESSAGE_EDIT_FORMAT.bold, node: "strong" },
  { format: CHAT_MESSAGE_EDIT_FORMAT.italic, node: "emphasis" },
] as const;
const PROPERTY_RUNS = 150;
/** Each run of the offer property formats the answer once per action and
 * style, about fourteen Markdown parses, which outgrows the default budget. */
const OFFER_PROPERTY_TIMEOUT_MS = 30_000;

// timeout: each answer is formatted once per action and style, about fourteen Markdown parses.
test(
  "every format offered for a selection yields a proposal and nothing else is offered",
  async () => {
    let multiBlockOffered = false;
    await assertProperty(
      "every format offered for a selection yields a proposal and nothing else is offered",
      fc.property(selections, ({ source, start, end }) => {
        const availability = answerFormatAvailability({ source, start, end });
        const outcome = (
          action: Parameters<typeof formatAnswerSpan>[0]["action"],
        ) => formatAnswerSpan({ source, start, end, action }).status;
        for (const { format } of MARK_FORMATS) {
          expect(availability[format].status === "available").toBe(
            outcome({ format }) === "proposal",
          );
        }
        const linkOutcomes = [
          outcome({
            format: CHAT_MESSAGE_EDIT_FORMAT.link,
            intent: CHAT_MESSAGE_LINK_INTENT.set,
            url: "https://smlouvy.example.test/kupni",
          }),
          outcome({
            format: CHAT_MESSAGE_EDIT_FORMAT.link,
            intent: CHAT_MESSAGE_LINK_INTENT.remove,
          }),
        ];
        expect(availability.link.status === "available").toBe(
          linkOutcomes.some(
            (status) => status === "proposal" || status === "unchanged",
          ),
        );
        const styles = answerStyleAvailability({ source, start, end });
        for (const style of CHAT_MESSAGE_EDIT_STYLES) {
          expect(styles[style].status === "available").toBe(
            outcome({ format: CHAT_MESSAGE_EDIT_FORMAT.style, style }) ===
              "proposal",
          );
        }
        expect(availability.style.status === "available").toBe(
          CHAT_MESSAGE_EDIT_STYLES.some(
            (style) => styles[style].status === "available",
          ),
        );
        multiBlockOffered ||=
          /\n/u.test(source.slice(start, end)) &&
          availability.bold.status === "available";
      }),
      { numRuns: PROPERTY_RUNS },
    );
    expect(multiBlockOffered).toBe(true);
  },
  OFFER_PROPERTY_TIMEOUT_MS,
);

test("bold and italic mark exactly the selected prose and toggle back", async () => {
  let multiBlockApplied = false;
  let partialMarkApplied = false;
  await assertProperty(
    "bold and italic mark exactly the selected prose and toggle back",
    fc.property(
      selections,
      fc.constantFrom(...MARK_FORMATS),
      ({ source, start, end }, { format, node }) => {
        const result = formatAnswerSpan({
          source,
          start,
          end,
          action: { format },
        });
        if (result.status !== "proposal") {
          return;
        }
        const candidate = applied(source, result);
        const before = renderedChars(source);
        const after = renderedChars(candidate);
        expect(after.map((char) => char.value).join("")).toBe(
          before.map((char) => char.value).join(""),
        );
        expect(blockShape(parsed(candidate))).toBe(blockShape(parsed(source)));
        const selected = (char: RenderedChar) =>
          char.start >= start && char.end <= end;
        const prose = before.filter(
          (char) => selected(char) && char.prose && !isWhitespace(char.value),
        );
        const adds = !prose.every((char) => char.marks.has(node));
        partialMarkApplied ||=
          adds && prose.some((char) => char.marks.has(node));
        multiBlockApplied ||= /\n/u.test(source.slice(start, end));
        for (const [index, char] of before.entries()) {
          const now = after.at(index) ?? panic("Rendered text changed");
          // Other marks never move; whitespace may sit on either side of a
          // delimiter, so only the toggled mark is free there.
          expect(marksWithout(now.marks, node)).toBe(
            marksWithout(char.marks, node),
          );
          if (isWhitespace(char.value)) {
            continue;
          }
          if (selected(char) && char.prose) {
            expect(now.marks.has(node)).toBe(adds);
          } else if (!selected(char)) {
            expect(now.marks.has(node)).toBe(char.marks.has(node));
          }
        }
        // A uniform selection toggles back to the rendering it started from.
        const uniform = prose.every(
          (char) => char.marks.has(node) === prose.at(0)?.marks.has(node),
        );
        const first = before.findIndex(selected);
        const last = before.findLastIndex(selected);
        const mappedStart = after.at(first)?.start;
        const mappedEnd = after.at(last)?.end;
        if (!uniform || mappedStart === undefined || mappedEnd === undefined) {
          return;
        }
        const undone = formatAnswerSpan({
          source: candidate,
          start: mappedStart,
          end: mappedEnd,
          action: { format },
        });
        expect(undone.status).toBe("proposal");
        if (undone.status !== "proposal") {
          return;
        }
        const restored = renderedChars(applied(candidate, undone));
        expect(
          restored.map(
            (char) =>
              `${char.value}${isWhitespace(char.value) ? marksWithout(char.marks, node) : marksWithout(char.marks, "")}`,
          ),
        ).toEqual(
          before.map(
            (char) =>
              `${char.value}${isWhitespace(char.value) ? marksWithout(char.marks, node) : marksWithout(char.marks, "")}`,
          ),
        );
      },
    ),
    { numRuns: PROPERTY_RUNS },
  );
  expect(multiBlockApplied).toBe(true);
  expect(partialMarkApplied).toBe(true);
});

test("selecting one letter replaces only that link, including the rest of its label", () => {
  const source =
    "[**Kupní**](https://example.test/5) [Kupní](https://example.test/5)";
  const start = source.indexOf("Kupní") + 1;
  const url = "https://smlouvy.example.test/kupni";
  const result = formatAnswerSpan({
    source,
    start,
    end: start + 1,
    action: {
      format: CHAT_MESSAGE_EDIT_FORMAT.link,
      intent: CHAT_MESSAGE_LINK_INTENT.set,
      url,
    },
  });
  if (result.status !== "proposal") {
    panic("Expected a link replacement");
  }
  const expected = `[**Kupní**](${url}) [Kupní](https://example.test/5)`;
  const visible = (text: string) =>
    renderedChars(text).map(({ value, marks }) => ({ value, marks }));
  expect(visible(applied(source, result))).toEqual(visible(expected));
});

test("links and text styles keep the rendered text and every other mark", async () => {
  await assertProperty(
    "links and text styles keep the rendered text and every other mark",
    fc.property(
      selections,
      fc.constantFrom(
        {
          format: CHAT_MESSAGE_EDIT_FORMAT.link,
          intent: CHAT_MESSAGE_LINK_INTENT.set,
          url: "https://smlouvy.example.test/kupni",
        } as const,
        ...CHAT_MESSAGE_EDIT_STYLES.map(
          (style) =>
            ({
              format: CHAT_MESSAGE_EDIT_FORMAT.style,
              style,
            }) as const,
        ),
      ),
      ({ source, start, end }, action) => {
        const result = formatAnswerSpan({ source, start, end, action });
        if (result.status !== "proposal") {
          return;
        }
        const before = renderedChars(source);
        const after = renderedChars(applied(source, result));
        expect(after.map((char) => char.value)).toEqual(
          before.map((char) => char.value),
        );
        const selected = (char: RenderedChar) =>
          char.start >= start && char.end <= end;
        // A selection inside an existing label changes that entire link, including
        // unselected characters. Other links may share its destination.
        const existing = before.find(selected)?.link;
        for (const [index, char] of before.entries()) {
          const now = after.at(index) ?? panic("Rendered text changed");
          const expected = new Set(char.marks);
          if (action.format === CHAT_MESSAGE_EDIT_FORMAT.link) {
            if (existing && char.link === existing) {
              expected.delete(`link:${existing.url}`);
              expected.add(`link:${action.url}`);
            } else if (!existing && selected(char)) {
              expected.add(`link:${action.url}`);
            }
          }
          expect(now.marks).toEqual(expected);
        }
      },
    ),
    { numRuns: PROPERTY_RUNS },
  );
});

test("italic over list items whose bold labels it cuts in half marks each item's selected text", () => {
  const source = [
    "- **Nájemce:** hradí nájemné měsíčně.",
    "1. **Pronajímatel:** zajistí opravy.",
    "2. **Kauce:** činí dvojnásobek nájemného.",
    "",
    "Smlouva se uzavírá na dobu určitou.",
  ].join("\n");
  const start = source.indexOf("jemce:");
  const end = source.indexOf(" se uzavírá");
  const result = formatAnswerSpan({
    source,
    start,
    end,
    action: { format: CHAT_MESSAGE_EDIT_FORMAT.italic },
  });
  expect(result.status).toBe("proposal");
  if (result.status !== "proposal") {
    return;
  }
  const after = renderedChars(applied(source, result));
  const italic = after
    .filter((char) => char.marks.has("emphasis") && !isWhitespace(char.value))
    .map((char) => char.value)
    .join("");
  expect(italic).toBe(
    [
      "jemce: hradí nájemné měsíčně.",
      "Pronajímatel: zajistí opravy.",
      "Kauce: činí dvojnásobek nájemného.",
      "Smlouva",
    ]
      .join("")
      .replace(/\s/gu, ""),
  );
});
