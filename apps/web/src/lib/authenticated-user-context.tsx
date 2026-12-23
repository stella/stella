import { createContext, use } from "react";
import type { PropsWithChildren } from "react";

import { useRequiredRouteProvider } from "@/components/route-provider-scope/route-provider-scope";
import { PROVIDER_SCOPE } from "@/routes/-app-frame-scope";

export type AuthenticatedUser = {
  activeOrganizationId: string;
  email: string;
  id: string;
  image: string | null | undefined;
  name: string | undefined;
  preferredName: string | null | undefined;
  timezoneId: string;
  readerAnswerLanguage?: string | null | undefined;
  wordEditShortcut: string | null | undefined;
};

const AuthenticatedUserContext = createContext<AuthenticatedUser | null>(null);

/**
 * `null` is a viewer who is not a member, or not known to be one yet. A page
 * that both reach keeps this provider mounted and changes its value: adding
 * the provider once the session is read would replace everything below it.
 */
export const AuthenticatedUserProvider = ({
  children,
  user,
}: PropsWithChildren<{ user: AuthenticatedUser | null }>) => (
  <AuthenticatedUserContext value={user}>{children}</AuthenticatedUserContext>
);

export const useAuthenticatedUser = (): AuthenticatedUser =>
  useRequiredRouteProvider({
    context: AuthenticatedUserContext,
    scope: PROVIDER_SCOPE.auth,
    missingMessage:
      "useAuthenticatedUser must be used within AuthenticatedUserProvider.",
  });

/**
 * Like useAuthenticatedUser, but returns null without a member.
 * For account-bound garnish on surfaces that anonymous visitors can
 * reach (public law pages, pre-signup AI features): render without the
 * account data instead of requiring the provider.
 */
export const useMaybeAuthenticatedUser = (): AuthenticatedUser | null =>
  use(AuthenticatedUserContext);
