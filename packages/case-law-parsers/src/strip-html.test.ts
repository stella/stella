import { expect, test } from "bun:test";

import { stripHtml } from "./strip-html";

test("HTML text decodes one complete layer of named and numeric references", () => {
  for (const [encoded, text] of Object.entries({
    "&sect;": "§",
    "&times;": "×",
    "&#189;": "½",
    "&#xBD;": "½",
    "&frac12;": "½",
    "&ccaron;": "č",
    "&NotEqualTilde;": "≂̸",
    "&amp;lt;": "&lt;",
    "&unknown;": "&unknown;",
    "&sect": "&sect",
  })) {
    expect(stripHtml(`<p>842 ${encoded} 1</p>`)).toBe(`842 ${text} 1`);
  }
});
