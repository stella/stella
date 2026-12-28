import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { ReviewOutOfDateNotice } from "@stll/ui/review-out-of-date-notice";

import type { TranslationKey } from "@/i18n/types";
import { detached } from "@/lib/detached";

import type { KeptDocumentReason } from "./folio-collaboration-lifecycle";
import type { DocxSessionLeave } from "./use-docx-session-leave";

/** The latest text has no confirmed copy yet. */
export const UnconfirmedDocumentNotice = ({
  retry,
}: {
  retry: () => Promise<void>;
}) => {
  const t = useTranslations();
  return (
    <div role="status" className="@container/notice shrink-0 px-3 pt-3">
      <ReviewOutOfDateNotice
        tone="muted"
        reasons={[
          { id: "onScreen", label: t("folio.unsavedCopyNotKeptDescription") },
        ]}
        actionLabel={t("common.tryAgain")}
        onAction={() => detached(retry(), "docx.retry-checkpoint")}
      />
    </div>
  );
};

const WHAT_HAPPENED = {
  newerVersion: "folio.unsentNewerVersion",
  stopped: "folio.unsentStopped",
} as const satisfies Record<KeptDocumentReason, TranslationKey>;

type KeptDocumentNoticeProps = NonNullable<DocxSessionLeave["keptDocument"]>;

/** Above a document that is kept on screen for the text it alone holds. */
export const KeptDocumentNotice = ({
  isDownloading,
  isOpening,
  onDownload,
  onOpenCurrentVersion,
  reason,
}: KeptDocumentNoticeProps) => {
  const t = useTranslations();
  return (
    <div aria-live="polite" className="shrink-0 px-3 pt-3" role="status">
      <ReviewOutOfDateNotice
        actionLabel={t("folio.openCurrentVersion")}
        actionPending={isOpening}
        onAction={() => {
          detached(onOpenCurrentVersion(), "kept-document.open-current");
        }}
        reasons={[
          {
            id: reason,
            label: t(WHAT_HAPPENED[reason]),
          },
          { id: "keepCopy", label: t("folio.unsentKeepCopy") },
        ]}
        secondaryAction={
          <Button
            loading={isDownloading}
            onClick={() => {
              detached(onDownload(), "kept-document.download");
            }}
            size="xs"
            variant="outline"
          >
            {t("common.downloadCopy")}
          </Button>
        }
      />
    </div>
  );
};
