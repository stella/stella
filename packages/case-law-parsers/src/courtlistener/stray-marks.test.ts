import { describe, expect, test } from "bun:test";

import { visibleHtmlText } from "@stll/case-law-parsers/visible-html-text";
import { load } from "@stll/html";

import { escapeStrayMarks } from "./stray-marks";

const visible = (markup: string) => {
  const $ = load(escapeStrayMarks(markup));
  return visibleHtmlText($("body")).replace(/\s+/gu, " ").trim();
};

// Generated markup is read by the parser and the retention projection in
// us-courtlistener-stray-marks.property.test.ts.
describe("a < that opens no tag stays text", () => {
  test.each([
    ["<p><S=12 (2) Notice held sufficient.</p>", "<S=12 (2) Notice held"],
    ["<p>Goods, <fcc., were landed.</p>", "Goods, <fcc., were landed."],
    ["<p>Held <g^For another rule see below.</p>", "<g^For another rule"],
    ["<p>Held <gs3For another rule see below.</p>", "<gs3For another rule"],
    ["<p>Held <S=> valid.</p>", "Held <S=> valid."],
    ["<p>Bound <by one fixed rule.</p>", "Bound <by one fixed rule."],
    ["<p>Suit <l at law, the record stands> again.</p>", "<l at law, the"],
    ["<p>Suit <l at law> again.</p>", "Suit <l at law> again."],
    ["<p>Posted at <http://example.org/a/b> today.</p>", "<http://example.org"],
    ["<p>Where a <b the claim fails", "Where a <b the claim fails"],
    ['<p>See <foo bar="baz</p><p>Held "a > b".</p>', '<foo bar="bazHeld "a'],
    ['<p>See <p title="baz</p><p>Held.</p>', '<p title="bazHeld.'],
    ['<p title="lost<p>Held "yes > end', 'Held "yes > end'],
    ['<p title="a > b <c>">Text.</p>', 'title="a > b'],
  ])("%s", (markup, kept) => {
    expect(visible(markup)).toContain(kept);
  });

  test.each([
    '<p class=plain id=\\"b1-2\\">Text.</p>',
    '<p title="a > b">Text.</p>',
    '<p title="a < b">Text.</p>',
    "<custom-mark wide/ >Text.",
    '<a href="x"class="y">Text.</a>',
    "<center>Text.<br clear=all><hr noshade></center>",
    "<table><tr><td nowrap>Text.</table>",
    '<page-number label="3">*3</page-number>Text.',
    '<custom-mark kind="x">Text.',
    "<custom-mark kind=x wide>Text.",
    "<custom-mark wide>Text.",
    "<custom-mark>Text.",
    "<p>Text.<p>More.<br/><img src='a.png'>",
  ])("a tag is left as it is: %s", (markup) => {
    expect(escapeStrayMarks(markup)).toBe(markup);
  });
});
