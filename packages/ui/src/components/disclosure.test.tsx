import { renderToStaticMarkup } from "react-dom/server";

import { expect, test } from "bun:test";

import { Disclosure } from "./disclosure";

test("the summary and the closed content are available before hydration", () => {
  const markup = renderToStaticMarkup(
    <Disclosure label="Details">
      <span>Reference</span>
    </Disclosure>,
  );
  expect(markup).toStartWith("<details ");
  expect(markup).not.toContain(" open=");
  expect(markup).toContain("<summary");
  expect(markup).toContain(">Details<");
  expect(markup).toContain('data-slot="disclosure-chevron"');
  expect(markup).toContain('aria-hidden="true"');
  expect(markup).toContain("<span>Reference</span>");
  expect(markup).not.toContain("<button");
});
