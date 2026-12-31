import { describe, expect, test } from "bun:test";

import { Temporal } from "@stll/time";

import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import {
  historyCoveredThrough,
  officialReferenceRateTransport,
  ReferenceRateFetchError,
} from "@/api/lib/reference-rates/store";

describe("the official reference-rate transport", () => {
  test("a request this client will not make is refused, with its reason", async () => {
    const fetched = await officialReferenceRateTransport(
      grantThirdPartyOutboundPermit(),
    )("http://rates.example.test/history.csv");

    if (fetched.isOk()) {
      throw new Error("Expected the plain HTTP address to be refused");
    }
    expect(ReferenceRateFetchError.is(fetched.error)).toBe(true);
    expect(fetched.error).toMatchObject({
      kind: "refused",
      message: "URL must use HTTPS",
    });
  });
});

describe("how far a confirmed history reaches", () => {
  const covered = (
    listing: Parameters<typeof historyCoveredThrough>[0],
    confirmedOn: string,
  ) =>
    historyCoveredThrough(listing, Temporal.PlainDate.from(confirmedOn), [
      { effectiveFrom: "2026-01-01" },
      { effectiveFrom: "2026-07-01" },
    ]).toString();

  test("a list of changes holds through the day it was confirmed", () => {
    expect(covered("changes", "2027-01-02")).toBe("2027-01-02");
  });

  test("a half-yearly rate never reaches a half-year not listed yet", () => {
    expect(covered("every-half-year", "2026-12-31")).toBe("2026-12-31");
    expect(covered("every-half-year", "2027-01-02")).toBe("2026-12-31");
  });
});
