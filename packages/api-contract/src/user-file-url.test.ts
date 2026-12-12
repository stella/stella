import { describe, expect, test } from "bun:test";

import { thumbnailPlaceholderOf } from "./user-file-url";

describe("thumbnailPlaceholderOf", () => {
  test("keeps a PNG data URL as the server writes it", () => {
    const placeholder = "data:image/png;base64,iVBORw0KGgo=";
    expect(thumbnailPlaceholderOf(placeholder)).toBe(placeholder);
  });

  test.each([
    undefined,
    null,
    42,
    "",
    "data:image/svg+xml;base64,PHN2Zz4=",
    'data:image/png;base64,AAAA") , url("https://example.com/x',
    "https://example.com/blur.png",
  ])("refuses %p", (placeholder) => {
    expect(thumbnailPlaceholderOf(placeholder)).toBeNull();
  });
});
