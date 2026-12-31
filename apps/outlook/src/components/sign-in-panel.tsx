import type { ReactNode } from "react";

import { useLocale } from "use-intl";

import { publicSiteUrl } from "@stll/api-contract/public-site";
import { SetupArrival } from "@stll/ui/setup-arrival";
import { SetupCover } from "@stll/ui/setup-cover";
import { StellaWordmark } from "@stll/ui/stella-wordmark";
import { Text } from "@stll/ui/text";

import type { Translate } from "@/components/panel";
import type { SignInState } from "@/hooks/use-outlook-auth";
import type { TranslationKey } from "@/i18n/types";
import type { SignInFailure } from "@/lib/oauth/errors";

/**
 * The web auth layout's backdrop: the page background, then the sky of the
 * local time of day toward the foot (`data-sky`, set in main.tsx).
 */
const AUTH_BACKDROP =
  "linear-gradient(to bottom, var(--background) 40%, var(--auth-gradient-end))";

/** Who writes about the made-up matter every stella setup shows. */
const SAMPLE_SENDER = "Eva Svobodová";

type SignInPanelProps = {
  onSignIn: () => void;
  signInState: SignInState;
  /** This Outlook cannot open the sign-in dialog; known before the click. */
  signInUnsupported: boolean;
  t: Translate;
};

const FAILURE_MESSAGE = {
  cancelled: "signInCancelled",
  denied: "signInDenied",
  malformed: "signInFailedDescription",
  mismatched: "signInFailedDescription",
  "outside-office": "signInOutsideOutlook",
  token: "signInFailedDescription",
  unavailable: "signInFailedDescription",
  unsupported: "dialogOriginUnsupported",
} as const satisfies Record<SignInFailure, TranslationKey>;

const signInMessage = ({
  signInState,
  signInUnsupported,
}: Pick<SignInPanelProps, "signInState" | "signInUnsupported">):
  (typeof FAILURE_MESSAGE)[SignInFailure] | null => {
  if (signInUnsupported) {
    return FAILURE_MESSAGE.unsupported;
  }
  return signInState.type === "error"
    ? FAILURE_MESSAGE[signInState.failure]
    : null;
};

/**
 * Signed out: what the add-in does with an email, what that saves, and the
 * one action that starts it, on the cover every narrow stella surface opens
 * with (the phone's sign-in is the same, `apps/mobile/src/app/sign-in.tsx`).
 */
export const SignInPanel = ({
  onSignIn,
  signInState,
  signInUnsupported,
  t,
}: SignInPanelProps) => {
  const locale = useLocale();
  const message = signInMessage({ signInState, signInUnsupported });
  return (
    <SetupCover
      backdrop={
        <div className="size-full" style={{ background: AUTH_BACKDROP }} />
      }
      header={
        <StellaWordmark
          locale={locale}
          aria-label="stella"
          className="text-foreground h-6 w-auto"
          role="img"
        />
      }
      notice={
        message === null ? null : (
          <Text aria-live="polite" role="alert" variant="error">
            {t(message)}
          </Text>
        )
      }
      picture={
        <SetupArrival
          done={t("filedWithAttachments")}
          item={{
            detail: SAMPLE_SENDER,
            kind: "email",
            title: t("sampleEmail"),
          }}
          matter={t("sampleMatter")}
        />
      }
      primary={{
        busy: signInState.type === "signing-in",
        label: t("signInCta"),
        onAct: onSignIn,
        waitingFor: signInUnsupported
          ? t("dialogOriginUnsupported")
          : undefined,
      }}
      reason={t("signInReason")}
      title={t("signInTitle")}
    >
      <Text variant="meta">
        {t.rich("signInTerms", {
          terms: (chunks: ReactNode) => (
            <a
              className="hover:text-foreground underline"
              href={publicSiteUrl("terms")}
              rel="noreferrer"
              target="_blank"
            >
              {chunks}
            </a>
          ),
        })}
      </Text>
    </SetupCover>
  );
};
