import { describe, expect, test } from "bun:test";

import { APIError } from "@/lib/errors/api";

import {
  unsubscribeFailure,
  unsubscribeTokenFromHash,
} from "./-unsubscribe.logic";

const TOKEN = `eu1.${"e".repeat(40)}.${"S".repeat(43)}`;

describe("email unsubscribe page", () => {
  test("reads the token from the fragment, with or without its hash", () => {
    expect(unsubscribeTokenFromHash(TOKEN)).toBe(TOKEN);
    expect(unsubscribeTokenFromHash(`#${TOKEN}`)).toBe(TOKEN);
  });

  test("asks the API about nothing that cannot be a token", () => {
    for (const hash of [
      "",
      "#",
      `#${TOKEN}&x=1`,
      `#${TOKEN} `,
      `#${"a".repeat(513)}`,
    ]) {
      expect(unsubscribeTokenFromHash(hash)).toBeNull();
    }
  });

  test("a refused link is final; any other failure can be tried again", () => {
    expect(
      unsubscribeFailure(new APIError({ status: 404, message: "Not valid" })),
    ).toBe("invalid");
    for (const status of [0, 429, 500, 503]) {
      expect(
        unsubscribeFailure(new APIError({ status, message: "Failed" })),
      ).toBe("retry");
    }
    expect(unsubscribeFailure(new Error("offline"))).toBe("retry");
  });
});
