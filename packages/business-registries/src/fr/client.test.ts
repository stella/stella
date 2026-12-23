import { afterEach, describe, expect, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { lookupRegistrationChanges } from "./client.js";
import { BodaccValidationError } from "./errors.js";

const originalFetch = globalThis.fetch;

const stubFetch = (body: string, status = 200) => {
  globalThis.fetch = Object.assign(
    async () =>
      new Response(body, {
        status,
        headers: { "Content-Type": "application/json" },
      }),
    { preconnect: originalFetch.preconnect },
  );
};

const lookup = (siren: string) =>
  lookupRegistrationChanges(siren, { observer: "unobserved" });

describe("lookupRegistrationChanges", () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("returns a matching notice", async () => {
    const fixture = await Bun.file(
      new URL("__fixtures__/modification.json", import.meta.url),
    ).text();
    stubFetch(fixture);

    const changes = await lookup("407333996");

    expect(changes.totalCount).toBe(1);
    expect(changes.notices[0]?.id).toBe("B2026000001");
    expect(changes.notices[0]?.description).toBe("Modification de l'activité.");
  });

  test("returns an empty list when there is no notice", async () => {
    stubFetch(JSON.stringify({ total_count: 0, results: [] }));

    expect(await lookup("407333996")).toEqual({ totalCount: 0, notices: [] });
  });

  test("reports an unavailable source", async () => {
    stubFetch("{}", 503);

    expect(await rejectionOf(lookup("407333996"))).toMatchObject({
      name: "BodaccAPIError",
      httpStatus: 503,
    });
  });

  test("rejects a bad SIREN", async () => {
    expect(await rejectionOf(lookup("12345"))).toBeInstanceOf(
      BodaccValidationError,
    );
  });
});
