import { useTranslations } from "use-intl";

import type { EmailFilingRefusal } from "@stll/api-contract/correspondence";

import type { TranslationKey } from "@/i18n/types";

const REFUSAL_LABELS = {
  malformed_message: "emailViewer.filingInvalid",
  message_too_large: "emailViewer.filingLimit",
  no_sender: "emailViewer.filingNoSender",
  no_matter_access: "emailViewer.filingUnauthorized",
} as const satisfies Record<EmailFilingRefusal, TranslationKey>;

type EmailFilingNoticeProps = {
  refusal: { fieldId: string; reason: EmailFilingRefusal } | null | undefined;
  fieldId: string;
};

export const EmailFilingNotice = ({
  refusal,
  fieldId,
}: EmailFilingNoticeProps) => {
  const t = useTranslations();
  if (refusal?.fieldId !== fieldId) {
    return null;
  }
  return (
    <p
      className="bg-warning/10 text-warning-foreground shrink-0 px-4 py-2 text-sm"
      role="status"
    >
      {t(REFUSAL_LABELS[refusal.reason])}
    </p>
  );
};
