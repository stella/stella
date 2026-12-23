import type { ComponentProps } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { expect, test } from "bun:test";

import { FileTextIcon } from "../icons";
import { BUTTON_CONTENT } from "./button";
import { SplitButton } from "./split-button";

const CONTENTS = Object.values(BUTTON_CONTENT);

// The primary action is the first button the split renders; Base UI marks the
// element a mounted tooltip is attached to.
const primaryHasTooltip = (markup: string) => {
  const primary = /<button[^>]*>/u.exec(markup)?.at(0);
  expect(primary).toBeDefined();
  return primary?.includes("data-base-ui-tooltip-trigger") ?? false;
};

test.each(CONTENTS)(
  "%s primary content: its label is a tooltip only for a glyph",
  (content) => {
    const markup = renderToStaticMarkup(
      <SplitButton
        menu={null}
        menuLabel="More create options"
        onPrimaryClick={() => undefined}
        primaryContent={content}
        primaryLabel="Create document"
      >
        <FileTextIcon aria-hidden="true" />
        {content === BUTTON_CONTENT.text ? "Create" : null}
      </SplitButton>,
    );
    expect(primaryHasTooltip(markup)).toBe(content === BUTTON_CONTENT.icon);
  },
);

test("a text primary gets no tooltip", () => {
  const markup = renderToStaticMarkup(
    <SplitButton
      menu={null}
      menuLabel="More create options"
      onPrimaryClick={() => undefined}
    >
      Create document
    </SplitButton>,
  );
  expect(primaryHasTooltip(markup)).toBe(false);
});

test("a menu disabled with a reason keeps its chevron focusable and says why", () => {
  const markup = renderToStaticMarkup(
    <SplitButton
      menu={null}
      menuDisabledReason="Saving the answer language"
      menuLabel="Answer language"
      onPrimaryClick={() => undefined}
    >
      Explain
    </SplitButton>,
  );
  const chevron = /<button[^>]*aria-label="Answer language"[^>]*>/u
    .exec(markup)
    ?.at(0);
  expect(chevron).toBeDefined();
  expect(chevron).toContain('aria-disabled="true"');
  expect(chevron).not.toMatch(/\sdisabled(?:=""|\s|>)/u);
  expect(markup).toContain("Saving the answer language");
});

test.each([
  { chrome: "framed" },
  { chrome: "ghost" },
] as const satisfies readonly Pick<
  ComponentProps<typeof SplitButton>,
  "chrome"
>[])(
  "the $chrome chrome draws an outline of its own only when framed",
  (look) => {
    const markup = renderToStaticMarkup(
      <SplitButton
        {...look}
        menu={null}
        menuLabel="More create options"
        onPrimaryClick={() => undefined}
      >
        Create document
      </SplitButton>,
    );
    const root = /<div[^>]*data-slot="split-button"[^>]*>/u.exec(markup)?.at(0);
    expect(root).toBeDefined();
    expect(root?.includes("hover:border-border")).toBe(
      look.chrome === "framed",
    );
  },
);
