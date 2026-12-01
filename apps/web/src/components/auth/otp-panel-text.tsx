import type { ReactNode } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import type { SignInCodeFailureReason } from "@stll/api-contract/email-delivery";
import { BidiText } from "@stll/ui/bidi-text";

import { emailDomain } from "./email-delivery.logic";

export const renderEmail = (chunks: ReactNode) => (
  <BidiText direction="ltr">{chunks}</BidiText>
);

/** The address on a line of its own, under the sentence that names it. */
const renderEmailOnOwnLine = (chunks: ReactNode) => (
  <BidiText className="block" direction="ltr">
    {chunks}
  </BidiText>
);

export const OTPEmailText = ({
  address = "inline",
  email,
  id,
}: {
  /** `own-line`: the address breaks onto a line of its own. */
  address?: "inline" | "own-line";
  email: string;
  id: "auth.weSentCodeTo" | "auth.resendCode" | "auth.enterPasswordFor";
}) => {
  const t = useTranslations();
  return (
    <>
      {t.rich(id, {
        email: address === "own-line" ? renderEmailOnOwnLine : renderEmail,
        emailAddress: email,
      })}
    </>
  );
};

/** Why this request's code mail bounced, and what to do about it. */
export const EmailDeliveryFailureText = ({
  email,
  reason,
}: {
  email: string;
  reason: SignInCodeFailureReason;
}) => {
  const t = useTranslations();
  const values = { email: renderEmail, emailAddress: email };
  switch (reason) {
    case "tls_required":
      return (
        <>
          {t.rich("auth.emailDelivery.tlsRequired", {
            domain: renderEmail,
            domainName: emailDomain(email),
          })}
        </>
      );
    case "mailbox_missing":
      return <>{t.rich("auth.emailDelivery.mailboxMissing", values)}</>;
    case "mailbox_unavailable":
      return <>{t.rich("auth.emailDelivery.mailboxUnavailable", values)}</>;
    case "other":
      return <>{t.rich("auth.emailDelivery.other", values)}</>;
    default:
      reason satisfies never;
      return panic(`Unhandled email delivery failure: ${String(reason)}`);
  }
};
