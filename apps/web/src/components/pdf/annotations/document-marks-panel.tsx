import { useState } from "react";
import type { CSSProperties } from "react";

import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { readerPdfPageAnchorId } from "@stll/api-contract/legal-reader-annotations";
import { DETACHED_REASON } from "@stll/api-contract/pdf-mark-placement";
import type { DetachedReason } from "@stll/api-contract/pdf-mark-placement";
import { Button } from "@stll/ui/button";
import { Heading } from "@stll/ui/heading";
import { XIcon } from "@stll/ui/icons";
import { ReviewCommentCard } from "@stll/ui/review-comment-card";
import { ScrollArea } from "@stll/ui/scroll-area";
import { TruncatedText } from "@stll/ui/truncated-text";

import { BlockingSubmissionGroup } from "@/components/blocking-form";
import { DeleteCommentConfirm } from "@/components/delete-comment-confirm";
import { saveCommentEdit } from "@/components/legal-reader/annotations/comment-edit";
import { isPendingAnnotationId } from "@/components/legal-reader/annotations/use-optimistic-annotation-mutations";
import {
  InlineCommentNote,
  MarginNotes,
} from "@/components/legal-reader/margin-notes";
import type { CommentMarginItem } from "@/components/legal-reader/margin-notes";
import type {
  DocumentMark,
  DocumentMarks,
  PlacedSpan,
} from "@/components/pdf/annotations/use-document-marks";
import { useFormatter } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";
import { detachedUserAction } from "@/lib/errors/user-toast";

const MARK_TIME_FORMAT = {
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  month: "short",
} as const satisfies Intl.DateTimeFormatOptions;

/** The reader's comment cards size their text by the reader's scale; the
 *  viewer's panel shows them at the reader's default. */
const PANEL_TEXT_SCALE: CSSProperties & { "--reader-text-scale": number } = {
  "--reader-text-scale": 1,
};

/** A comment being written on the passage the reader selected. */
export type PendingComment = { quote: string; spans: PlacedSpan[] };

/** One entry per mark: its first row, which carries a comment's words. */
const firstRows = (marks: readonly DocumentMark[]): DocumentMark[] => {
  const seen = new Set<string>();
  const rows: DocumentMark[] = [];
  for (const mark of marks) {
    const key = mark.groupId ?? mark.id;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    rows.push(mark);
  }
  return rows;
};

/** Why a row has no place on the pages shown, or null when it has one. */
const detachedReason = (mark: DocumentMark): DetachedReason | null =>
  mark.placement.type === "detached" ? mark.placement.reason : null;

/** A row off the pages shown, with the words of the mark it belongs to. */
type DetachedRow = { mark: DocumentMark; body: string | null };

/**
 * Every row a mark has off the pages shown, each read on its own: a mark
 * over several pages can keep one page on this version and lose another, and
 * the lost page's passage still needs a place. Only a mark's first row
 * carries a comment's words, so each row takes them from its mark.
 */
const detachedRows = (marks: readonly DocumentMark[]): DetachedRow[] => {
  const bodies = new Map(
    firstRows(marks).map((mark) => [mark.groupId ?? mark.id, mark.body]),
  );
  return marks.flatMap((mark) =>
    detachedReason(mark) === null
      ? []
      : [{ mark, body: bodies.get(mark.groupId ?? mark.id) ?? null }],
  );
};

const privateCommentOnPassage = (marks: DocumentMarks, mark: DocumentMark) => {
  if (!mark.pageTextSha256) {
    return undefined;
  }
  // Anchor the new private comment only to passages still present in this version.
  return async (body: string) => {
    const spans: PlacedSpan[] = [];
    for (const row of marks.marks) {
      if (
        row.id !== mark.id &&
        (mark.groupId === null || row.groupId !== mark.groupId)
      ) {
        continue;
      }
      if (row.placement.type === "detached" || !row.pageTextSha256) {
        continue;
      }
      spans.push({
        pageNumber: row.pageNumber,
        pageTextSha256: row.pageTextSha256,
        quote: row.quote,
        startOffset: row.startOffset,
        endOffset: row.endOffset,
      });
    }
    return (
      await Result.tryPromise(async () =>
        marks.create({ kind: "comment", body, visibility: "private", spans }),
      )
    ).map(() => undefined);
  };
};

const commentItem = (
  marks: DocumentMarks,
  mark: DocumentMark,
): CommentMarginItem => ({
  author: { image: mark.authorImage, name: mark.authorName },
  createdAt: mark.createdAt,
  id: mark.id,
  kind: "comment",
  mine: mark.mine,
  deletion: {
    type: "permanent",
    run: async () => await marks.remove(mark.id),
  },
  onSavePrivate: privateCommentOnPassage(marks, mark),
  onEdit: async (edit) =>
    saveCommentEdit({
      comment: {
        body: mark.body ?? "",
        id: mark.id,
        visibility: mark.visibility,
      },
      edit,
      // A failed write has already rolled back and told the reader why.
      update: async (change) =>
        (await Result.tryPromise(async () => marks.update(change))).map(
          () => undefined,
        ),
    }),
  onToggleVisibility: () => {
    detached(
      marks.update({
        change: "visibility",
        id: mark.id,
        visibility: mark.visibility === "shared" ? "private" : "shared",
      }),
      "document-annotations.visibility",
    );
  },
  startAnchorId: readerPdfPageAnchorId(mark.pageNumber),
  targetType: "matter-document",
  text: mark.body ?? "",
  updatedAt: mark.updatedAt,
  visibility: mark.visibility,
});

/**
 * The comments on the document, beside its pages, in the reader's own comment
 * cards, and every mark that is not on the pages shown: a mark made on
 * another version whose page now reads differently, or whose words this page
 * no longer holds, keeps its quote and stays here rather than disappearing.
 * Picking a comment's page shows its words there.
 */
export const DocumentMarksPanel = ({
  activeId,
  composing,
  marks,
  onActivate,
  onClose,
  onComposed,
}: {
  activeId: string | null;
  composing: PendingComment | null;
  marks: DocumentMarks;
  onActivate: (mark: DocumentMark) => void;
  onClose: () => void;
  /** The pending comment was saved or dropped. */
  onComposed: () => void;
}) => {
  const t = useTranslations();
  const comments = firstRows(marks.marks).filter(
    (mark) =>
      mark.kind === "comment" &&
      mark.body !== null &&
      detachedReason(mark) === null,
  );
  const detachedMarks = detachedRows(marks.marks);

  return (
    <BlockingSubmissionGroup>
      <aside
        aria-label={t("folio.comments.visibility")}
        className="bg-background flex h-full w-72 shrink-0 flex-col border-s"
        style={PANEL_TEXT_SCALE}
      >
        <div className="flex items-center justify-between gap-2 border-b px-3 py-2">
          <Heading level={2} variant="label">
            {t("folio.comments.visibility")}
          </Heading>
          <Button
            aria-label={t("common.close")}
            onClick={onClose}
            size="icon-xs"
            variant="ghost"
          >
            <XIcon />
          </Button>
        </div>
        <ScrollArea className="min-h-0 flex-1">
          {composing === null ? null : (
            <div className="border-b px-3 py-2">
              <TruncatedText
                className="text-muted-foreground text-2xs mb-1 italic"
                lines={2}
                render={<p />}
              >
                {composing.quote}
              </TruncatedText>
              <MarginNotes
                items={[
                  {
                    id: "document-comment-composer",
                    kind: "composer",
                    onClose: onComposed,
                    onSubmit: async (body, visibility) =>
                      (
                        await Result.tryPromise(async () =>
                          marks.create({
                            body,
                            kind: "comment",
                            spans: composing.spans,
                            visibility,
                          }),
                        )
                      ).map(() => undefined),
                    startAnchorId: readerPdfPageAnchorId(
                      composing.spans.at(0)?.pageNumber ??
                        panic("A pending comment has no span"),
                    ),
                    targetType: "matter-document",
                  },
                ]}
                placement="inline"
              />
            </div>
          )}
          {comments.length === 0 && composing === null ? (
            <p className="text-muted-foreground px-3 py-2 text-xs">
              {t("workspaces.pdf.annotations.empty")}
            </p>
          ) : (
            <ul className="divide-y">
              {comments.map((mark) => (
                <li
                  className="px-3 py-1.5"
                  data-active={mark.id === activeId ? "true" : undefined}
                  key={mark.id}
                >
                  <Button
                    aria-pressed={mark.id === activeId}
                    onClick={() => onActivate(mark)}
                    size="xs"
                    variant="ghost"
                  >
                    {t("workspaces.pdf.selection.pageLocator", {
                      page: String(mark.pageNumber),
                    })}
                  </Button>
                  <InlineCommentNote item={commentItem(marks, mark)} />
                </li>
              ))}
            </ul>
          )}
          {detachedMarks.length === 0 ? null : (
            <section className="border-t">
              <Heading
                className="mx-3 mt-2"
                level={3}
                tone="muted"
                variant="note"
              >
                {t("workspaces.pdf.annotations.detachedHeading")}
              </Heading>
              <ul className="divide-y">
                {detachedMarks.map(({ body, mark }) => (
                  <DetachedMark
                    body={body}
                    key={mark.id}
                    mark={mark}
                    marks={marks}
                  />
                ))}
              </ul>
            </section>
          )}
        </ScrollArea>
      </aside>
    </BlockingSubmissionGroup>
  );
};

const detachedLabelKey = (reason: DetachedReason) => {
  switch (reason) {
    case DETACHED_REASON.otherVersion: {
      return "workspaces.pdf.annotations.detachedOtherVersion" as const;
    }
    case DETACHED_REASON.textChanged: {
      return "workspaces.pdf.annotations.detachedTextChanged" as const;
    }
    default: {
      reason satisfies never;
      return panic(`Unhandled detached reason: ${String(reason)}`);
    }
  }
};

/** A row with no place on the pages shown: its quote, its mark's words, and why. */
const DetachedMark = ({
  body,
  mark,
  marks,
}: {
  body: string | null;
  mark: DocumentMark;
  marks: DocumentMarks;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  const createdAt = new Date(mark.createdAt);
  const reason =
    detachedReason(mark) ?? panic("A listed detached mark has no reason");
  const [deleting, setDeleting] = useState(false);
  const removable = mark.mine && !isPendingAnnotationId(mark.id);
  return (
    <li>
      <ReviewCommentCard
        anchorText={mark.quote}
        author={{ image: mark.authorImage, name: mark.authorName }}
        body={body ?? t("legalReader.annotations.highlightedPassage")}
        canDelete={removable}
        deleteLabel={
          mark.kind === "highlight"
            ? t("legalReader.annotations.removeHighlight")
            : t("common.delete")
        }
        formattedTime={format.dateTime(createdAt, MARK_TIME_FORMAT)}
        isStale
        onDelete={() => {
          if (mark.kind === "comment") {
            setDeleting(true);
            return;
          }
          detachedUserAction(marks.remove(mark.id), {
            context: "document-annotations.remove",
            failureMessage: t("legalReader.annotations.deleteFailed"),
          });
        }}
        staleLabel={t(detachedLabelKey(reason), {
          page: String(mark.pageNumber),
          version: String(mark.versionNumber),
        })}
        timestamp={createdAt}
      />
      <DeleteCommentConfirm
        failureFallback={t("legalReader.annotations.deleteFailed")}
        onConfirm={async () => {
          await marks.remove(mark.id);
          return "done";
        }}
        onOpenChange={setDeleting}
        open={deleting}
      />
    </li>
  );
};
