import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import businessRegistryFilings from "./list";

const FILING_ID = "cz-sbirka:90000001:10001:70001";

describe("Czech filings route", () => {
  test("lists by a valid IČO and takes one filing id", () => {
    const schema = businessRegistryFilings.config.query;
    expect(v.safeParse(schema, {}).success).toBe(false);
    expect(v.safeParse(schema, { query: "12345678" }).success).toBe(false);
    expect(
      v.safeParse(schema, { query: "99000008", ids: [FILING_ID, FILING_ID] })
        .success,
    ).toBe(false);
    expect(
      v.safeParse(schema, { query: "99000008", ids: ["not-a-filing"] }).success,
    ).toBe(false);
    expect(v.parse(schema, { query: "99000008", ids: FILING_ID })).toEqual({
      query: "99000008",
      ids: [FILING_ID],
    });
  });

  test("never fetches a file", () => {
    const schema = businessRegistryFilings.config.query;
    for (const fileInput of [
      { detail: "full" },
      { attachmentId: "x" },
      { include_text: "true" },
    ]) {
      expect(
        v.safeParse(schema, { query: "99000008", ...fileInput }).success,
      ).toBe(false);
    }
    expect(v.parse(schema, { query: "99000008" })).toEqual({
      query: "99000008",
    });
    expect(businessRegistryFilings.config.effect).toBe("unverified");
  });
});
