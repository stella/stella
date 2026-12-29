import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { extractMainContent } from "@/api/lib/web-search/page-reader/main-content";

const PAGE_URL = "https://clanky.invalid/clanek";
const WORD = /[\p{L}\p{N}_]+/gu;

const CONTENT_WORDS = [
  "smlouva",
  "nájemce",
  "pronajímatel",
  "Gericht",
  "Kündigung",
  "lease",
  "tenant",
  "notice",
  "rozsudek",
  "odvolání",
  "dovolání",
  "zákon",
  "lhůta",
  "płatność",
  "umowa",
  "contrat",
  "délai",
  "plazo",
  "contrato",
  "§",
] as const;

const FURNITURE_WORDS = [
  "domů",
  "kontakt",
  "přihlásit",
  "archiv",
  "home",
  "login",
  "menu",
] as const;

const words = (
  vocabulary: readonly string[],
  min: number,
  max: number,
): fc.Arbitrary<string> =>
  fc
    .array(fc.constantFrom(...vocabulary), { minLength: min, maxLength: max })
    .map((list) => list.join(" "));

const sentence = words(CONTENT_WORDS, 6, 30).map((text) => `${text}, ${text}.`);

const contentBlock: fc.Arbitrary<string> = fc.oneof(
  sentence.map((text) => `<p>${text}</p>`),
  words(CONTENT_WORDS, 2, 6).map((text) => `<h2>${text}</h2>`),
  fc
    .array(sentence, { minLength: 1, maxLength: 4 })
    .map(
      (items) => `<ol>${items.map((item) => `<li>${item}</li>`).join("")}</ol>`,
    ),
  fc
    .array(words(CONTENT_WORDS, 1, 4), { minLength: 2, maxLength: 3 })
    .map(
      (cells) =>
        `<table><tr>${cells.map((cell) => `<th>${cell}</th>`).join("")}</tr><tr>${cells.map((cell) => `<td>${cell}</td>`).join("")}</tr></table>`,
    ),
  sentence.map((text) => `<blockquote><p>${text}</p></blockquote>`),
);

const linkList = (links: readonly string[]): string =>
  `<ul>${links.map((link) => `<li><a href="/${encodeURIComponent(link)}">${link}</a></li>`).join("")}</ul>`;

const furnitureLinks = fc.array(words(FURNITURE_WORDS, 1, 2), {
  minLength: 1,
  maxLength: 5,
});

/**
 * Boilerplate in plain `div`s, named only by class, as page builders emit it:
 * the scorer, not a tag list, has to tell it from content.
 */
const furnitureBlock: fc.Arbitrary<string> = fc.oneof(
  furnitureLinks.map(
    (links) => `<div class="sidebar">${linkList(links)}</div>`,
  ),
  fc
    .record({ heading: words(FURNITURE_WORDS, 1, 3), links: furnitureLinks })
    .map(
      ({ heading, links }) =>
        `<div class="related-posts"><h3>${heading}</h3>${linkList(links)}</div>`,
    ),
  words(FURNITURE_WORDS, 3, 20).map(
    (text) =>
      `<div class="share-buttons"><p>${text}</p><a href="/archiv">${text}</a></div>`,
  ),
  furnitureLinks.map(
    (links) => `<div class="breadcrumbs">${links.join(" › ")}</div>`,
  ),
);

/** A bare link list after the content, with no name to give it away. */
const trailingLinkList: fc.Arbitrary<string> = furnitureLinks.map(
  (links) => `<div>${linkList(links)}</div>`,
);

/**
 * A page as content blocks, each optionally preceded by furniture. It opens
 * with a paragraph: a page with no prose has no main content to tell apart.
 */
const page = fc.record({
  title: words(CONTENT_WORDS, 1, 5),
  lead: sentence,
  blocks: fc.array(
    fc.record({
      furniture: fc.option(furnitureBlock, { nil: undefined }),
      content: contentBlock,
    }),
    { minLength: 1, maxLength: 12 },
  ),
  trailingFurniture: fc.option(fc.oneof(furnitureBlock, trailingLinkList), {
    nil: undefined,
  }),
});

type Page = typeof page extends fc.Arbitrary<infer T> ? T : never;

const render = (
  { title, lead, blocks, trailingFurniture }: Page,
  withFurniture: boolean,
) =>
  `<!doctype html><html lang="cs"><head><title>${title}</title></head><body><div class="wrapper"><p>${lead}</p>${blocks
    .map(
      ({ furniture, content }) =>
        `${withFurniture ? (furniture ?? "") : ""}${content}`,
    )
    .join(
      "",
    )}</div>${withFurniture ? (trailingFurniture ?? "") : ""}</body></html>`;

const extract = (html: string) =>
  extractMainContent({ html, pageUrl: PAGE_URL, maxChars: 100_000 });

/** Words of extracted Markdown, without link targets and list numbers. */
const extractedWords = (markdown: string): string[] =>
  markdown
    .replace(/\]\((?:<[^>\n]*>|[^)\s]*)\)/gu, "]")
    .replace(/^\s*\d+\.\s/gmu, "")
    .match(WORD) ?? [];

test("extraction never returns text that is not in the input document", async () => {
  await assertProperty(
    "extraction never returns text that is not in the input document",
    fc.property(page, (generated) => {
      const html = render(generated, true);
      const inputWords = new Set(html.replace(/<[^>]*>/gu, " ").match(WORD));
      const extraction = extract(html);
      const markdown = extraction.type === "content" ? extraction.markdown : "";
      for (const word of extractedWords(markdown)) {
        expect(inputWords.has(word)).toBe(true);
      }
    }),
  );
});

test("extraction is deterministic", async () => {
  await assertProperty(
    "extraction is deterministic",
    fc.property(page, (generated) => {
      const html = render(generated, true);
      expect(extract(html)).toEqual(extract(html));
    }),
  );
});

test("removing boilerplate blocks never changes the extracted text", async () => {
  await assertProperty(
    "removing boilerplate blocks never changes the extracted text",
    fc.property(page, (generated) => {
      const withFurniture = render(generated, true);
      const without = render(generated, false);
      expect(extract(withFurniture)).toEqual(extract(without));
    }),
  );
});
