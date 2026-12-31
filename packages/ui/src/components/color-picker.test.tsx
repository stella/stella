import { renderToStaticMarkup } from "react-dom/server";

import { expect, test } from "bun:test";

import { ColorPickerContent } from "./color-picker";

test("inline group colours render the selected preset on the server", () => {
  const markup = renderToStaticMarkup(
    <ColorPickerContent
      presentation="inline"
      presets={[{ label: "Red", value: "FF0000" }]}
      value="FF0000"
    />,
  );
  expect(markup).toContain('aria-label="Red"');
  expect(markup).toContain('aria-pressed="true"');
});
