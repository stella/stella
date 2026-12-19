import { describe, expect, test } from "bun:test";

import { escapeMarks, type StartTag } from "./stray-marks";

const KNOWN = new Set(["b", "p", "script", "style", "title"]);
const isTag = ({ isClosed, name }: StartTag): boolean =>
  isClosed || KNOWN.has(name);
const escaped = (markup: string) => escapeMarks(markup, isTag);

// Generated markup is read in the packages that decide which element is known.
describe("a < opens a tag where the tokenizer reads one", () => {
  test.each([
    '<p title="a<b">Order affirmed.</p>',
    '<p title="a > b <c>">Text.</p>',
    "<p title='<p>' class=x>Text.</p>",
    '<p title="a"class="b">Text.</p>',
    '<p class=plain id=\\"b1-2\\">Text.</p>',
    '<made-up title="</p>" wide tall>Text.</made-up>',
    "<script>if (a<b && c<d) {}</script><p>Text.</p>",
    "<title>a <b</title><p>Text.</p>",
    "<style>p<b {}</style>",
    "<!-- <by one rule --><p>Text.</p>",
    "a < b, 1<2 and </p>",
  ])("%s is left as it is", (markup) => {
    expect(escaped(markup).markup).toBe(markup);
  });

  test.each([
    ["Bound <by one rule.", "Bound &lt;by one rule."],
    ["<p>Bound <by one</p> rule> x", "<p>Bound &lt;by one</p> rule> x"],
    ["<p<b>Text.</b>", "&lt;p<b>Text.</b>"],
    ["<p class=a<b>Text.</b>", "&lt;p class=a<b>Text.</b>"],
    ['<p title="lost<b>Held</b>', '&lt;p title="lost<b>Held</b>'],
    [
      '<p title="lost<b>Held "yes</b> > end',
      '&lt;p title="lost<b>Held "yes</b> > end',
    ],
    [
      "<p>\r\n<by\r\nrule> \u{20000}<by>",
      "<p>\r\n&lt;by\r\nrule> \u{20000}&lt;by>",
    ],
  ])("%s", (markup, expected) => {
    expect(escaped(markup).markup).toBe(expected);
  });

  test("a text of stray marks alone holds no tag", () => {
    expect(escaped("<by one rule> and <by").hasTag).toBe(false);
    expect(escaped("<by one rule> and <p>").hasTag).toBe(true);
  });

  test("marks that each run on to the end are read a bounded number of times", () => {
    for (const printed of [
      "<a".repeat(50_000),
      '<a b=" " c="'.repeat(20_000),
    ]) {
      const { markup } = escaped(printed);
      expect(markup.replaceAll("&lt;", "<")).toBe(printed);
      // Read without a bound, every mark is escaped.
      expect(markup.endsWith("<a") || markup.endsWith('<a b=" " c="')).toBe(
        true,
      );
    }
  });
});
