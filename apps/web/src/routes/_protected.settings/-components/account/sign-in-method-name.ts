import { useTranslations } from "use-intl";
import * as v from "valibot";

import type { AccountSsoIdentity } from "@stll/api-contract/sso";

import {
  socialProviderName,
  socialProviderSchema,
} from "@/components/auth/access-reset.logic";

type LinkedAccount = { id: string; providerId: string };

/**
 * How a linked sign-in method is named wherever the account's methods are
 * listed: an SSO identity by its provider's name (or its organization's),
 * a password, a social provider by its brand. Never a raw provider id where
 * a name is known.
 */
export const useSignInMethodName = () => {
  const t = useTranslations();
  return (
    account: LinkedAccount,
    identities: readonly AccountSsoIdentity[],
  ): string => {
    const identity = identities.find((entry) => entry.accountId === account.id);
    if (identity !== undefined) {
      return (
        identity.displayName ??
        t("settings.account.signInMethods.ssoName", {
          organization: identity.organizationName,
        })
      );
    }
    if (account.providerId === "credential") {
      return t("auth.password");
    }
    const provider = v.safeParse(socialProviderSchema, account.providerId);
    return provider.success
      ? socialProviderName(provider.output)
      : account.providerId;
  };
};
