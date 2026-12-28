import type { ComponentProps } from "react";
import { useState } from "react";

import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Form } from "@stll/ui/form";
import { AddCommentIcon } from "@stll/ui/icons";
import { ReviewCommentNote } from "@stll/ui/review-comment-card";
import { Textarea } from "@stll/ui/textarea";

import {
  BlockingFields,
  useBlockingSubmission,
} from "@/components/blocking-form";
import { EditConflict } from "@/components/edit-conflict";
import type { ComposerMarginItem } from "@/components/legal-reader/margin-notes";
import {
  type NotePlacement,
  notePlacementPresentation,
} from "@/components/legal-reader/margin-notes.logic";
import { UserIdentity } from "@/components/user-avatar";
import { AnnotationVisibilityToggle } from "@/features/case-law/components/case-viewer/analysis/annotation-visibility-toggle";

export const SelectionCommentAction = ({
  onClick,
}: {
  onClick: () => void;
}) => {
  const t = useTranslations();
  return (
    <Button onClick={onClick} size="sm" variant="ghost">
      <AddCommentIcon className="size-3.5" />
      {t("folio.comment")}
    </Button>
  );
};

/** What the composer opens with: a blank comment, or one being edited. */
type ComposerDraft =
  | { type: "new" }
  | {
      type: "edit";
      changed?: boolean;
      body: string;
      visibility: "private" | "shared";
      /** Emptied words do not save; the author removes the comment instead. */
      onDelete: () => void;
    };

export type CommentWrite = Promise<Result<void, unknown>>;

export const useCommentSubmission = ({
  body,
  save,
  onClose,
  busy,
}: {
  body: string;
  save: (trimmed: string) => CommentWrite;
  onClose: () => void;
  busy?: boolean;
}) =>
  useBlockingSubmission({
    busy,
    validate: () => body.trim() !== "",
    onSubmit: async () => {
      const outcome = await save(body.trim());
      if (Result.isOk(outcome)) {
        onClose();
      }
    },
  });

const NEW_COMMENT_DRAFT = { type: "new" } as const satisfies ComposerDraft;

/**
 * The comment being written, in the margin beside its paragraph so the text
 * stays uncovered. Enter (with or without Cmd or Ctrl) sends, Shift+Enter
 * breaks a line, Escape cancels.
 */
export const SelectionCommentComposer = ({
  draft = NEW_COMMENT_DRAFT,
  item,
  placement,
}: {
  draft?: ComposerDraft;
  item:
    | ComposerMarginItem
    | {
        targetType: "skill";
        onClose: () => void;
        onSubmit: (body: string) => CommentWrite;
      };
  placement: NotePlacement;
}) => {
  const t = useTranslations();
  const position = notePlacementPresentation(placement);
  const [body, setBody] = useState(draft.type === "edit" ? draft.body : "");
  const [visibility, setVisibility] = useState<"private" | "shared">(
    draft.type === "edit" ? draft.visibility : "private",
  );
  const conflict = draft.type === "edit" && draft.changed;
  const empty = body.trim() === "";
  const words =
    item.targetType === "skill"
      ? {
          label: t("common.note"),
          placeholder: t("skillHistory.notePlaceholder"),
        }
      : {
          label: t("folio.comment"),
          placeholder: t("legalReader.annotations.commentPlaceholder"),
        };
  const submission = useCommentSubmission({
    body,
    save: async (trimmed) =>
      item.targetType === "skill"
        ? item.onSubmit(trimmed)
        : item.onSubmit(
            trimmed,
            conflict && draft.type === "edit" ? draft.visibility : visibility,
          ),
    onClose: item.onClose,
  });

  return (
    <div className={position.className} style={position.style}>
      <Form
        layout="sections"
        onSubmit={
          conflict ? (event) => event.preventDefault() : submission.submit
        }
      >
        <BlockingFields pending={submission.pending}>
          <div
            className="flex flex-col gap-1.5 border-s-[3px] py-1 ps-2.5 pe-2"
            style={{ borderInlineStartColor: "var(--option-sky)" }}
          >
            <Textarea
              aria-label={words.label}
              autoFocus
              className="min-h-14"
              size="sm"
              onChange={(event) => setBody(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) {
                  return;
                }
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  if (!submission.pending && !conflict) {
                    item.onClose();
                  }
                  return;
                }
                if (event.key === "Enter" && !event.shiftKey) {
                  if (conflict) {
                    event.preventDefault();
                    return;
                  }
                  submission.submit(event);
                }
              }}
              placeholder={words.placeholder}
              value={body}
            />
            <div className="flex items-center justify-between gap-1">
              {item.targetType !== "skill" && !conflict && (
                <AnnotationVisibilityToggle
                  targetType={item.targetType}
                  visibility={visibility}
                  onToggle={() =>
                    setVisibility(
                      visibility === "private" ? "shared" : "private",
                    )
                  }
                />
              )}
              {!conflict && (
                <div className="ms-auto flex items-center gap-1">
                  <Button
                    onClick={item.onClose}
                    size="xs"
                    type="button"
                    variant="ghost"
                  >
                    {t("common.cancel")}
                  </Button>
                  {/* An edit emptied of text deletes the comment; otherwise it saves. */}
                  <Button
                    enterSends={!empty}
                    size="xs"
                    {...(draft.type === "edit" && empty
                      ? ({
                          onClick: draft.onDelete,
                          type: "button",
                          variant: "destructive-ghost",
                        } as const)
                      : ({ disabled: empty, type: "submit" } as const))}
                  >
                    {draft.type === "edit" && empty
                      ? t("common.delete")
                      : t("common.save")}
                  </Button>
                </div>
              )}
            </div>
            {draft.type === "edit" && conflict && (
              <EditConflict
                title={t("clauses.commentConflictTitle")}
                text={draft.body}
                onTake={item.onClose}
                onKeep={submission.submit}
                empty={empty}
                busy={submission.pending}
              />
            )}
          </div>
        </BlockingFields>
      </Form>
    </div>
  );
};

export const SelectionCommentNote = ({
  author,
  ...props
}: Omit<ComponentProps<typeof ReviewCommentNote>, "identity"> & {
  author: { name: string | null; image: string | null };
}) => (
  <ReviewCommentNote
    {...props}
    identity={
      <UserIdentity
        avatarClassName="size-4 shrink-0"
        className="gap-1.5"
        image={author.image}
        name={author.name}
        nameClassName="text-foreground-strong-muted text-xs font-medium"
      />
    }
  />
);
