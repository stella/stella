import { useQuery } from "@tanstack/react-query";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { accountSignInMethods } from "@stll/auth-model";
import { Button } from "@stll/ui/button";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { authCapabilitiesOptions } from "@/lib/auth-capabilities";
import { queryView } from "@/lib/query-view.logic";

import { socialProviderName } from "./access-reset.logic";
import { socialProviderFlags } from "./sign-in-deployment.logic";

type NoticeProps =
  | {
      organization: string;
      purpose: "open" | "connect" | "created" | "limited";
    }
  | { purpose: "account"; app: string; signIn: () => void };

export const OrganizationSignInNotice = (props: NoticeProps) => {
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
      case "google":
      case "apple":
      case "microsoft":
        return t("session.sso.providerMethod", {
          provider: socialProviderName(option),
        });
      default:
        option satisfies never;
        return panic("Unknown account sign-in method");
    }
  };
  const method = methodName();
  if (props.purpose === "account") {
    return method === null ? (
      <p>{t("session.sso.accountRequired")}</p>
    ) : (
      <>
        <p>
          {t("session.sso.accountApp", {
            app: `\u2068${props.app}\u2069`,
            method,
          })}
        </p>
        <Button onClick={props.signIn}>{t("auth.sso.signInAnotherWay")}</Button>
      </>
    );
  }
  const { organization, purpose } = props;
  const name = { organization: `\u2068${organization}\u2069` };
  if (purpose === "created") {
    return (
      <div className="text-muted-foreground text-sm" role="status">
        <p>{t("session.sso.created", name)}</p>
        {method !== null && (
          <p>{t("session.sso.openCreated", { ...name, method })}</p>
        )}
      </div>
    );
  }
  if (purpose === "connect" || purpose === "limited") {
    return (
      <p className="text-muted-foreground text-sm">
        {method === null || purpose === "limited"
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
