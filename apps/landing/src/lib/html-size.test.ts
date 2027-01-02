import { expect, test } from "bun:test";

import { checkHtmlSize, HTML_BYTE_LIMIT } from "./html-size";

test("the HTML limit counts UTF-8 bytes and allows the exact limit", () => {
  const page = "é".repeat(HTML_BYTE_LIMIT / 2);
  checkHtmlSize("index.html", page);
  expect(() => checkHtmlSize("index.html", `${page}x`)).toThrow(
    `${HTML_BYTE_LIMIT + 1} bytes`,
  );
});

test("even one rendered CSS variable must reference artwork by URL", () => {
  checkHtmlSize(
    "index.html",
    '<div style="--glass: url(/fluted-glass.svg)"></div>',
  );
  expect(() =>
    checkHtmlSize(
      "index.html",
      '<div style="--n:1;--glass: url(&quot;data:image/svg+xml,%3Csvg%3E&quot;)"></div>',
    ),
  ).toThrow("define:vars");
});
