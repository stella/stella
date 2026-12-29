import { useTranslations } from "use-intl";

import { CheckIcon } from "@stll/ui/icons";
import { TruncatedText } from "@stll/ui/truncated-text";

export const SignedInLine = () => {
  const t = useTranslations("agentSubscriptions");
  return (
    <span className="text-muted-foreground inline-flex h-8 min-w-17 items-center justify-center gap-1.5 text-sm font-medium whitespace-nowrap">
      <CheckIcon
        aria-hidden="true"
        className="text-success-foreground size-4"
        strokeWidth={2}
      />
      {t("signedIn")}
    </span>
  );
};

export const AccountEmail = ({ email }: { email: string | null }) =>
  email ? <TruncatedText tooltip={email}>{email}</TruncatedText> : null;
