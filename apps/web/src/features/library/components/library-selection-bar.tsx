import { useRef, useState } from "react";
import type { ComponentProps, RefObject } from "react";

import { useTranslations } from "use-intl";

import type { ReaderAnnotationVisibility } from "@stll/api-contract/legal-reader-annotations";
import { Button } from "@stll/ui/button";
import { Form } from "@stll/ui/form";
import {
  GlobeIcon,
  LinkIcon,
  LockIcon,
  MessageSquareTextIcon,
  SparklesIcon,
} from "@stll/ui/icons";
import { Textarea } from "@stll/ui/textarea";
import { containedEventHandler } from "@stll/ui/use-contained-handler";

import { BlockingFields } from "@/components/blocking-form";
import { useSelectionCopyControl } from "@/components/copy-control";
import type { useCopyControl } from "@/components/copy-control";
import { useCommentSubmission } from "@/components/selection-comment";
import { MarkColorSwatches } from "@/components/selection-toolbar-marks";
import { BookCopyMenu } from "@/features/library/components/book-copy-menu";
import type { CopiedPassage } from "@/features/library/components/book-copy-menu";
import type { useLibrarySectionAnnotations } from "@/features/library/use-library-section-annotations";
import type { FloatingSelectionState } from "@/features/library/use-library-selection";
import { detached } from "@/lib/detached";
import { CapabilityAction } from "@/lib/organization/feature-access/capability-actions";

// Half of the bar with every action, and its gap to the screen's side.
const HALF_BAR_PX = 264;

/** What a reader can do with the words selected in a book. */
export const LibrarySelectionBar = ({
  selection,
  annotations: { isCreating, createComment, createHighlight },
  onCompose,
  articleRef,
  copyControl,
  onChooseStyle,
  passage,
  href,
  onAskAi,
  onDismiss,
}: {
  selection: FloatingSelectionState;
  annotations: Pick<
    ReturnType<typeof useLibrarySectionAnnotations>,
    "isCreating" | "createComment" | "createHighlight"
  >;
  onCompose: () => void;
  /** The section's text, whose own copy the bar's Copy confirms. */
  articleRef: RefObject<HTMLElement | null>;
  passage: CopiedPassage;
  /** Another citation style was picked for the reader's own copies. */
  onChooseStyle: ComponentProps<typeof BookCopyMenu>["onChooseStyle"];
  copyControl: ReturnType<typeof useCopyControl>;
  /** The address of the passage itself. */
  href: string | undefined;
  onAskAi: () => void;
  onDismiss: () => void;
}) => {
  const t = useTranslations();
  const [visibility, setVisibility] =
    useState<ReaderAnnotationVisibility>("private");
  const barRef = useRef<HTMLDivElement>(null);
  const selectionCopy = useSelectionCopyControl({
    ownsSelection: (selected, root) =>
      root.contains(selected.anchorNode) && root.contains(selected.focusNode),
    rootRef: articleRef,
  });
  const commentOpen = selection.mode === "comment";
  const [commentBody, setCommentBody] = useState("");

  const submission = useCommentSubmission({
    body: commentBody,
    busy: isCreating,
    save: async (body) =>
      createComment({ body, visibility, spans: selection.anchors }),
    onClose: onDismiss,
  });
  const top = Math.max(56, selection.rect.top - 48);
  const left =
    window.innerWidth < 2 * HALF_BAR_PX
      ? window.innerWidth / 2
      : Math.max(
          HALF_BAR_PX,
          Math.min(window.innerWidth - HALF_BAR_PX, selection.rect.left),
        );

  return (
    <div
      className="bg-popover text-popover-foreground fixed z-50 w-max max-w-[calc(100vw-1rem)] -translate-x-1/2 rounded-md border shadow-lg"
      onMouseDown={containedEventHandler((event) => {
        if (!(
          event.target instanceof HTMLTextAreaElement ||
          event.target instanceof HTMLInputElement
        )) {
          event.preventDefault();
        }
      })}
      role="toolbar"
      style={{ top, left }}
      tabIndex={-1}
    >
      <BlockingFields pending={submission.pending}>
        <div
          className="flex flex-wrap items-center gap-1 px-2 py-1.5"
          ref={barRef}
        >
          {!commentOpen && (
            <>
              <MarkColorSwatches
                onPick={(color) => {
                  if (!isCreating) {
                    createHighlight({
                      color,
                      visibility,
                      spans: selection.anchors,
                    });
                    onDismiss();
                  }
                }}
              />

              <div className="bg-border mx-1 h-4 w-px" />

              <Button onClick={onCompose} size="xs" variant="ghost">
                <MessageSquareTextIcon className="size-3.5" />
                {t("internalLibrary.noteAction")}
              </Button>

              <BookCopyMenu
                barRef={barRef}
                copy={selectionCopy}
                onChooseStyle={onChooseStyle}
                passage={passage}
              />

              {href ? (
                <Button
                  aria-label={t("common.copyLink")}
                  onClick={() => {
                    detached(
                      copyControl.copy(
                        new URL(href, window.location.origin).href,
                      ),
                      "library.copy-passage-link",
                    );
                    onDismiss();
                  }}
                  size="icon-xs"
                  variant="ghost"
                >
                  <LinkIcon className="size-3.5" />
                </Button>
              ) : null}
              <CapabilityAction action={{ capability: "ai" }}>
                {(capabilityProps) => (
                  <Button
                    onClick={onAskAi}
                    size="xs"
                    variant="ghost"
                    {...capabilityProps}
                  >
                    <SparklesIcon className="size-3.5" />
                    {t("internalLibrary.askAiAction")}
                  </Button>
                )}
              </CapabilityAction>
            </>
          )}

          <Button
            aria-label={t("internalLibrary.toggleAnnotationVisibility")}
            onClick={() =>
              setVisibility((prev) =>
                prev === "shared" ? "private" : "shared",
              )
            }
            size="xs"
            variant="ghost"
          >
            {visibility === "shared" ? (
              <GlobeIcon className="size-3.5" />
            ) : (
              <LockIcon className="size-3.5" />
            )}
          </Button>
        </div>

        {commentOpen ? (
          <div className="w-72 border-t p-2.5">
            <Form density="compact" layout="stack" onSubmit={submission.submit}>
              <Textarea
                aria-label={t("internalLibrary.commentPlaceholder")}
                autoFocus
                onChange={(event) => setCommentBody(event.target.value)}
                placeholder={t("internalLibrary.commentPlaceholder")}
                rows={2}
                value={commentBody}
              />
              <div className="flex items-center justify-between pt-1">
                <span className="text-muted-foreground text-2xs">
                  {visibility === "shared"
                    ? t("internalLibrary.visibleToOrgHint")
                    : t("internalLibrary.privateNoteHint")}
                </span>
                <div className="flex items-center gap-1.5">
                  <Button
                    onClick={onDismiss}
                    type="button"
                    size="xs"
                    variant="ghost"
                  >
                    {t("common.cancel")}
                  </Button>
                  <Button
                    disabled={
                      submission.pending || commentBody.trim().length === 0
                    }
                    disabledReason={t("internalLibrary.commentPlaceholder")}
                    size="xs"
                    type="submit"
                  >
                    {t("common.save")}
                  </Button>
                </div>
              </div>
            </Form>
          </div>
        ) : null}
      </BlockingFields>
    </div>
  );
};
