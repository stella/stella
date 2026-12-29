import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  sanitizeFilename,
  sanitizeFilenamePreservingExtension,
} from "@/api/lib/sanitize-filename";

// Mirror of the unsafe-character class the sanitizer strips. Independent of the
// implementation's regex so the assertion tests the contract, not the code.
const UNSAFE_CHAR = /["/\\<>\r\n\0|*?:]/u;

/** Dots, spaces and separators in every place, also around the length limit. */
const awkwardName = fc
  .tuple(
    fc.array(
      fc.constantFrom(".", "..", " ", "a", "1", "/", "\\", "😀", "\u202E"),
      { maxLength: 12 },
    ),
    fc.nat({ max: 260 }),
    fc.constantFrom("", ".pdf", ". 5", ".1", " .docx", "..xlsx"),
    fc.boolean(),
  )
  .map(([part, letters, end, partFirst]) => {
    const long = "a".repeat(letters);
    return partFirst
      ? `${part.join("")}${long}${end}`
      : `${long}${part.join("")}${end}`;
  });
const anyName = fc.oneof(fc.string(), awkwardName);

describe("sanitizeFilename (properties)", () => {
  test("output never contains an unsafe character", async () => {
    await assertProperty(
      "output never contains an unsafe character",
      fc.property(anyName, (name) => {
        expect(UNSAFE_CHAR.test(sanitizeFilename(name))).toBe(false);
      }),
      { numRuns: 500 },
    );
  });

  test("output never contains a path-traversal sequence", async () => {
    await assertProperty(
      "output never contains a path-traversal sequence",
      fc.property(anyName, (name) => {
        expect(sanitizeFilename(name).includes("..")).toBe(false);
      }),
      { numRuns: 500 },
    );
  });

  test("output has no leading or trailing dot", async () => {
    await assertProperty(
      "output has no leading or trailing dot",
      fc.property(anyName, (name) => {
        const out = sanitizeFilename(name);
        expect(out.startsWith(".")).toBe(false);
        expect(out.endsWith(".")).toBe(false);
      }),
      { numRuns: 500 },
    );
  });

  test("output is always non-empty and at most 255 characters", async () => {
    await assertProperty(
      "output is always non-empty and at most 255 characters",
      fc.property(anyName, (name) => {
        const out = sanitizeFilename(name);
        expect(out.length).toBeGreaterThanOrEqual(1);
        expect(out.length).toBeLessThanOrEqual(255);
      }),
      { numRuns: 500 },
    );
  });

  test("sanitizing an already-sanitized name is a no-op (idempotent)", async () => {
    await assertProperty(
      "sanitizing an already-sanitized name is a no-op (idempotent)",
      fc.property(anyName, (name) => {
        const once = sanitizeFilename(name);
        expect(sanitizeFilename(once)).toBe(once);
        expect(sanitizeFilenamePreservingExtension(once)).toBe(once);
      }),
      { numRuns: 500 },
    );
  });
});
