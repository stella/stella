import { expect, test } from "bun:test";
import * as fc from "fast-check";

import { load } from "@stll/html";
import { isTag } from "@stll/html/nodes";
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

test("a second HTML allowlist pass preserves the first result", async () => {
  await assertProperty(
    "a second HTML allowlist pass preserves the first result",
    fc.property(markup, (input) => {
      const once = sanitize(input);
      expect(sanitize(once)).toBe(once);
    }),
  );
});

test("inline HTML keeps its text when wrappers are removed", async () => {
  await assertProperty(
    "inline HTML keeps its text when wrappers are removed",
    fc.property(markup, (input) => {
      expect(visibleText(sanitize(input))).toBe(visibleText(input));
    }),
  );
});

test("comparison signs and written references serialize as text", () => {
  expect(sanitize("1 < 2 &lt; &#60; &#x3c; &amp;lt;")).toBe(
    "1 &lt; 2 &lt; &lt; &lt; &amp;lt;",
  );
});

const links = {
  allowedTags: new Set(["a", "br", "b", "em"]),
  allowedAttrs: { a: new Set(["href"]) },
  allowedHrefSchemes: new Set(["https:", "mailto:", "tel:"]),
};
const sanitizeLinks = createHtmlSanitizer(links);
const reference = fc.constantFrom("&amp;", "&amp;amp;", "&#58;", "&amp;#58;");
const richFragment = fc.oneof(
  fragment,
  reference,
  fc.constantFrom(
    "<!--note-->",
    "&am<span>p;</span>",
    "&lt<!--note-->;",
    "<br/>",
    "<xmp><b>draft</b></xmp>",
    "<title>A &amp; B</title>",
    "<svg><text>June</text></svg>",
    "<math><mi>n</mi></math>",
  ),
  fc
    .tuple(fc.constantFrom("https", "http", "ftp"), reference)
    .map(
      ([scheme, separator]) =>
        `<a title="index" href="${scheme}${separator}//archive.invalid">index</a>`,
    ),
);

test("reparsed inline fragments retain text and only configured links and formatting", async () => {
  await assertProperty(
    "reparsed inline fragments retain text and only configured links and formatting",
    fc.property(
      fc.array(richFragment, { minLength: 1, maxLength: 24 }),
      (parts) => {
        const input = parts.join("");
        const once = sanitizeLinks(input);
        expect(sanitizeLinks(once)).toBe(once);
        const $ = load(once, undefined, false);
        expect($.root().text()).toBe(visibleText(input));
        $("*").each((_, node) => {
          if (!isTag(node)) {
            return;
          }
          expect(links.allowedTags.has(node.name)).toBe(true);
          for (const [name, value] of Object.entries(node.attribs)) {
            expect(node.name).toBe("a");
            expect(links.allowedAttrs.a.has(name)).toBe(true);
            const url = new URL(value, "https://archive.invalid");
            expect(links.allowedHrefSchemes.has(url.protocol)).toBe(true);
          }
        });
      },
    ),
  );
});

test("deep formatting retains the words inside it", () => {
  const input = `${"<em>".repeat(12_000)}minute${"</em>".repeat(12_000)}`;
  const once = sanitize(input);
  expect(visibleText(once)).toBe("minute");
  expect(sanitize(once)).toBe(once);
});

test("fragment structure follows the HTML reader", () => {
  const clean = createHtmlSanitizer({
    ...links,
    allowedTags: new Set([
      ...links.allowedTags,
      "p",
      "table",
      "tbody",
      "tr",
      "td",
      "entity-mention",
    ]),
    allowedAttrs: {
      ...links.allowedAttrs,
      "entity-mention": new Set(["data-label"]),
    },
  });
  const input =
    '<table><tr><td>June</table><p><entity-mention data-label="A &amp; B">clerk</entity-mention><br/>July';
  const once = clean(input);
  expect(once).toBe(
    '<table><tbody><tr><td>June</td></tr></tbody></table><p><entity-mention data-label="A &amp; B">clerk</entity-mention><br>July</p>',
  );
  expect(clean(once)).toBe(once);
});

test.each([
  "<pre>June</pre>",
  "<pre>\nJune</pre>",
  "<pre>\n\nJune</pre>",
  "<pre><u>\n\nJune</u></pre>",
])("a code block keeps its leading blank line: %j", (input) => {
  const clean = createHtmlSanitizer({
    allowedTags: new Set(["pre"]),
    allowedAttrs: {},
    allowedHrefSchemes: new Set(),
  });
  const once = clean(input);
  expect(visibleText(once)).toBe(visibleText(input));
  expect(clean(once)).toBe(once);
});

test("text-only containers keep words and omit excluded subtrees", () => {
  expect(
    sanitizeLinks(
      "<!doctype html><?note?><svg><foreignObject><b>April</b></foreignObject></svg><math><mtext><em>May</em></mtext></math><xmp><b>June</b></xmp><form>July</form>",
    ),
  ).toBe("AprilMay&lt;b&gt;June&lt;/b&gt;");
});
