import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Skeleton } from "@stll/ui/skeleton";

import { RecoverableErrorStatus } from "@/components/recoverable-error-status";

const LINE_KEYS = ["a", "b", "c", "d", "e", "f", "g", "h"];

/** The Studio while its template or its document loads: a page where the
 *  document will stand. */
export const TemplateDocumentPending = () => {
  const t = useTranslations();
  return (
    <div
      aria-busy="true"
      className="flex h-full min-h-0 flex-1 justify-center overflow-hidden p-6 max-sm:p-3"
      role="status"
    >
      <span className="sr-only">{t("common.loading")}</span>
      <div
        aria-hidden="true"
        className="bg-background ring-border flex w-full max-w-3xl flex-col gap-4 p-16 shadow-xs/5 ring-1 max-sm:p-6"
      >
        <Skeleton className="mb-6 h-7 w-1/2 self-center" />
        {LINE_KEYS.map((key) => (
          <Skeleton className="h-4 w-full" key={key} />
        ))}
        <Skeleton className="h-4 w-2/3" />
      </div>
    </div>
  );
};

/** The Studio when its template or its document could not be read. */
export const TemplateReadFailed = ({
  onRetry,
  retrying,
}: {
  onRetry: () => void;
  retrying: boolean;
}) => {
  const t = useTranslations();
  return (
    <RecoverableErrorStatus
      actions={
        <Button
          disabled={retrying}
          disabledReason={t("common.retrying")}
          onClick={onRetry}
          size="sm"
          variant="outline"
        >
          {t("common.retry")}
        </Button>
      }
      className="flex h-full flex-1 flex-col items-center justify-center gap-3 p-8 text-center"
      message={t("templates.templateLoadFailed")}
      messageClassName="text-sm"
    />
  );
};
