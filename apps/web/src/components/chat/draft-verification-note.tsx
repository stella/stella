import { panic } from "better-result";
import { useTranslations } from "use-intl";

// Type-only: the card sits in the initial bundle, the contract's schemas do not.
import type { DraftVerification } from "@stll/api-contract/chat-draft-verification";
import { AlertTriangleIcon, CheckIcon, InfoIcon } from "@stll/ui/icons";

/**
 * What the automatic check of a draft against the turn's sources says on the
 * draft's card. A failed check is always stated here, whatever the answer
 * says; a check that found points is a quiet line; a passed check is a
 * subtle mark. `not_applicable` shows nothing.
 */
export const DraftVerificationNote = ({
  verification,
}: {
  verification: DraftVerification;
}) => {
  const t = useTranslations();
  switch (verification.status) {
    case "not_applicable":
      return null;
    case "passed":
      return (
        <p
          className="text-muted-foreground flex items-center gap-1 px-3 pb-2 text-xs"
          data-draft-verification={verification.status}
        >
          <CheckIcon aria-hidden="true" className="size-3.5 shrink-0" />
          {t("chat.createDocument.verification.passed")}
        </p>
      );
    case "revised":
      return (
        <p
          className="text-muted-foreground flex items-center gap-1 px-3 pb-2 text-xs"
          data-draft-verification={verification.status}
        >
          <InfoIcon aria-hidden="true" className="size-3.5 shrink-0" />
          {t("chat.createDocument.verification.revised")}
        </p>
      );
    case "needs_user":
      return (
        <p
          className="text-muted-foreground flex items-center gap-1 px-3 pb-2 text-xs"
          data-draft-verification={verification.status}
        >
          <InfoIcon aria-hidden="true" className="size-3.5 shrink-0" />
          {/* A needs_user check holds only findings the user must settle. */}
          {t("chat.createDocument.verification.needsUser", {
            count: verification.findings.length,
          })}
        </p>
      );
    case "failed":
      return (
        <p
          className="text-warning-foreground flex items-center gap-1 px-3 pb-2 text-xs font-medium"
          data-draft-verification={verification.status}
          role="status"
        >
          <AlertTriangleIcon aria-hidden="true" className="size-3.5 shrink-0" />
          {t("chat.createDocument.verification.failed")}
        </p>
      );
    default:
      verification satisfies never;
      return panic(`Unhandled draft verification: ${String(verification)}`);
  }
};
