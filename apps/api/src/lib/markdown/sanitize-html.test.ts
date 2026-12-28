import { expect, test } from "bun:test";
import fc from "fast-check";

import { load } from "@stll/html";
import { assertProperty } from "@stll/property-testing";

import { createHtmlSanitizer } from "@/api/lib/markdown/sanitize-html";

const sanitize = createHtmlSanitizer({
  allowedTags: new Set(["b", "em"]),
  allowedAttrs: {},
  allowedHrefSchemes: new Set(),
});

const wrapper = fc.constantFrom("span", "mark", "small");
const word = fc.stringMatching(/^[a-z]{1,10}$/u);
const fragment = fc.oneof(
  fc.constantFrom(
    "<b>",
    "</b>",
    "<em>",
    "</em>",
    "<",
    " > ",
    "č",
    "&lt;",
    "&#60;",
    "&amp;",
  ),
  fc.tuple(wrapper, word).map(([tag, text]) => `<<${tag}>${text}</${tag}>>`),
  fc
    .tuple(wrapper, wrapper, word)
    .map(([outer, inner, text]) => `<${outer}><${inner}>${text}</${outer}>`),
);
const markup = fc
  .array(fragment, { minLength: 1, maxLength: 20 })
  .map((parts) => parts.join(""));
const visibleText = (html: string) =>
  load(html, undefined, false).root().text();

test("a second HTML allowlist pass preserves the first result", () => {
  assertProperty(
    "a second HTML allowlist pass preserves the first result",
    fc.property(markup, (input) => {
      const once = sanitize(input);
      expect(sanitize(once)).toBe(once);
    }),
  );
});

test("inline HTML keeps its text when wrappers are removed", () => {
  assertProperty(
    "inline HTML keeps its text when wrappers are removed",
    fc.property(markup, (input) => {
      expect(visibleText(sanitize(input))).toBe(visibleText(input));
    }),
  );
});

test("comparison signs and written references keep their spelling", () => {
  expect(sanitize("1 < 2 &lt; &#60; &#x3c; &amp;lt;")).toBe(
    "1 &lt; 2 &lt; &#60; &#x3c; &amp;lt;",
  );
});
