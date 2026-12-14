import { expect, test } from "bun:test";

import { decodeSourceRawEnvelope } from "@stll/case-law-ingestion-core/ingestion-types";
import { COURTLISTENER_TEXT_FORMATS } from "@stll/case-law-parsers/courtlistener/select";

import { readSourceRawField } from "@/api/lib/legal-search/source-raw-field";

import { courtListenerConformanceFixture } from "./conformance-fixture";
import { COURTLISTENER_SOURCE_FIELD_INVENTORY } from "./inventory";

test("every alternate rendition proves exact nonempty Unicode and control-character retention", async () => {
  const fixture = courtListenerConformanceFixture();
  const decision = await fixture.buildDecision();
  const parts = decodeSourceRawEnvelope(decision.sourceRaw ?? "");
  expect(parts).not.toBeNull();
  if (parts === null) {
    throw new Error("Conformance fixture lost its raw envelope");
  }
  const observed = new Set<string>();
  for (const column of [...COURTLISTENER_TEXT_FORMATS, "xml_scan"]) {
    if (column === "xml_harvard") {
      continue;
    }
    const field = `opinions[].${column}`;
    const values = fixture.rawFieldValues[field];
    expect(Array.isArray(values)).toBe(true);
    if (!Array.isArray(values)) {
      throw new TypeError(`Missing original value for ${field}`);
    }
    for (const value of values) {
      expect(typeof value).toBe("string");
      if (typeof value !== "string") {
        throw new TypeError(`Non-text fixture value for ${field}`);
      }
      expect(value).toContain(column);
      expect(value).toMatch(/[\u0080-\uffff]/u);
      expect(value).toContain("\u0000");
      expect(value).toContain("\u200b");
      expect(observed.has(value)).toBe(false);
      observed.add(value);
    }
    const disposition = COURTLISTENER_SOURCE_FIELD_INVENTORY.fields[field];
    expect(disposition?.disposition).toBe("stored");
    if (
      disposition?.disposition !== "stored" ||
      disposition.target.type !== "raw"
    ) {
      throw new Error(`Missing raw-path disposition for ${field}`);
    }
    expect(readSourceRawField(parts, disposition.target)).toEqual(values);
  }
  // A principal row and the combined row kept as its further edition.
  expect(decision.documentAst).toMatchObject({
    furtherEditions: [{ sourceRowId: "9109420" }],
  });
  expect(observed.size).toBe(2 * COURTLISTENER_TEXT_FORMATS.length);
});
