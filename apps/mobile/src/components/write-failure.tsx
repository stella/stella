import { useState, useTransition } from "react";

import * as WebBrowser from "expo-web-browser";
import { View } from "react-native";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Text } from "@stll/ui/text";

import { accountSecurityPageUrl } from "@/connection/account-page";
import { useSession } from "@/connection/session-provider";
import { needsConsent } from "@/state/api-request";
import type { ApiError } from "@/state/api-request";
import { needsTwoFactorSetup } from "@/state/two-factor-required";

/**
 * Why a change did not save: a scope the sign-in never granted, or anything
 * else, with the server's own explanation when it gave one.
 */
export type WriteFailure =
  | { readonly kind: "consent" }
  | { readonly kind: "twoFactor" }
  | { readonly kind: "failed"; readonly detail: string | undefined };

export const writeFailure = (error: ApiError): WriteFailure => {
  if (needsConsent(error)) {
    return { kind: "consent" };
  }
  if (needsTwoFactorSetup(error)) {
    return { kind: "twoFactor" };
  }
  return {
    kind: "failed",
    detail: error._tag === "ApiRequestError" ? error.detail : undefined,
  };
};

/**
 * What a sheet says when a change did not save. A sign-in from before the
 * app asked to make changes lacks the permission, so it offers to sign in
 * again, which asks for it; anything else says what failed.
 */
export const WriteFailureNotice = ({
  failure,
  message,
}: {
  failure: WriteFailure | null;
  /** What did not save, said when the cause is not a missing permission. */
  message: string;
}) => {
  const t = useTranslations("writes");
  const loads = useTranslations("loads");
  const settings = useTranslations("settings");
  const { signOut, state } = useSession();
  const [leaving, startLeaving] = useTransition();
  const [signOutFailed, setSignOutFailed] = useState(false);

  if (failure === null) {
    return null;
  }
  if (failure.kind === "twoFactor") {
    const issuer =
      state.status === "signed-in"
        ? (state.source.session()?.issuer ?? null)
        : null;
    return (
      <View className="gap-3">
        <Text variant="caption">{loads("twoFactor")}</Text>
        {issuer === null ? null : (
          <Button
            onPress={() => {
              void WebBrowser.openBrowserAsync(accountSecurityPageUrl(issuer));
            }}
            variant="outline"
          >
            {loads("twoFactorSetUp")}
          </Button>
        )}
      </View>
    );
  }
  if (failure.kind === "failed") {
    return (
      <View className="gap-1">
        <Text variant="error">{message}</Text>
        {failure.detail === undefined ? null : (
          // The server's own words, which it writes in English.
          <Text variant="caption">{failure.detail}</Text>
        )}
      </View>
    );
  }
  return (
    <View className="gap-3">
      <Text variant="caption">{t("consentNeeded")}</Text>
      <Button
        disabled={leaving}
        loading={leaving}
        onPress={() => {
          startLeaving(async () => {
            const outcome = await signOut();
            setSignOutFailed(outcome.isErr());
          });
        }}
        variant="outline"
      >
        {t("signInAgain")}
      </Button>
      {signOutFailed ? (
        <Text variant="caption">{settings("signOutFailed")}</Text>
      ) : null}
    </View>
  );
};
