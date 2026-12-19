import { describe, expect, test } from "bun:test";

import { escapeMarks, OVERLONG_TAG_LENGTH } from "./stray-marks";

// Generated markup is read in the packages that parse court opinions.
describe("a < opens a tag where its name is an element's", () => {
  test.each([
    '<p title="a<b">Order affirmed.</p>',
    '<p title="a > b <c>">Text.</p>',
    "<p title='<p>' class=x>Text.</p>",
    '<p title="a"class="b">Text.</p>',
    "<p class=a<b>Text.</b>",
    '<p class=plain id=\\"b1-2\\">Text.</p>',
    '<div hidden inert title="<!--">A</div><p>Order affirmed.</p>',
    '<p title="lost<b>Held "yes</b> > end',
    '<made-up title="</p>" wide tall>Text.</made-up>',
    '<made-up title="<other>">Text.</made-up>',
    // Read as text, the mark in the value would run on over the end tag.
    "<made-up title='<b <='>Text.</made-up> <p title=''>Text.</p>",
    "<script>if (a<b && c<d) {}</script><p>Text.</p>",
    "<title>a <b</title><p>Text.</p>",
    "<style>p<b {}</style>",
    "<!-- <by one rule --><p>Text.</p>",
    "a < b, 1<2 and </p>",
  ])("%s is left as it is", (markup) => {
    expect(escapeMarks(markup).markup).toBe(markup);
  });

  test.each([
    ["Bound <by one rule.", "Bound &lt;by one rule."],
    ["<p>Bound <by one</p> rule> x", "<p>Bound &lt;by one</p> rule> x"],
    ["<p<b>Text.</b>", "&lt;p<b>Text.</b>"],
    ['<p title="lost<b>Held</b>', '&lt;p title="lost<b>Held</b>'],
    ["<made-up wide>Text.", "&lt;made-up wide>Text."],
    // An end tag closes what is printed before it.
    ["</by> Bound <by one> rule.", "</by> Bound &lt;by one> rule."],
    [
      "Subject <title to the land> and <b>more</b>.",
      "Subject &lt;title to the land> and <b>more</b>.",
    ],
    [
      "<title>A</title>Subject <title to the land> and more.",
      "<title>A</title>Subject &lt;title to the land> and more.",
    ],
    // Two of them, each printing a mark that would hide an end tag.
    [
      "<title a> x <title b> y <b z</title> <title c> w",
      "<title a> x <title b> y <b z</title> &lt;title c> w",
    ],
    // The stray mark reads on over the end tag.
    [
      "<made-up>Goods <fcc. of note</made-up> > end",
      "<made-up>Goods &lt;fcc. of note</made-up> > end",
    ],
    // Each lost quote hides the marks after it, and the last one an element.
    [
      `<by a="1 <S=7 b="2 <fcc. c="3 <made-up title="<b c=">Text.</made-up> <p title="">Text.</p>`,
      `&lt;by a="1 &lt;S=7 b="2 &lt;fcc. c="3 <made-up title="<b c=">Text.</made-up> <p title="">Text.</p>`,
    ],
    // Stray marks in what a tag proves to hold are left.
    [
      `<by> <made-up title="<fcc. <p>">Text.</made-up>`,
      `&lt;by> <made-up title="<fcc. <p>">Text.</made-up>`,
    ],
    [
      "<p>\r\n<by\r\nrule> \u{20000}<by>",
      "<p>\r\n&lt;by\r\nrule> \u{20000}&lt;by>",
    ],
  ])("%s", (markup, expected) => {
    expect(escapeMarks(markup).markup).toBe(expected);
  });

  test("a text of stray marks alone holds no tag", () => {
    expect(escapeMarks("<by one rule> and <by").hasTag).toBe(false);
    expect(escapeMarks("<title to the land> and more").hasTag).toBe(false);
    expect(escapeMarks("<by one rule> and <p>").hasTag).toBe(true);
    expect(escapeMarks("<title>A</title>").hasTag).toBe(true);
  });

  test("however many content elements no end tag closes, their words stay", () => {
    const printed = "Subject <title to the land> held. ".repeat(500);
    expect(escapeMarks(printed).markup).toBe(
      printed.replaceAll("<", () => "&lt;"),
    );
  });

  test("tags longer than a tag should be are counted", () => {
    const tagOf = (length: number) =>
      `<p title="${"x".repeat(length - '<p title="">'.length)}">`;
    const long = tagOf(OVERLONG_TAG_LENGTH + 1);
    const { overlongTags } = escapeMarks(
      `${tagOf(OVERLONG_TAG_LENGTH)}<by>${long}Held.${long}`,
    );
    expect(overlongTags).toBe(2);
    const imageOf = (data: string) =>
      escapeMarks(`<img src="data:image/png;base64,${data}">`).overlongTags;
    expect(imageOf("A".repeat(OVERLONG_TAG_LENGTH))).toBe(0);
    // An image that lost its quote holds the words up to the next one.
    expect(imageOf(`A><p>${"Held. ".repeat(OVERLONG_TAG_LENGTH)}`)).toBe(1);
    // A stray mark's words are kept, however many.
    expect(
      escapeMarks(`<by ${"rule ".repeat(OVERLONG_TAG_LENGTH)}>`).overlongTags,
    ).toBe(0);
  });

  test("marks that each run on to the end are read a bounded number of times", () => {
    for (const printed of [
      "<a".repeat(50_000),
      '<a b=" " c="'.repeat(20_000),
    ]) {
      const { markup } = escapeMarks(printed);
      expect(markup.replaceAll("&lt;", "<")).toBe(printed);
      // Read without a bound, every mark is escaped.
      expect(markup.endsWith("<a") || markup.endsWith('<a b=" " c="')).toBe(
        true,
      );
    }
  });
});
