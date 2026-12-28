import type { ConsentClientIdentity } from "@/components/oauth-consent/client-identity.logic";
import { isLoopbackRedirectUri } from "@/components/oauth-consent/oauth-destination.logic";
import { queryViewError } from "@/lib/query-view.logic";
import type { QueryView } from "@/lib/query-view.logic";

/**
 * Whether the organization refuses to let this member connect the app. The
 * page explains it instead of offering Allow; the server refuses it anyway.
 */
export const isConsentAiClientRefused = (
  clientInfo: { aiClientAccess: "allowed" | "not_allowed" } | null | undefined,
): boolean => clientInfo?.aiClientAccess === "not_allowed";

type ConsentAllowOptions<TSession, TError> = {
  clientInfoLoaded: boolean;
  clientInfoFailed: boolean;
  /** The organization does not let this member connect the app. */
  aiClientRefused: boolean;
  /** The page names the organization the app will work in. */
  organizationKnown: boolean;
  /** Every permission that reaches something in stella is switched off. */
  nothingOn: boolean;
  session: QueryView<TSession, TError>;
};

/**
 * The grant binds to the server's active organization, and the loopback
 * completion carries the organization the page shows. Allow waits for a
 * current session read so both name the same organization.
 */
export const consentAllowBlocked = <TSession, TError>({
  clientInfoLoaded,
  clientInfoFailed,
  aiClientRefused,
  nothingOn,
  organizationKnown,
  session,
}: ConsentAllowOptions<TSession, TError>): "details" | "nothing_on" | null => {
  if (
    clientInfoFailed ||
    !clientInfoLoaded ||
    aiClientRefused ||
    !organizationKnown ||
    queryViewError(session) !== undefined
  ) {
    return "details";
  }
  return nothingOn ? "nothing_on" : null;
};

type ConsentCompletionOptions = {
  accept: boolean;
  redirectUrl: string;
  client: ConsentClientIdentity;
  organizationName: string | null;
};

/**
 * Only the server-verified stella CLI shows the organization on its completion
 * page; another loopback client may hold no scope that reveals it.
 */
const completionOrganizationName = (
  client: ConsentClientIdentity,
  organizationName: string | null,
): string | null =>
  client.type === "verified" && client.brand === "stella_cli"
    ? organizationName
    : null;

/** The verified mobile app resumes in its own UI as soon as the user approves. */
export const consentCompletion = ({
  accept,
  redirectUrl,
  client,
  organizationName,
}: ConsentCompletionOptions):
  | { status: "redirect"; redirectUrl: string }
  | { status: "connected"; redirectUrl: string } => {
  if (
    !accept ||
    (client.type === "verified" && client.brand === "stella_ios")
  ) {
    return { status: "redirect", redirectUrl };
  }
  if (isLoopbackRedirectUri(redirectUrl)) {
    const url = new URL(redirectUrl);
    const shownOrganization = completionOrganizationName(
      client,
      organizationName,
    );
    if (shownOrganization) {
      url.searchParams.set("organization_name", shownOrganization);
    }
    return { status: "redirect", redirectUrl: url.toString() };
  }
  return { status: "connected", redirectUrl };
};
