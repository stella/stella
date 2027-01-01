import { useState } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { XIcon } from "@stll/ui/icons";
import { cn } from "@stll/ui/utils";

import { useLockedEditAttemptStore } from "@/components/inspector/locked-edit-attempt";
import { useOlderVersion } from "@/components/inspector/shown-version";
import type { ShownFile } from "@/components/inspector/shown-version";
import { useShowVersionFile } from "@/components/inspector/use-show-version-file";
import { TOOLBAR_ROW_HEIGHT } from "@/lib/consts";
import { detached } from "@/lib/detached";

type OlderVersionNoticeProps = ShownFile & {
  filePropertyId: string | undefined;
};

const ACTION_CLASS = "shrink-0 pointer-coarse:min-h-11";

const ReadAgainButton = ({ retry }: { retry: () => Promise<unknown> }) => {
  const t = useTranslations();
  const [isReading, setIsReading] = useState(false);
  const readAgain = async () => {
    setIsReading(true);
    await retry();
    setIsReading(false);
  };
  return (
    <Button
      className={ACTION_CLASS}
      loading={isReading}
      onClick={() => detached(readAgain(), "older-version-notice.read-again")}
      size="xs"
      variant="outline"
    >
      {t("common.tryAgain")}
    </Button>
  );
};

/** One line above a document that is not the current version. Another file on
 * screen starts with its line open. */
export const OlderVersionNotice = (props: OlderVersionNoticeProps) => (
  <FileVersionNotice key={props.fieldId} {...props} />
);

type ClosedLine = {
  type: NonNullable<ReturnType<typeof useOlderVersion>>["type"];
  attempts: number;
};

const FileVersionNotice = (props: OlderVersionNoticeProps) => {
  const t = useTranslations();
  const line = useOlderVersion(props);
  const showVersionFile = useShowVersionFile(props);
  const { fieldId } = props;
  const attempts = useLockedEditAttemptStore(
    (state) => state.attempts[fieldId] ?? 0,
  );
  // Closed until the next attempt to edit this file, or until the line says
  // something else.
  const [closed, setClosed] = useState<ClosedLine | null>(null);
  if (
    line === null ||
    (closed?.type === line.type && closed.attempts === attempts)
  ) {
    return null;
  }
  const action =
    line.type === "older"
      ? line.action
      : { type: "retry" as const, retry: line.retry };
  return (
    // oxlint-disable-next-line decision-bar-owns-choices/decision-bar-owns-choices -- one action and an X that only closes the line: no decision, and the X stays last
    <div
      className={cn(
        "bg-background text-foreground flex shrink-0 items-center justify-between gap-3 border-b px-3 text-sm pointer-coarse:h-auto pointer-coarse:py-1",
        TOOLBAR_ROW_HEIGHT,
      )}
      role="status"
    >
      <span className="min-w-0 flex-1 leading-tight text-pretty">
        {line.type === "older"
          ? t("fileDetail.olderVersionShown", {
              version: line.versionNumber,
              currentVersion: line.currentVersionNumber,
            })
          : t("fileDetail.versionUnknown")}
      </span>
      {action.type === "open" && (
        <Button
          className={ACTION_CLASS}
          onClick={() =>
            detached(
              showVersionFile(action.file),
              "older-version-notice.open-current",
            )
          }
          size="xs"
          variant="outline"
        >
          {t("fileDetail.openCurrent")}
        </Button>
      )}
      {action.type === "retry" && <ReadAgainButton retry={action.retry} />}
      <Button
        aria-label={t("common.close")}
        className="-ms-2 shrink-0 pointer-coarse:-me-2 pointer-coarse:size-11"
        onClick={() => setClosed({ type: line.type, attempts })}
        size="icon-xs"
        variant="ghost"
      >
        <XIcon />
      </Button>
    </div>
  );
};
