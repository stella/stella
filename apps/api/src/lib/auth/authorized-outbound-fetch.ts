import { Result } from "better-result";

import {
  assertThirdPartyOutboundPermit,
  type ThirdPartyOutboundPermit,
} from "@/api/lib/auth/third-party-outbound-permit";
import {
  outboundRequests,
  SafeOutboundFetchError,
} from "@/api/lib/safe-outbound-fetch";

type FetchWithResolvedAddressOptions = Parameters<
  typeof outboundRequests.resolvedBytes
>[0] & {
  permit: ThirdPartyOutboundPermit;
};

export const fetchWithResolvedAddress = async ({
  permit,
  ...options
}: FetchWithResolvedAddressOptions) => {
  assertThirdPartyOutboundPermit(permit);
  return await outboundRequests.resolvedBytes(options);
};

type FetchStreamWithResolvedAddressOptions = Parameters<
  typeof outboundRequests.resolvedStream
>[0] & {
  permit: ThirdPartyOutboundPermit;
};

export const fetchStreamWithResolvedAddress = async ({
  permit,
  ...options
}: FetchStreamWithResolvedAddressOptions) => {
  assertThirdPartyOutboundPermit(permit);
  return await outboundRequests.resolvedStream(options);
};

type SafeOutboundFetchBytesOptions = Parameters<
  typeof outboundRequests.bytes
>[0] & {
  permit: ThirdPartyOutboundPermit;
};

export const safeOutboundFetchBytes = async ({
  permit,
  ...options
}: SafeOutboundFetchBytesOptions) => {
  assertThirdPartyOutboundPermit(permit);
  return await outboundRequests.bytes(options);
};

type SafeOutboundFetchStreamOptions = Parameters<
  typeof outboundRequests.stream
>[0] & {
  permit: ThirdPartyOutboundPermit;
};

export const safeOutboundFetchStream = async ({
  permit,
  ...options
}: SafeOutboundFetchStreamOptions) => {
  assertThirdPartyOutboundPermit(permit);
  return await outboundRequests.stream(options);
};

type SafeOutboundStreamWithHeadersTimeoutOptions = Omit<
  SafeOutboundFetchStreamOptions,
  "timeoutMs"
> & {
  timeout: { type: "headers"; ms: number };
};

/** Callers consume the response using a body read policy of their own. */
export const safeOutboundFetchStreamWithHeadersTimeout = async ({
  permit,
  timeout,
  ...options
}: SafeOutboundStreamWithHeadersTimeoutOptions) => {
  assertThirdPartyOutboundPermit(permit);
  return await outboundRequests.stream({ ...options, timeoutMs: timeout.ms });
};

type SafeAwsServiceFetchBytesOptions = Parameters<
  typeof outboundRequests.bytes
>[0];

/**
 * Sends a signed request to an AWS regional HTTPS endpoint (`*.amazonaws.com`)
 * through the canonical SSRF-checked, byte-bounded outbound transport.
 */
export const safeAwsServiceFetchBytes = async (
  options: SafeAwsServiceFetchBytesOptions,
) => {
  const parsed = Result.try(() =>
    typeof options.url === "string" ? new URL(options.url) : options.url,
  );
  if (
    parsed.isErr() ||
    parsed.value.protocol !== "https:" ||
    !parsed.value.hostname.endsWith(".amazonaws.com")
  ) {
    return Result.err(
      new SafeOutboundFetchError({
        message: "AWS service requests require an https://*.amazonaws.com URL",
      }),
    );
  }
  return await outboundRequests.bytes(options);
};
