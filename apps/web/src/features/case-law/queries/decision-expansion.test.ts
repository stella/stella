import { QueryClient } from "@tanstack/react-query";
import { afterEach, describe, expect } from "bun:test";

import { requestTest as test } from "@stll/start-runtime/test-request";

import { caseLawQueryExpansionOptions } from "@/features/case-law/queries/decisions";

const previousFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = previousFetch;
});

/** Asks twice for one search's alternatives, as two visits to it do. */
const askTwice = async (status: number) => {
  let requests = 0;
  const failures: unknown[] = [];
  globalThis.fetch = Object.assign(
    async () => {
      requests += 1;
      return await Promise.resolve(
        Response.json({ code: "refused", message: "Refused" }, { status }),
      );
    },
    { preconnect: previousFetch.preconnect },
  );
  const client = new QueryClient();
  const options = caseLawQueryExpansionOptions({
    activeOrganizationId: "organization-a",
    country: "CZE",
    onFailure: (error) => {
      failures.push(error);
    },
    query: "vrácení kauce",
  });
  const answer = await client.query(options);
  const perVisit = requests;
  await client.query(options);
  return {
    answer,
    failures: failures.length,
    visitsAsked: requests / perVisit,
  };
};

describe("the alternatives of a search nothing may expand", () => {
  test("a refusal leaves the search as typed, unreported and not asked again", async () => {
    // 409 and 413: the member's own computer does not take it.
    for (const status of [402, 403, 409, 413]) {
      expect({ status, ...(await askTwice(status)) }).toEqual({
        status,
        answer: { alternatives: [], outcome: "none" },
        failures: 0,
        visitsAsked: 1,
      });
    }
  });

  test("a failure on the way is reported and asked again", async () => {
    expect(await askTwice(400)).toEqual({
      answer: { alternatives: [], outcome: "degraded" },
      failures: 2,
      visitsAsked: 2,
    });
  });
});
