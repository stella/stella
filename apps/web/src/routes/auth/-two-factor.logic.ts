import type { SocialProvider } from "@/components/auth/access-reset.logic";
import {
  getOauthHashFragment,
  getSignedOauthQuery,
} from "@/lib/oauth-provider";

/**
 * Where a second step that cannot be finished starts again: the step this
 * sign-in began on, with the app connection or account link it was for.
 */
export const signInAgainTarget = ({
  hash,
  linkProvider,
  redirectTo,
  searchStr,
}: {
  hash: string;
  linkProvider: SocialProvider | undefined;
  redirectTo: string;
  searchStr: string;
}) => {
  if (linkProvider) {
    return {
      to: "/auth/error",
      search: { error: "account_not_linked", linkProvider, redirectTo },
      replace: true,
    } as const;
  }
  const signedQuery = getSignedOauthQuery({ hash, searchStr });
  return signedQuery
    ? ({
        to: "/auth",
        hash: getOauthHashFragment(signedQuery),
        replace: true,
      } as const)
    : ({ to: "/auth", search: { redirectTo }, replace: true } as const);
};
