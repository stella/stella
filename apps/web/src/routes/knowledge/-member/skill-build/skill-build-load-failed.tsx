import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { cn } from "@stll/ui/utils";

import { RecoverableErrorStatus } from "@/components/recoverable-error-status";

type SkillBuildLoadFailedProps = {
  className?: string | undefined;
  onRetry: () => void;
};

/** A part of the page that could not be read, with the way to read it again. */
export const SkillBuildLoadFailed = ({
  className,
  onRetry,
}: SkillBuildLoadFailedProps) => {
  const t = useTranslations();
  return (
    <RecoverableErrorStatus
      actions={
        <Button onClick={onRetry} size="sm" variant="outline">
          {t("common.tryAgain")}
        </Button>
      }
      className={cn("flex flex-wrap items-center gap-3", className)}
      message={t("common.loadFailed")}
      messageClassName="text-muted-foreground text-sm"
    />
  );
};
