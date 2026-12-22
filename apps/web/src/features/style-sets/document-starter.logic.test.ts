import { expect, test } from "bun:test";
import * as v from "valibot";

import {
  type DesignOptions,
  designOptionsSchema,
  documentStarterSchema,
} from "@stll/api-contract/document-design";

import {
  documentStarter,
  withDocumentSections,
} from "./document-starter.logic";

test("every section combination creates a valid starter or an actually blank document", () => {
  const toggles = [false, true];
  const bodies: DesignOptions["body"][] = ["blank", "outline", "agreement"];
  for (const body of bodies) {
    for (const cover of toggles) {
      for (const annex of toggles) {
        for (const contents of toggles) {
          const options = withDocumentSections({
            body,
            cover,
            annex,
            contents,
            stationery: { type: "none" },
            styleSetId: null,
          });
          expect(v.is(designOptionsSchema, options)).toBe(true);
          const starter = documentStarter(options, (key) => key);
          if (!cover && !annex && body === "blank") {
            expect(starter).toBeUndefined();
            continue;
          }
          expect(v.is(documentStarterSchema, starter)).toBe(true);
          expect(starter?.cover !== undefined).toBe(cover);
          expect(starter?.annex !== undefined).toBe(annex);
          expect(starter?.body?.kind ?? "blank").toBe(body);
          expect(starter?.contents !== undefined).toBe(
            contents && (annex || body !== "blank"),
          );
        }
      }
    }
  }
});
