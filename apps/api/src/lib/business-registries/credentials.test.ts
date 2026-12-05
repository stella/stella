import { expect, test } from "bun:test";

import { createTestState } from "@stll/test-state";

import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { toSafeId } from "@/api/lib/branded-types";
import {
  bindRegistryCredential,
  REGISTRY_CREDENTIAL_PROBE_QUERIES,
} from "@/api/lib/business-registries/credentials";
import {
  BUSINESS_REGISTRY_DISPATCH,
  executeRegistryLookup,
  NO_REGISTRY_WEB_SEARCH,
} from "@/api/lib/business-registries/dispatch";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";

const testState = createTestState({ file: import.meta.path, config: {} });
const testFetchState = createTestFetch();

const probeWith = async (status: number, body: unknown) => {
  testState.deleteEnv("COMPANIES_HOUSE_API_KEY");
  const requested: string[] = [];
  const original = globalThis.fetch;
  testFetchState.set(
    Object.assign(
      async (input: string | URL | Request) => {
        requested.push(
          input instanceof Request ? input.url : new URL(input).href,
        );
        return Response.json(body, { status });
      },
      { preconnect: original.preconnect },
    ),
  );
  try {
    const answer = await executeRegistryLookup({
      loadWebSearch: NO_REGISTRY_WEB_SEARCH,
      observer: "unobserved",
      organizationId: toSafeId<"organization">("org_1"),
      permit: grantThirdPartyOutboundPermit(),
      handler: bindRegistryCredential(
        BUSINESS_REGISTRY_DISPATCH["companies-house"],
        "candidate-key",
      ),
      query: REGISTRY_CREDENTIAL_PROBE_QUERIES["companies-house"],
      limit: 1,
    });
    return { answer, requested };
  } finally {
    testFetchState.restore();
  }
};

test("the Companies House probe tells a refused key from a working one on an unallocated number", async () => {
  const refused = await probeWith(401, {
    error: "Invalid Authorization",
    type: "ch:service",
  });
  expect(refused.answer).toMatchObject({
    status: 400,
    code: "registry_credentials_rejected",
  });

  const accepted = await probeWith(404, {
    errors: [{ error: "company-profile-not-found", type: "ch:service" }],
  });
  expect(accepted.answer).toEqual({
    type: "lookup",
    registry: "companies-house",
    hit: null,
  });
  expect(accepted.requested).toEqual([
    "https://api.company-information.service.gov.uk/company/99999999",
  ]);
});
