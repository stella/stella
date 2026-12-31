import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";

import { TOUCH_TARGET_BEHIND_CLASS } from "../lib/touch-target";
import { SearchFieldFace } from "./control-face";
import { SearchField } from "./search-field";

const clearButton = (markup: string) =>
  /<button[^>]*aria-label="Clear search"[^>]*>/u.exec(markup)?.[0] ?? "";

// Natively disabled, or `aria-disabled` when the button keeps its tooltip.
const isUnavailable = (button: string) =>
  / disabled=""/u.test(button) || button.includes('aria-disabled="true"');

describe("SearchField clear button", () => {
  test("clears an editable field", () => {
    const markup = renderToStaticMarkup(
      <SearchField
        clearLabel="Clear search"
        onValueChange={() => {}}
        value="lease"
      />,
    );
    expect(clearButton(markup)).not.toBe("");
    expect(isUnavailable(clearButton(markup))).toBe(false);
  });

  test("is unavailable while the field is disabled", () => {
    const markup = renderToStaticMarkup(
      <SearchField
        clearLabel="Clear search"
        disabled
        disabledReason="Saving…"
        onValueChange={() => {}}
        value="lease"
      />,
    );
    expect(isUnavailable(clearButton(markup))).toBe(true);
  });
});

const classesOf = (markup: string, pattern: RegExp) =>
  new Set((pattern.exec(markup)?.[1] ?? "").split(/\s+/u).filter(Boolean));

/** The bordered group's classes: they size the input inside it. */
const groupClasses = (markup: string) =>
  classesOf(markup, /<div class="([^"]*)" data-slot="input-group"/u);

const field = (size: "default" | "sm") =>
  renderToStaticMarkup(
    <SearchField
      clearLabel="Clear search"
      onValueChange={() => {}}
      size={size}
      value=""
    />,
  );

describe("SearchField sizes", () => {
  test("the standalone field is a full 44px row on phones", () => {
    const group = groupClasses(field("default"));
    expect(group.has("min-h-11")).toBe(true);
    expect(group.has("sm:min-h-0")).toBe(true);
  });

  test("the toolbar field draws an xs button's 28px box", () => {
    const group = groupClasses(field("sm"));
    expect(group.has("min-h-11")).toBe(false);
    // A 26px line plus the border, at every width.
    expect(group.has("**:[input]:min-h-6.5")).toBe(true);
    expect(group.has("**:[input]:leading-6.5")).toBe(true);
    // The touch target is the shared reach, drawn behind the field's input.
    for (const token of TOUCH_TARGET_BEHIND_CLASS.split(" ")) {
      expect(group.has(Bun.escapeHTML(token))).toBe(true);
    }
  });

  test("the standalone field's loading face has no touch floor from sm up, as the live group has none", () => {
    const face = classesOf(
      renderToStaticMarkup(<SearchFieldFace>Search</SearchFieldFace>),
      /class="([^"]*)"[^>]*data-slot="input-face"/u,
    );
    // The floor every text field's box brings, and what lifts it here: later
    // in the sheet than either variant alone.
    expect(face.has("pointer-coarse:min-h-11")).toBe(true);
    expect(face.has("sm:pointer-coarse:min-h-0")).toBe(true);
    expect(face.has("min-h-11")).toBe(true);
  });

  test("its loading face draws the line the live group gives its input", () => {
    const live = [...groupClasses(field("sm"))]
      .filter((token) => token.startsWith("**:[input]:"))
      .map((token) => token.slice("**:[input]:".length));
    const face = renderToStaticMarkup(
      <SearchFieldFace size="sm">Search</SearchFieldFace>,
    );
    const faceLine = classesOf(
      face,
      /data-slot="input-face"[^>]*>(?:<span[^>]*>[\s\S]*?<\/span>)?<span class="([^"]*)"/u,
    );
    expect(live.length).toBeGreaterThan(0);
    for (const token of live) {
      expect(faceLine.has(token)).toBe(true);
    }
    // A text field's box takes 44px under a coarse pointer; the face of a
    // toolbar field does not, as the live group does not.
    expect(face).toContain("pointer-coarse:min-h-0");
  });
});
