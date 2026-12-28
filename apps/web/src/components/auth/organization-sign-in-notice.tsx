import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { accountSignInMethods } from "@stll/auth-model";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { authCapabilitiesOptions } from "@/lib/auth-capabilities";
import { queryView } from "@/lib/query-view.logic";

import { socialProviderName } from "./access-reset.logic";
import { socialProviderFlags } from "./sign-in-deployment.logic";

export const OrganizationSignInNotice = ({
  organization,
  purpose,
}: {
  organization: string;
  purpose: "open" | "connect";
}) => {
  const t = useTranslations();
  const capabilities = queryView(useQuery(authCapabilitiesOptions));
  if (capabilities.type !== "items") {
    return <QueryViewFeedback view={capabilities} />;
  }
  const { emailOtp, localPassword, social } = capabilities.items;
  const option = accountSignInMethods({
    emailOtp,
    password: localPassword,
    socialProviders: {
      google: social.google && socialProviderFlags.google,
      microsoft: social.microsoft && socialProviderFlags.microsoft,
      apple: social.apple && socialProviderFlags.apple,
    },
  }).at(0);
  const methodName = () => {
    switch (option) {
      case undefined:
        return null;
      case "email-code":
        return t("session.sso.emailMethod");
      case "password":
        return t("session.sso.passwordMethod");
      default:
        return t("session.sso.providerMethod", {
          provider: socialProviderName(option),
        });
    }
  };
  const method = methodName();
  const name = { organization: `\u2068${organization}\u2069` };
  if (purpose === "connect") {
    return (
      <p className="text-muted-foreground text-sm">
        {method === null
          ? t("session.sso.appOnly", name)
          : t("session.sso.appAccess", { ...name, method })}
      </p>
    );
  }
  return (
    <div className="text-muted-foreground px-2 py-1 text-sm whitespace-normal">
      <p>{t("session.sso.onlyOpen", name)}</p>
      <p>
        {method === null
          ? t("session.sso.throughAnother")
          : t("session.sso.openAnother", { method })}
      </p>
    </div>
  );
};
