import { useState } from "react";

import { useTranslations } from "use-intl";

import { AlertTriangleIcon } from "@stll/ui/icons";
import { SetupHeading } from "@stll/ui/setup-frame";
import { SetupFooter } from "@stll/ui/setup-screen";

import { InviteAddressField } from "@/components/organization/invite-address-field";
import {
  inviteDraft,
  takeInviteText,
} from "@/lib/organization/invite-addresses.logic";

const getDomain = (email: string) => email.split("@")[1]?.toLowerCase() ?? "";

type InviteStepProps = {
  emails: readonly string[];
  isSubmitting: boolean;
  onBack: () => void;
  onEmailsChange: (emails: string[]) => void;
  onNext: (emails: string[]) => void;
  userEmail: string;
};

/** Who else works in the team. With nobody to invite yet, its one way on is
 *  Skip. */
export const InviteStep = ({
  emails,
  isSubmitting,
  onBack,
  onEmailsChange,
  onNext,
  userEmail,
}: InviteStepProps) => {
  const userDomain = getDomain(userEmail);
  const t = useTranslations();
  const [draft, setDraft] = useState(() => inviteDraft(emails));
  const isExternal = (email: string) =>
    userDomain.length > 0 && getDomain(email) !== userDomain;

  const hasNobody = draft.addresses.length === 0 && draft.text.trim() === "";

  /** An address typed but not yet added counts; one that is not an address
   *  keeps the step open and says so. */
  const advance = () => {
    const taken = takeInviteText(draft, draft.text);
    setDraft(taken);
    onEmailsChange([...taken.addresses]);
    if (taken.invalid.length === 0) {
      onNext([...taken.addresses]);
    }
  };

  return (
    <>
      <SetupHeading
        reason={t("onboarding.inviteSubtitle")}
        title={t("onboarding.inviteTitle")}
      />

      <div className="mt-8 flex flex-col gap-3">
        <InviteAddressField
          aria-label={t("common.email")}
          disabled={isSubmitting}
          draft={draft}
          noteOf={(email) =>
            isExternal(email)
              ? t("organization.invitations.external")
              : undefined
          }
          onDraftChange={(next) => {
            setDraft(next);
            onEmailsChange([...next.addresses]);
          }}
        />
        {draft.addresses.some(isExternal) && (
          <p className="text-warning text-xs">
            <AlertTriangleIcon className="me-1 inline size-3" />
            {t("onboarding.inviteExternal")}
          </p>
        )}
      </div>

      <SetupFooter
        back={{
          label: t("common.back"),
          onAct: onBack,
          waitingFor: isSubmitting ? t("common.sending") : undefined,
        }}
        primary={
          hasNobody
            ? {
                busy: isSubmitting,
                label: t("common.skip"),
                onAct: advance,
                skips: true,
              }
            : {
                busy: isSubmitting,
                label: t("onboarding.continue"),
                onAct: advance,
              }
        }
      />
    </>
  );
};
