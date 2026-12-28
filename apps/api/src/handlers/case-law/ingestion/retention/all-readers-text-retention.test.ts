import { panic } from "better-result";
import { beforeAll, expect, test } from "bun:test";

import { visibleDecisionParts } from "@stll/legal-ast/case-law-reader";
import { type Block, hasUsableAst } from "@stll/legal-ast/document-ast";
import { sha256Hex } from "@stll/sha256/bun";
import { normalizeUnicode } from "@stll/text-normalize";

import { sourceRetentionForAdapter } from "@/api/handlers/case-law/ingestion/retention/retention-sources";
import {
  CASE_LAW_CONFORMANCE_FIXTURES,
  plSnFixture,
} from "@/api/tests/helpers/case-law-enrolled-fixtures";
import { buildCaseLawFixture } from "@/api/tests/helpers/case-law-parity";

import { htmlParagraphs } from "./sources/html-paragraphs";
import { projectPdfText } from "./sources/pdf-text";

const blockText = (block: Block): string =>
  block.type === "paragraph"
    ? [block.number, block.note?.label, block.plainText].join(" ")
    : block.plainText;

/** Marks a word set directly behind a number, or a number behind a word. */
const GLUED = "\uE000";
/** Marks the first word of a block. */
const BLOCK_START = "\uE001";

const words = (text: string): string[] =>
  normalizeUnicode(text.replaceAll("\u00ad", ""), "NFKC")
    .replaceAll(
      /(?<=\p{N})(?=\p{L})|(?<=[\p{L}\p{M}])(?=\p{N})/gu,
      () => ` ${GLUED}`,
    )
    .match(/\uE000?[\p{L}\p{M}\p{N}]+/gu) ?? [];

const blockWords = (blocks: readonly string[]): string[] =>
  blocks.flatMap((text) =>
    words(text).map((word, i) => (i === 0 ? `${BLOCK_START}${word}` : word)),
  );

type CheckedText = { source: string[]; shown: string[] };
const checked = new Map<string, CheckedText>();
/** How often the recorded sources print each word. */
const printed = new Map<string, number>();
const timesPrinted = (word: string) => printed.get(word.toLowerCase()) ?? 0;

/** Pieces of one word (`ČESK Á`): printed whole, a piece at most here. */
const areOneWord = (left: string, right: string) =>
  /^\p{L}/u.test(right) &&
  timesPrinted(left + right) > 0 &&
  Math.min(timesPrinted(left), timesPrinted(right)) <= 1;

/**
 * The word at `at` is the one shown. A block may start between a number and
 * the word glued to it, never between the pieces of one word.
 */
const sameWord = (source: string[], at: number, shown: string | undefined) => {
  const word = source.at(at);
  if (word === undefined || !shown?.startsWith(BLOCK_START)) {
    return word === shown;
  }
  return (
    word.replace(GLUED, "") === shown.slice(BLOCK_START.length) &&
    (at === 0 ||
      word.startsWith(GLUED) ||
      !areOneWord((source[at - 1] ?? "").replace(GLUED, ""), word))
  );
};

// Positions count source words from zero, a number and the letters behind it
// apart. A minus removes source words, a plus inserts shown words. Pin the
// source, operations and insertions together so neither a changed sample nor
// a change within a span passes.
const exceptions = new Map(
  Object.entries({
    "us-courtlistener":
      "1bf044c83f4603b2a72fc8851a739db65b633e053fe0685e3415f34fb2456226 20-49",
    "sk-nss-index":
      "56a626b998e5ef836b2139633223dc7514e679dd4877c4d275e99156b2d880f7 100-5",
    "cz-nss":
      "e8241c0ab8156fa2f97143cd9aa0922f50e0d61f078e0da634df913772c5c862 0-2",
    "cz-us":
      "4c43750b8e098216f74486c7f04f5b804fb3e47454d7c5ef265ab5f6fdd396ce 0+1",
    "cz-regional":
      "0330a00146b00dfa4a91b97c1535657a47175ee861349d13654efbcba7a2d0a4 0+1 19+1 25+1 50+1",
    "sk-us":
      "d12d74753b51a76a57176290037627482c4fa3b0e7eb62760927e7ea01ec99a1 11+1 12-3 15+1 23-6 29+1 41-4 45+1",
    "pl-sn":
      "16de6454054571e2118f4a2fc4f419c8bc4452060c250c2c28afa9ebae08a15b 189-1 190+2 310-1 311+2 342-1 343+2 380-1 381+2 575-1 576+2 591-1 592+2 638-1 639+2",
    "pl-tk":
      "d347bf3307100991a1b687d6aa2bc124110e8fd884dac96bb000271834620bf8 20+4",
    "pl-nsa":
      "9808298a9d252f0012996acb35c7c720c1cdcd78e1f8bfe80ef441f1117b4313 0-1 1+3 63-1 64+1 176-1 177+1 233+10",
    "eu-ecj":
      "523386369608653cb7505001216bcf2ec6c28ea58857e13d9473d0873d82fec7 16707+1",
    "coe-echr":
      "af562d69570e3f9aa8557a93fe9fa9828c7f4442e4423b921a08089f4e4cc123 360+1 474+1 1558+1 2183+1 2343+1 2374+1 2407+1 2410+1 2413+1 2812+1 3082+1 3086+1 3128+1 3132+1 3254+1 3874+1 3939+1 4012+1 4149+1 4240+1 4255+1 4259+1 4274+1 4275+1 4292+1 4315+1 4351+1 4399+1",
    "uk-fcl":
      "7bf86ecc288be74d717cc533887394784ccee3a85966904ac64b0e9c0a83f56d 32+1 47+1 54+1",
    "pl-uodo":
      "13bbe08e9ffa91daae4ae788d707b244fc91721fafb9cfce25ef28d7829d4f51 2788+1 2836+1 3210+1 3871+1 7630+1 7676+1 7679+1 7707+1",
    "pl-uokik":
      "acab190d0042d403ee1999affeabec14b36d493e2919b47ca6a1d38af3a72f1b 389-1 829-1 1325-1 1796-1 2183-1 2571-119 3147-1 3574-52 4054-88 4613-1 5040-51 5489-47 6009-1 6470-41 6792+519 7021-127",
  }),
);

const retainsText = ({ key, source, shown }: CheckedText & { key: string }) => {
  const [digest, ...edits] = exceptions.get(key)?.split(" ") ?? [];
  const extra: string[] = [];
  let cursor = 0;
  let offset = 0;
  for (const edit of [...edits, `${source.length}+0`]) {
    const index = Number.parseInt(edit, 10);
    const change = Number(edit.slice(String(index).length));
    for (; cursor < index; cursor += 1) {
      if (!sameWord(source, cursor, shown[cursor + offset])) {
        return false;
      }
    }
    if (change > 0) {
      extra.push(...shown.slice(index + offset, index + offset + change));
    }
    cursor = index - Math.min(0, change);
    offset += change;
  }
  return (
    source.length > 0 &&
    shown.length === source.length + offset &&
    (digest === undefined ||
      sha256Hex(JSON.stringify([source, edits, extra])) === digest)
  );
};

const checkedText = async (
  key: string,
  fixture: Parameters<typeof buildCaseLawFixture>[0],
): Promise<CheckedText | null> => {
  const { policy } = sourceRetentionForAdapter(key);
  if (policy.type !== "checked") {
    return null;
  }
  const decision = await buildCaseLawFixture(
    key === "pl-sn"
      ? plSnFixture(
          new URL(
            "../parsers/__fixtures__/pl-sn-i-csk-2892-23.pdf",
            import.meta.url,
          ),
        )
      : fixture,
  );
  const ast = decision.documentAst;
  if (!hasUsableAst(ast) || decision.sourceRaw === undefined) {
    panic(`Expected recorded decision and source for ${key}`);
  }
  const projection =
    key === "cz-uohs"
      ? await projectPdfText(
          Object.values(decision.sourceRawObjects ?? {}).at(0)?.bytes ??
            panic("No PDF"),
        )
      : await policy.project(decision.sourceRaw, {
          sourceRawObjects: decision.sourceRawObjects ?? {},
        });
  if (projection.type !== "source") {
    panic(`Expected source text for ${key}`);
  }
  return {
    source: words(
      [
        projection.source,
        ...(projection.furtherEditions ?? []).map((e) => e.source),
      ]
        .flatMap((text) =>
          typeof text === "string" ? htmlParagraphs(text) : text.paragraphs,
        )
        .join(" "),
    ),
    shown: blockWords(visibleDecisionParts(ast).visibleBlocks.map(blockText)),
  };
};

// timeout: reads the recorded sample of every checked source, PDFs included.
beforeAll(async () => {
  for (const [key, fixture] of Object.entries(CASE_LAW_CONFORMANCE_FIXTURES)) {
    const text = await checkedText(key, fixture());
    if (text === null) {
      continue;
    }
    checked.set(key, text);
    for (const word of text.source) {
      const plain = word.replace(GLUED, "").toLowerCase();
      printed.set(plain, (printed.get(plain) ?? 0) + 1);
    }
  }
}, 60_000);

test("only recorded spans may differ", () => {
  expect(
    [...exceptions.values()].flatMap((entry) => entry.split(" ").slice(1))
      .length,
  ).toBeLessThanOrEqual(93);
  for (const key of exceptions.keys()) {
    expect(CASE_LAW_CONFORMANCE_FIXTURES).toHaveProperty(key);
  }
});

test.each([
  // The docket ends at its number; the title behind it stays whole.
  ["2007ČESK Á REPUBLIKA", ["2007", "ČESK Á REPUBLIKA"], true],
  ["2007ČESK Á REPUBLIKA", ["2007ČESK", "Á REPUBLIKA"], false],
  ["slovo", ["slo", "vo"], false],
  ["2007ČESKÁ", ["2007 ČESKÁ"], false],
  ["a v av", ["av av"], false],
  ["první druhý", ["druhý první"], false],
  ["první druhý", ["první druhý", "druhý"], false],
  ["první druhý", ["první"], false],
  ["", [""], false],
])("source %s shown as %j: %p", (source, blocks, kept) => {
  expect(
    retainsText({
      key: "probe",
      source: words(source),
      shown: blockWords(blocks),
    }),
  ).toBe(kept);
});

test.each(
  Object.keys(CASE_LAW_CONFORMANCE_FIXTURES).filter(
    (key) => sourceRetentionForAdapter(key).policy.type === "checked",
  ),
)("visible decision text follows the source for %s", (key) => {
  const text = checked.get(key) ?? panic(`No checked text for ${key}`);
  expect(retainsText({ key, ...text })).toBe(true);
});
