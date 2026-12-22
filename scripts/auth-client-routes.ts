// What the auth client's calls do, where the server's endpoints do not say.
//
// The write check reads each endpoint's path and method off the running auth
// configuration: one that only answers GET reads, every other one writes. The
// entries here are the rest: routes that change nothing a client lists, each
// with its reason, and client methods that send no request of their own name.
import type {
  lastLoginMethodClient,
  organizationClient,
} from "better-auth/client/plugins";

import {
  SESSION_SIGN_IN_MAP_PATH,
  SESSION_SIGN_IN_REVIEW_PATH,
  SESSION_SIGN_INS_PATH,
} from "@stll/api-contract/session-sign-ins";

import type { sessionSignInsClient } from "../apps/web/src/lib/account/session-sign-ins-client";

type ActionsOf<
  TPlugin extends (...args: never[]) => {
    getActions: (...args: never[]) => unknown;
  },
> = ReturnType<ReturnType<TPlugin>["getActions"]>;
// Without the type argument the client's actions resolve to `any`.
type OrganizationAction = keyof ActionsOf<
  typeof organizationClient<object>
>["organization"];
type SignInsAction = keyof ActionsOf<
  typeof sessionSignInsClient
>["sessionSignIns"];

/** Client methods that answer from this browser and send no request. */
export const AUTH_CLIENT_LOCAL_METHODS: ReadonlySet<string> = new Set([
  "organization.checkRolePermission",
  "getLastUsedLoginMethod",
] satisfies (
  | `organization.${OrganizationAction}`
  | keyof ActionsOf<typeof lastLoginMethodClient>
)[]);

/** Client methods whose route is not their own name in kebab case. */
export const AUTH_CLIENT_METHOD_ROUTES: ReadonlyMap<string, string> = new Map(
  Object.entries({
    "sessionSignIns.list": SESSION_SIGN_INS_PATH,
    "sessionSignIns.map": SESSION_SIGN_IN_MAP_PATH,
    "sessionSignIns.review": SESSION_SIGN_IN_REVIEW_PATH,
  } satisfies Record<`sessionSignIns.${SignInsAction}`, string>),
);

type AuthRouteEffect = {
  declares: "read" | "no-resource-updates";
  reason: string;
};

const REPLACES_SESSION = {
  declares: "no-resource-updates",
  reason:
    "it replaces the whole session, and the session cache guard starts the cache over for another member",
} as const satisfies AuthRouteEffect;
const SENDS_MAIL = {
  declares: "no-resource-updates",
  reason: "it only mails a code",
} as const satisfies AuthRouteEffect;

/**
 * Endpoints that answer POST and still change nothing a client lists. The
 * check refuses an entry the server does not serve, the app does not call, or
 * the endpoint's method already proves.
 */
export const AUTH_ROUTE_EFFECTS: Readonly<Record<string, AuthRouteEffect>> = {
  "/get-session": {
    declares: "read",
    reason: "it may extend the session's expiry, which no query reads",
  },
  "/email-otp/sign-in-delivery": {
    declares: "read",
    reason: "it looks up a mail's delivery by an id sent in the body",
  },
  "/social-link-hint": {
    declares: "no-resource-updates",
    reason: "it uses up a one-time hint that no other call reads",
  },
  "/email-otp/send-verification-otp": SENDS_MAIL,
  "/sign-in-methods/send-otp": SENDS_MAIL,
  "/sign-in/email": REPLACES_SESSION,
  "/sign-in/email-otp": REPLACES_SESSION,
  "/sign-in/social": REPLACES_SESSION,
  "/sign-in/sso": REPLACES_SESSION,
  "/sign-out": REPLACES_SESSION,
  "/mcp-handoff/redeem": REPLACES_SESSION,
};
