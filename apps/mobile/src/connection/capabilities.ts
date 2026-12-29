import { panic, Result } from "better-result";
import * as v from "valibot";

import { SIGN_IN_OPTIONS } from "@stll/api-contract/sign-in-options";
import type { SignInOption } from "@stll/api-contract/sign-in-options";

import { DiscoveryError } from "./errors";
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

const isOffered = (
  option: SignInOption,
  { emailOtp, localPassword, social }: ServerAuthCapabilities,
) => {
  switch (option) {
    case "sso":
      // The web page it opens asks for the work email and leads back to the
      // other options.
      return true;
    case "email":
      return emailOtp || localPassword;
    case "apple":
    case "google":
    case "microsoft":
      return social[option];
    default:
      option satisfies never;
      return panic("Unknown sign-in option");
  }
};

/** What the server offers, in the order every surface shows it: the first
 *  is the screen's main action. */
export const directProvidersFor = (
  capabilities: ServerAuthCapabilities | null,
): SignInOption[] =>
  capabilities === null
    ? []
    : SIGN_IN_OPTIONS.filter((option) => isOffered(option, capabilities));

/** From this width on, a tablet's, three names stand side by side. */
const THREE_COLUMNS_FROM_WIDTH = 600;

/**
 * The rows the quieter options stand in: two to a row, or three where the
 * screen is wide enough, and what is left over has a row of its own, so no
 * row ends in a hole. Rows follow from the count and the screen alone; a
 * name's length changes nothing.
 */
export const quietSignInRows = (
  options: readonly SignInOption[],
  screenWidth: number,
): SignInOption[][] => {
  const columns =
    options.length === 3 && screenWidth >= THREE_COLUMNS_FROM_WIDTH ? 3 : 2;
  return Array.from({ length: Math.ceil(options.length / columns) }, (_, row) =>
    options.slice(row * columns, (row + 1) * columns),
  );
};

/** The server's public capabilities as it answers them, unread by any schema. */
const readCapabilities = async ({
  fetch,
  serverUrl,
}: {
  readonly fetch: Fetch;
  readonly serverUrl: string;
}): Promise<Result<unknown, DiscoveryError>> => {
  const unread = (message: string) =>
    new DiscoveryError({ message, serverUrl });
  const read = await Result.tryPromise({
    try: async () => {
      const response = await fetchWithTimeout(
        fetch,
        new URL(
          "/v1/auth/capabilities",
          `${serverUrl.replace(/\/$/u, "")}/`,
        ).toString(),
        { headers: { accept: "application/json" } },
        CAPABILITIES_TIMEOUT_MS,
      );
      const body: unknown = response.ok ? await response.json() : undefined;
      return { body, status: response.status };
    },
    catch: () => unread("The server's capabilities could not be read"),
  });
  return read.andThen(({ body, status }) =>
    body === undefined
      ? Result.err(unread(`The server answered ${status}`))
      : Result.ok(body),
  );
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

  const body = await readCapabilities({ fetch, serverUrl: parsedServer.value });
  if (Result.isError(body)) {
    return { status: "unavailable" };
  }

  const parsed = v.safeParse(authCapabilitiesSchema, body.value);
  return parsed.success
    ? { status: "loaded", capabilities: parsed.output }
    : { status: "unavailable" };
};

const requestFieldsSchema = v.object({ requestFields: v.array(v.string()) });

export type AnnouncedRequestFieldsOutcome =
  | { readonly status: "loaded"; readonly fields: ReadonlySet<string> }
  | { readonly status: "unavailable" };

/**
 * Reads which request fields the server takes. A server that names none, as
 * one older than the list, is `unavailable` like one that cannot be read.
 */
export const fetchAnnouncedRequestFields = async ({
  fetch,
  serverUrl,
}: {
  readonly fetch: Fetch;
  readonly serverUrl: string;
}): Promise<AnnouncedRequestFieldsOutcome> => {
  const body = await readCapabilities({ fetch, serverUrl });
  if (Result.isError(body)) {
    return { status: "unavailable" };
  }
  const parsed = v.safeParse(requestFieldsSchema, body.value);
  return parsed.success
    ? { status: "loaded", fields: new Set(parsed.output.requestFields) }
    : { status: "unavailable" };
};
