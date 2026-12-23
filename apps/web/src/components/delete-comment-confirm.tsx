import type { ReactElement } from "react";

import { useTranslations } from "use-intl";

import { DestructiveConfirm } from "@stll/ui/destructive-confirm-dialog";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";

type DeleteCommentConfirmProps = {
  onConfirm: () => Promise<DestructiveConfirmOutcome>;
} & (
  | { trigger: ReactElement; open?: undefined; onOpenChange?: undefined }
  | {
      trigger?: undefined;
      open: boolean;
      onOpenChange: (open: boolean) => void;
    }
);

/** Asks before a comment's words are deleted where no undo brings them back. */
export const DeleteCommentConfirm = (props: DeleteCommentConfirmProps) => {
  const t = useTranslations();
  return (
    <DestructiveConfirm
      {...props}
      cancelLabel={t("common.cancel")}
      confirmLabel={t("common.deleteComment")}
      description={t("common.cannotBeUndone")}
      failureMessage={t("errors.actionFailed")}
      title={t("common.deleteCommentTitle")}
    />
  );
};
