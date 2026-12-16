import { Result } from "better-result";
import * as v from "valibot";

import { fetchWithTimeout } from "./http";
import type { Fetch } from "./http";
import { parseServerUrl } from "./server-url";
import type { TransportPolicy } from "./server-url";

const CAPABILITIES_TIMEOUT_MS = 5000;

const authCapabilitiesSchema = v.object({
  emailOtp: v.boolean(),
  localPassword: v.boolean(),
  social: v.object({
    apple: v.boolean(),
    google: v.boolean(),
    microsoft: v.boolean(),
  }),
});

export type ServerAuthCapabilities = v.InferOutput<
  typeof authCapabilitiesSchema
>;

export type ServerAuthCapabilitiesOutcome =
  | { readonly status: "loaded"; readonly capabilities: ServerAuthCapabilities }
  | { readonly status: "unavailable" };

export type MobileSignInProvider =
  keyof ServerAuthCapabilities["social"] | "email" | "sso";

// The schema orders social buttons, with Apple first when available.
const SOCIAL_PROVIDERS = v.keyof(authCapabilitiesSchema.entries.social).options;

export const directProvidersFor = (
  capabilities: ServerAuthCapabilities | null,
): MobileSignInProvider[] => {
  if (capabilities === null) {
    return [];
  }
  const providers: MobileSignInProvider[] = SOCIAL_PROVIDERS.filter(
    (provider) => capabilities.social[provider],
  );
  if (capabilities.emailOtp || capabilities.localPassword) {
    providers.push("email");
  }
  providers.push("sso");
  return providers;
};

/**
 * Reads the server's public auth capabilities so the sign-in screen can show
 * the enabled sign-in methods directly. Returns a typed unavailable outcome on
 * transport or schema failures so the screen falls back cleanly to the single
 * Sign in button.
 */
export const fetchServerAuthCapabilities = async ({
  fetch,
  serverUrlInput,
  transport,
}: {
  readonly fetch: Fetch;
  readonly serverUrlInput: string;
  readonly transport: TransportPolicy;
}): Promise<ServerAuthCapabilitiesOutcome> => {
  const parsedServer = parseServerUrl(serverUrlInput, transport);
  if (Result.isError(parsedServer)) {
    return { status: "unavailable" };
  }

  const endpoint = new URL(
    "/v1/auth/capabilities",
    `${parsedServer.value.replace(/\/$/u, "")}/`,
  );

  const body = await Result.tryPromise({
    try: async (): Promise<unknown> => {
      const response = await fetchWithTimeout(
        fetch,
        endpoint.toString(),
        {
          headers: { accept: "application/json" },
        },
        CAPABILITIES_TIMEOUT_MS,
      );
      return response.ok ? await response.json() : null;
    },
    catch: () => null,
  });
  if (Result.isError(body) || body.value === null) {
    return { status: "unavailable" };
  }

  const parsed = v.safeParse(authCapabilitiesSchema, body.value);
  return parsed.success
    ? { status: "loaded", capabilities: parsed.output }
    : { status: "unavailable" };
};
