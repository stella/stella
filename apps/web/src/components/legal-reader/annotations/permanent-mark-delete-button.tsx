import type { ComponentProps } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";

import { DeleteCommentConfirm } from "@/components/delete-comment-confirm";
import type { ReaderAnnotation } from "@/components/legal-reader/annotations/reader-annotations-query";
import { detachedUserAction } from "@/lib/errors/user-toast";

type PermanentMarkDeleteButtonProps = Pick<
  ComponentProps<typeof Button>,
  "aria-label" | "children" | "className" | "size" | "variant"
> & {
  mark: { id: string; kind: ReaderAnnotation["kind"] };
  onDelete: (id: string) => Promise<unknown>;
};

/**
 * Deletes a mark where no undo brings it back. A highlight is made again with
 * one selection; a comment's words are not, so those ask first.
 */
export const PermanentMarkDeleteButton = ({
  mark,
  onDelete,
  ...button
}: PermanentMarkDeleteButtonProps) => {
  const t = useTranslations();
  if (mark.kind === "highlight") {
    return (
      <Button
        {...button}
        onClick={() => {
          detachedUserAction(onDelete(mark.id), {
            context: "legal-reader.permanent-mark-delete",
            failureMessage: t("errors.actionFailed"),
          });
        }}
      />
    );
  }
  return (
    <DeleteCommentConfirm
      failureFallback={t("errors.actionFailed")}
      onConfirm={async () => {
        await onDelete(mark.id);
        return "done";
      }}
      trigger={<Button {...button} />}
    />
  );
};
