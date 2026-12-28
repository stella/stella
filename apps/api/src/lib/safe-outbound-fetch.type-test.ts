import * as outbound from "@/api/lib/auth/authorized-outbound-fetch";
import type { ThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { validateOutboundFetchTarget } from "@/api/lib/safe-outbound-fetch";

type RequestExport = {
  [Name in keyof typeof outbound]: (typeof outbound)[Name] extends (
    options: infer Options,
  ) => unknown
    ? "maxBytes" extends keyof Options
      ? Name
      : never
    : never;
}[keyof typeof outbound];

type RequestContract<Name extends RequestExport> = Parameters<
  (typeof outbound)[Name]
>[0] extends { permit: ThirdPartyOutboundPermit }
  ? true
  : false;

const numericTimeoutPermitContract = {
  fetchWithResolvedAddress: outbound.fetchWithResolvedAddress,
  fetchStreamWithResolvedAddress: outbound.fetchStreamWithResolvedAddress,
  safeOutboundFetchBytes: outbound.safeOutboundFetchBytes,
  safeOutboundFetchStream: outbound.safeOutboundFetchStream,
} as const;

export const outboundPermitContract = {
  ...numericTimeoutPermitContract,
  safeOutboundFetchStreamWithHeadersTimeout:
    outbound.safeOutboundFetchStreamWithHeadersTimeout,
} as const satisfies {
  [Name in RequestExport]: RequestContract<Name> extends true
    ? (typeof outbound)[Name]
    : never;
};

const options = {
  addresses: [{ address: "192.0.2.1", family: 4 }],
  maxBytes: 1024,
  timeoutMs: 1000,
  url: new URL("https://example.test"),
} as const;

// These calls are compiled as contracts and are never executed.
export const requireOutboundPermit = async () =>
  await Promise.all(
    Object.values(numericTimeoutPermitContract).map(async (request) => {
      // @ts-expect-error An outbound request requires its boundary's permit.
      const missingPermit = await request(options);
      // @ts-expect-error The permit field requires an issued identity.
      const undefinedPermit = await request({ ...options, permit: undefined });
      // @ts-expect-error An ordinary object is not an outbound permit.
      const ordinaryPermit = await request({ ...options, permit: {} });
      return { missingPermit, undefinedPermit, ordinaryPermit };
    }),
  );

export const requireHeadersStreamPermit = async () => {
  const headersOptions = {
    maxBytes: options.maxBytes,
    timeout: { type: "headers", ms: options.timeoutMs },
    url: options.url,
  } as const;
  return await outbound.safeOutboundFetchStreamWithHeadersTimeout(
    // @ts-expect-error A typed headers stream still requires an issued permit.
    headersOptions,
  );
};

export const requireNamedUrlLength = async () =>
  // @ts-expect-error The owner sets the limits; a caller names one of them.
  await validateOutboundFetchTarget(options.url, { urlLength: 4096 });
