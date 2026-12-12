import { describe, expect, test } from "bun:test";

import {
  DOCX_MIME_TYPE,
  TNEF_MIME_ALIASES,
  TNEF_MIME_TYPE,
} from "../../packages/api-contract/src/mime-types.ts";
import { ownerReference } from "../mime-type-owner.ts";
import { runSingleRule } from "./lint-single-rule.ts";

const sourcePath = "apps/api/src/lib/files/upload.ts";

describe("mime-type-owner", () => {
  test("points a canonical value at its constant", () => {
    expect(ownerReference(DOCX_MIME_TYPE)).toEqual({
      kind: "constant",
      name: "DOCX_MIME_TYPE",
    });
  });

  // Following a message that named TNEF_MIME_TYPE would change the value.
  test("points an alias at its alias list, never at the canonical constant", () => {
    for (const alias of TNEF_MIME_ALIASES) {
      expect(alias).not.toBe(TNEF_MIME_TYPE);
      expect(ownerReference(alias)).toEqual({
        kind: "alias-list",
        name: "TNEF_MIME_ALIASES",
      });
    }
  });

  test("reports local copies of canonical values and aliases", async () => {
    const source = [
      'const TNEF = "application/vnd.ms-tnef";',
      'const LEGACY_TNEF = "application/ms-tnef";',
      "export { TNEF, LEGACY_TNEF };",
    ].join("\n");
    const result = await runSingleRule("no-local-mime-type", source, {
      plugin: "mime-type-owner",
      sourcePath,
    });
    expect(result.lines).toEqual([1, 2]);
  });

  test("accepts owner references, parameterised values and other MIME types", async () => {
    const source = [
      'import { OCTET_STREAM_MIME_TYPE } from "@stll/api-contract/mime-types";',
      "export const PROBE_CONTENT_TYPE = OCTET_STREAM_MIME_TYPE;",
      'export const PART = "application/vnd.ms-tnef; name=winmail.dat";',
      'export const RECASED = "Application/PDF";',
      'export const CARD_DRAG_MIME_TYPE = "application/x-stella-card";',
    ].join("\n");
    const result = await runSingleRule("no-local-mime-type", source, {
      plugin: "mime-type-owner",
      sourcePath,
    });
    expect(result.lines).toEqual([]);
  });

  test("reports only renaming specifiers for a *_MIME name", async () => {
    const source = [
      'import { EXTENSION_MIME } from "./extension-map";',
      'import { PDF_MIME_TYPE as PDF_MIME } from "@stll/api-contract/mime-types";',
      "export { EXTENSION_MIME, PDF_MIME };",
      "export { PDF_MIME as EXPORTED_MIME };",
    ].join("\n");
    const result = await runSingleRule("mime-type-suffix", source, {
      plugin: "mime-type-owner",
      sourcePath,
    });
    expect(result.lines).toEqual([2, 4]);
  });

  test("accepts *_MIME_TYPE names and maps keyed by extension", async () => {
    const source = [
      'import { EXTENSION_MIME } from "./extension-map";',
      'export const CARD_DRAG_MIME_TYPE = "application/x-stella-card";',
      'export const IMAGE_EXTENSION_MIME = { png: "image/png" };',
      "export { EXTENSION_MIME };",
    ].join("\n");
    const result = await runSingleRule("mime-type-suffix", source, {
      plugin: "mime-type-owner",
      sourcePath,
    });
    expect(result.lines).toEqual([]);
  });
});
