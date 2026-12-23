import { renderToStaticMarkup } from "react-dom/server";

import { describe, expect, test } from "bun:test";

import { MENU_ROW_CLASS_NAME } from "../lib/list-row-metric";
import { Label } from "./label";

describe("Label variants", () => {
  test("the default caption keeps its type and pairs with a control", () => {
    const markup = renderToStaticMarkup(<Label htmlFor="name">Name</Label>);

    expect(markup).toMatch(/^<label [^>]*for="name"/u);
    expect(markup).toContain("font-medium");
  });

  test("a choice row wraps its control and rings while it has focus", () => {
    const markup = renderToStaticMarkup(
      <Label variant="choice">
        <input name="court" type="radio" value="supreme" />
        Supreme Court
      </Label>,
    );

    expect(markup).toMatch(/^<label [^>]*><input /u);
    expect(markup).toContain("has-focus-visible:ring-2");
    expect(markup).toContain("min-h-11");
    expect(markup).toContain("has-disabled:cursor-not-allowed");
    // A row in a list reads in body weight, unlike a caption.
    expect(markup).not.toContain("font-medium");
  });

  test("a choice row among menu rows takes the menu row's density", () => {
    const markup = renderToStaticMarkup(
      <Label variant="choice-row">
        <input type="checkbox" />
        Last week
      </Label>,
    );

    // The same metric as `Button size="row"`: 32px under a fine pointer.
    const classes = /class="(?<classes>[^"]*)"/u
      .exec(markup)
      ?.groups?.["classes"]?.replaceAll("&amp;", "&")
      .replaceAll("&#x27;", "'")
      .split(" ");
    expect(classes).toEqual(
      expect.arrayContaining(MENU_ROW_CLASS_NAME.split(" ")),
    );
    expect(classes).not.toContain("min-h-11");
    expect(markup).toContain("has-focus-visible:ring-2");
  });

  test("a choice card marks the chosen one", () => {
    const markup = renderToStaticMarkup(
      <Label variant="choice-card">
        <input name="mode" type="radio" value="copy" />
        Copy
      </Label>,
    );

    expect(markup).toContain("has-checked:after:border-(--choice-border)");
    // Drawn over the card's own border, so choosing changes no size.
    expect(markup).not.toMatch(/has-checked:(?:border|p)-/u);
    expect(markup).toContain("has-focus-visible:ring-offset-2");
    expect(markup).not.toContain("font-medium");
  });
});
