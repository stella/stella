import { describe, expect, test } from "bun:test";

import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import {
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
