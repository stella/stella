import { installTestFetch } from "@/api/tests/helpers/test-fetch";
import { panic, Result } from "better-result";

import { runEntityCheck } from "@stll/business-registries/entity-checks";

import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import {
  BUSINESS_REGISTRY_DISPATCH,
  NO_REGISTRY_WEB_SEARCH,
  executeRegistryLookup,
} from "@/api/lib/business-registries/dispatch";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const TEST_ORGANIZATION_ID = mintAuthProviderId<"organization">();

type ReplayOptions<T> = {
  body: string;
  sourceUrl: string;
  contentType: string;
  operation: () => Promise<T>;
  expectedRequests?: number;
};

// Registry clients own decoding and normalization. Replay their transport only;
// callers run these fixtures sequentially because fetch is process-global.
export const replay = async <T>({
  body,
  sourceUrl,
  contentType,
  operation,
  expectedRequests = 1,
}: ReplayOptions<T>): Promise<T> => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  const fixtureFetch: typeof fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0]): Promise<Response> => {
      const url = input instanceof Request ? input.url : String(input);
      if (url !== sourceUrl) {
        return panic(`Unexpected fixture replay request: ${url}`);
      }
      requests += 1;
      return await Promise.resolve(
        new Response(body, { headers: { "content-type": contentType } }),
      );
    },
    { preconnect: originalFetch.preconnect },
  );
  const installation = installTestFetch(fixtureFetch);
  try {
    const result = await operation();
    if (requests !== expectedRequests) {
      return panic(`Expected ${expectedRequests} fixture replay requests, received ${requests}`);
    }
    return result;
  } finally {
    installation.restore();
  }
};

export const replayRegistryLookup = async (
  body: string,
  permit: ThirdPartyOutboundPermit,
) => {
  const result = await replay({
    body,
    sourceUrl: "https://data.brreg.no/enhetsregisteret/api/enheter/123456785",
    contentType: "application/json",
    operation: async () =>
      await executeRegistryLookup({
        loadWebSearch: NO_REGISTRY_WEB_SEARCH,
        handler: BUSINESS_REGISTRY_DISPATCH.brreg,
        query: "123456785",
        organizationId: TEST_ORGANIZATION_ID,
        observer: "unobserved",
        permit,
      }),
  });
  if (HandlerError.is(result)) {
    return panic("Registry fixture replay failed", result);
  }
  return result;
};

export const replayCounterpartyCheck = async (body: string) => {
  const result = await replay({
    body,
    sourceUrl:
      "https://adisrws.mfcr.cz/adistc/axis2/services/rozhraniCRPDPH.rozhraniCRPDPHSOAP",
    contentType: "text/xml; charset=utf-8",
    operation: async () =>
      await runEntityCheck({
        kind: "cz-vat-reliability",
        subject: { type: "tax-id", value: "CZ12345679" },
        observer: "unobserved",
      }),
  });
  if (Result.isError(result)) {
    return panic("Counterparty fixture replay failed", result.error);
  }
  if (result.value.status === "unavailable") {
    return panic("Counterparty fixture replay did not decode the response");
  }
  return result.value;
};
