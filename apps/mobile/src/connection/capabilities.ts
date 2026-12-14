import { Result } from "better-result";
import * as v from "valibot";

import type { Fetch } from "./http";
import { parseServerUrl } from "./server-url";
import type { TransportPolicy } from "./server-url";

const CAPABILITIES_TIMEOUT_MS = 5000;

const authCapabilitiesSchema = v.object({
  emailOtp: v.boolean(),
  localPassword: v.boolean(),
  social: v.object({
    google: v.boolean(),
    microsoft: v.boolean(),
    apple: v.boolean(),
  }),
});

export type ServerAuthCapabilities = v.InferOutput<
  typeof authCapabilitiesSchema
>;

export type MobileSignInProvider =
  "apple" | "google" | "microsoft" | "email" | "sso";

/**
 * Reads the server's public auth capabilities so the sign-in screen can show
 * the enabled sign-in methods directly. Returns `null` on any transport or
 * schema failure so the screen falls back cleanly to the single Sign in button.
 */
export const fetchServerAuthCapabilities = async ({
  fetch,
  serverUrlInput,
  signal,
  transport,
}: {
  readonly fetch: Fetch;
  readonly serverUrlInput: string;
  readonly signal?: AbortSignal;
  readonly transport: TransportPolicy;
}): Promise<ServerAuthCapabilities | null> => {
  const parsedServer = parseServerUrl(serverUrlInput, transport);
  if (Result.isError(parsedServer)) {
    return null;
  }

  const endpoint = new URL(
    "/v1/auth/capabilities",
    `${parsedServer.value.replace(/\/$/u, "")}/`,
  );
  const timeoutSignal = AbortSignal.timeout(CAPABILITIES_TIMEOUT_MS);
  const combinedSignal =
    signal === undefined
      ? timeoutSignal
      : AbortSignal.any([signal, timeoutSignal]);

  const response = await Result.tryPromise({
    try: async () =>
      await fetch(endpoint.toString(), {
        headers: { accept: "application/json" },
        signal: combinedSignal,
      }),
    catch: () => null,
  });
  if (Result.isError(response) || !response.value.ok) {
    return null;
  }

  const body = await Result.tryPromise({
    try: async (): Promise<unknown> => await response.value.json(),
    catch: () => null,
  });
  if (Result.isError(body)) {
    return null;
  }

  const parsed = v.safeParse(authCapabilitiesSchema, body.value);
  return parsed.success ? parsed.output : null;
};
