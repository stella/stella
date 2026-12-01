import { useQuery } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { socialProviderFlags } from "@/components/auth/sign-in-deployment.logic";
import { resolveSignInOptions } from "@/components/auth/sign-in-panel.logic";
import { PendingText } from "@/components/pending-text";
import { authCapabilitiesOptions } from "@/lib/auth-capabilities";
import { queryView } from "@/lib/query-view.logic";

/** The note the leaf route asks the sign-in frame to show, if any. */
export const useAuthFrameNote = () =>
  useRouterState({
    select: ({ matches }) => matches.at(-1)?.staticData.authFrameNote,
  });

/**
 * The professional-use statement, shown wherever this deployment lets a
 * sign-in create an account.
 */
export const AuthFrameNote = () => {
  const t = useTranslations();
  const note = useAuthFrameNote();
  const capabilities = queryView(useQuery(authCapabilitiesOptions));
  if (note === undefined) {
    return null;
  }
  switch (capabilities.type) {
    case "pending":
      return <AuthFrameNotePending />;
    case "items":
      return resolveSignInOptions({
        authCapabilities: capabilities.items,
        socialProviderFlags,
      }).accountCreation === "offered"
        ? t("auth.professionalUseStatement")
        : null;
    case "empty":
    case "error":
      // The sign-in panel beside it reports the capability failure.
      return null;
    default:
      capabilities satisfies never;
      return panic("Unhandled auth capabilities view");
  }
};

export const AuthFrameNotePending = () => (
  <PendingText barClassName="w-80" id="auth.professionalUseStatement" />
);
