import { useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { ORGANIZATION_SIGN_IN_REQUIRED_CODE } from "@stll/api-contract/sso-entry";
import { SetupHeading } from "@stll/ui/setup-frame";
import { SetupFooter } from "@stll/ui/setup-screen";
import type { SetupAction } from "@stll/ui/setup-screen";

import { useSignOut } from "@/hooks/use-sign-out";
import { detached } from "@/lib/detached";
import { openAnotherSignIn } from "@/lib/errors/session-expired";

import { INVITATION_REFUSALS } from "./-invitation-view.logic";
import type { InvitationRefusalCode } from "./-invitation-view.logic";

const useGoToMatters = (): SetupAction => {
  const t = useTranslations();
  const navigate = useNavigate();
  return {
    label: t("navigation.goToMatters"),
    onAct: () => {
      detached(
        navigate({ to: "/workspaces", replace: true }),
        "invitation.go-to-matters",
      );
    },
  };
};

/** The invitation is there, for another way of signing in. */
export const InvitationRefusal = ({
  code,
  email,
}: {
  code: InvitationRefusalCode;
  email: string;
}) => {
  const t = useTranslations();
  const { isPending, mutate: signOut } = useSignOut();
  const goToMatters = useGoToMatters();
  const { nextStep, title } = INVITATION_REFUSALS[code];
  if (code === ORGANIZATION_SIGN_IN_REQUIRED_CODE) {
    return (
      <>
        <SetupHeading
          reason={t("session.sso.invitation")}
          title={t("session.sso.different")}
        />
        <SetupFooter
          primary={{
            label: t("auth.sso.signInAnotherWay"),
            onAct: () =>
              openAnotherSignIn(
                window.location.pathname + window.location.search,
              ),
          }}
          secondary={goToMatters}
        />
      </>
    );
  }
  return (
    <>
      <SetupHeading reason={t(nextStep, { email })} title={t(title)} />
      <SetupFooter
        primary={{
          busy: isPending,
          label: t("common.signOut"),
          onAct: () => signOut(),
        }}
        secondary={goToMatters}
      />
    </>
  );
};

/** Nothing is left to answer: it was declined, used or has expired. */
export const InvitationClosed = ({
  because,
}: {
  because: "declined" | "missing";
}) => {
  const t = useTranslations();
  const goToMatters = useGoToMatters();
  return (
    <>
      <SetupHeading
        reason={
          because === "declined"
            ? t("auth.invitation.declinedDescription")
            : t("auth.invitation.closedReason")
        }
        title={
          because === "declined"
            ? t("auth.invitation.declined")
            : t("auth.invitation.closedTitle")
        }
      />
      <SetupFooter primary={goToMatters} />
    </>
  );
};
