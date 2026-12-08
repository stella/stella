import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";

import { RecoverableErrorStatus } from "@/components/recoverable-error-status";
import type { StatuteDocumentRest } from "@/features/statutes/statute-document";

/**
 * What follows an act's head while the rest of it is read: a quiet note
 * while it loads, and a way to read it again when it fails. Nothing once
 * the whole act is on screen.
 */
export const StatuteDocumentRestStatus = ({
  rest,
}: {
  rest: StatuteDocumentRest;
}) => {
  const t = useTranslations();

  switch (rest.type) {
    case "complete":
      return null;
    case "loading":
      return (
        <p
          aria-live="polite"
          className="text-muted-foreground py-8 text-center text-sm"
          role="status"
        >
          {t("statutes.restLoading")}
        </p>
      );
    case "failed":
      return (
        <RecoverableErrorStatus
          className="flex flex-col items-center gap-2 py-8"
          message={t("statutes.restFailed")}
          messageClassName="text-muted-foreground text-sm"
          actions={
            <Button onClick={rest.retry} size="sm" variant="outline">
              {t("common.retry")}
            </Button>
          }
        />
      );
    default:
      rest satisfies never;
      return panic("Unhandled statute document state");
  }
};
