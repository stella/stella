import type { Result } from "better-result";

export type RegistryFailure =
  | { type: "unavailable"; message: string }
  | { type: "validation"; message: string }
  | { type: "rate-limited"; message: string; retryAfterMs?: number };

export type RegistryHttpResponse = {
  status: number;
  body: unknown;
};

/** The caller owns outbound authority, pacing and transfer limits. */
export type RegistryTransport = (
  url: URL,
) => Promise<Result<RegistryHttpResponse, RegistryFailure>>;

export const registryUnavailable = (message: string): RegistryFailure => ({
  type: "unavailable",
  message,
});

export const registryValidation = (message: string): RegistryFailure => ({
  type: "validation",
  message,
});
