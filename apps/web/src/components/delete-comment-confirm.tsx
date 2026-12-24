import type { ReactElement } from "react";

import { useTranslations } from "use-intl";

import { DestructiveConfirm } from "@stll/ui/destructive-confirm-dialog";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";

import { describeUserError } from "@/lib/errors/user-toast";

type DeleteCommentConfirmProps = {
  /** Said when the error names no reason of its own. */
  failureFallback: string;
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
export const DeleteCommentConfirm = ({
  failureFallback,
  ...props
}: DeleteCommentConfirmProps) => {
  const t = useTranslations();
  return (
    <DestructiveConfirm
      {...props}
      cancelLabel={t("common.cancel")}
      confirmLabel={t("common.deleteComment")}
      description={t("common.cannotBeUndone")}
      describeFailure={(error) => describeUserError(error, failureFallback)}
      title={t("common.deleteCommentTitle")}
    />
  );
};
