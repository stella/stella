import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import createBusinessRegistryFilingDelivery from "./create";

const FILING_ID = "cz-sbirka:90000001:10001:70001";
const ATTACHMENT_ID = `cz-sbirka-attachment:${"1".repeat(64)}`;

describe("Czech filing delivery route", () => {
  const { config } = createBusinessRegistryFilingDelivery;

  test("stores a delivery under a read grant", () => {
    expect(config).toMatchObject({ effect: "write", access: "read" });
  });

  test("takes one filing, an optional attachment and the text choice", () => {
    expect(
      v.parse(config.body, {
        filingId: FILING_ID,
        attachmentId: ATTACHMENT_ID,
        includeText: false,
      }),
    ).toEqual({
      filingId: FILING_ID,
      attachmentId: ATTACHMENT_ID,
      includeText: false,
    });
    for (const body of [
      {},
      { filingId: "not-a-filing" },
      { filingId: FILING_ID, attachmentId: "not-an-attachment" },
      { filingId: FILING_ID, detail: "full" },
    ]) {
      expect(v.safeParse(config.body, body).success).toBe(false);
    }
  });
});
