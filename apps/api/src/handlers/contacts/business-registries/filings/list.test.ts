import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import businessRegistryFilings from "./list";

const FILING_ID = "cz-sbirka:90000001:10001:70001";

describe("Czech filings route", () => {
  test("lists by a valid IČO and takes one filing id", () => {
    const schema = businessRegistryFilings.config.query;
    expect(v.safeParse(schema, {}).success).toBe(false);
    expect(v.safeParse(schema, { q: "12345678" }).success).toBe(false);
    expect(
      v.safeParse(schema, { q: "99000008", ids: [FILING_ID, FILING_ID] })
        .success,
    ).toBe(false);
    expect(
      v.safeParse(schema, { q: "99000008", ids: ["not-a-filing"] }).success,
    ).toBe(false);
    expect(v.parse(schema, { q: "99000008", ids: FILING_ID })).toEqual({
      q: "99000008",
      ids: [FILING_ID],
    });
  });

  test("never fetches a file", () => {
    const schema = businessRegistryFilings.config.query;
    expect(
      v.parse(schema, {
        q: "99000008",
        detail: "full",
        attachmentId: "x",
        include_text: "true",
      }),
    ).toEqual({ q: "99000008" });
    expect(businessRegistryFilings.config.effect).toBe("unverified");
  });
});
