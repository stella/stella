import { useRef, useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { MarkdownHybridEditor } from "@stll/markdown-editor";
import type {
  MarkdownHybridEditorProps,
  MarkdownSelection,
} from "@stll/markdown-editor";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { AddCommentIcon } from "@stll/ui/icons";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import {
  type CommentWrite,
  SelectionCommentComposer,
} from "@/components/selection-comment";
import { SelectionToolbar } from "@/components/selection-toolbar";
import { selectionToolbarAnchor } from "@/components/selection-toolbar.logic";
import type { TranslationKey } from "@/i18n/types";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { skillRevisionOptions } from "@/lib/knowledge/queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

import type { SkillCommentRow } from "./skill-history.logic";
import {
  noteHighlights,
  type PassageMatch,
  publishedPassage,
} from "./skill-notes.logic";

type PublishedRange = { start: number; end: number; revisionId: string };

type Selected = Pick<MarkdownSelection, "anchorRect" | "doc" | "text"> & {
  boundaryRect: DOMRect;
};

type SkillNoteEditorProps = {
  Editor?: typeof MarkdownHybridEditor;
  comments: readonly SkillCommentRow[];
  editor: MarkdownHybridEditorProps;
  onSave: (note: PublishedRange & { body: string }) => CommentWrite;
  /** The newest published revision, which new notes are written on. */
  publishedRevisionId: string | null;
  /** The passage of the note the reader has just opened. */
  shownPassage?: string | null;
  skillId: string;
  writable: boolean;
};

/**
 * The skill's text with the passages of its open notes marked, where selecting
 * a passage offers to write a note on it. A note belongs to published text, so
 * a passage takes one only where it occurs there exactly once.
 */
export const SkillNoteEditor = ({
  Editor = MarkdownHybridEditor,
  comments,
  editor,
  onSave,
  publishedRevisionId,
  shownPassage = null,
  skillId,
  writable,
}: SkillNoteEditorProps) => {
  const t = useTranslations();
  const [selection, setSelection] = useState<
    (Selected & Pick<MarkdownSelection, "clear" | "host">) | null
  >(null);
  const [draft, setDraft] = useState<(Selected & PublishedRange) | null>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const select = (next: MarkdownSelection | null) => {
    const geometry =
      next === null || next.text.trim() === ""
        ? null
        : selectionToolbarAnchor({
            // The editor ends with its last line; the note may reach past it,
            // rather than turn upwards over the text being read.
            root: next.host.parentElement ?? next.host,
            range: { caretRect: next.anchorRect },
          });
    setSelection(
      next === null || geometry === null
        ? null
        : { ...next, anchorRect: geometry.rect, boundaryRect: geometry.bounds },
    );
  };
  // A note being written stays until it is saved or cancelled, wherever the
  // reader clicks meanwhile.
  const dismissible = draft === null ? selection : null;
  const doc = dismissible?.doc;
  const host = dismissible?.host;
  const clear = dismissible?.clear;
  useExternalSyncEffect(() => {
    if (!doc || !host || !clear) {
      return undefined;
    }
    const inside = (event: Event) =>
      event.target instanceof Node &&
      (host.contains(event.target) || toolbar.current?.contains(event.target));
    const dismiss = (event: Event) => {
      if (!inside(event)) {
        clear();
      }
    };
    const escape = (event: KeyboardEvent) => {
      if (
        !event.defaultPrevented &&
        !event.isComposing &&
        inside(event) &&
        event.key === "Escape"
      ) {
        clear();
      }
    };
    doc.addEventListener("keydown", escape);
    doc.addEventListener("pointerdown", dismiss, true);
    doc.addEventListener("focusin", dismiss);
    return () => {
      doc.removeEventListener("keydown", escape);
      doc.removeEventListener("pointerdown", dismiss, true);
      doc.removeEventListener("focusin", dismiss);
    };
  }, [doc, host, clear]);

  // The bar follows the passage while it is still the one selected.
  const place =
    draft === null || selection?.text === draft.text ? selection : null;
  const bar = place ?? draft;

  return (
    <>
      <Editor
        {...editor}
        findHighlights={noteHighlights(comments, draft?.text ?? shownPassage)}
        onRangeSelection={writable ? select : undefined}
      />
      {writable && bar && (
        <SelectionToolbar
          anchorRect={bar.anchorRect}
          ariaLabel={t("common.note")}
          boundaryRect={bar.boundaryRect}
          className="reader-chrome"
          doc={bar.doc}
          onAttach={(element) => {
            toolbar.current = element;
          }}
        >
          {draft === null ? (
            <NoteAction
              key={bar.text}
              onStart={(range) => setDraft({ ...bar, ...range })}
              passage={bar.text}
              publishedRevisionId={publishedRevisionId}
              skillId={skillId}
            />
          ) : (
            <div className="w-72">
              <SelectionCommentComposer
                item={{
                  targetType: "skill",
                  onClose: () => setDraft(null),
                  onSubmit: async (body) => {
                    const { end, revisionId, start } = draft;
                    return onSave({ body, end, revisionId, start });
                  },
                }}
                placement={{ type: "inline" }}
              />
            </div>
          )}
        </SelectionToolbar>
      )}
    </>
  );
};

const NOT_PUBLISHED: PassageMatch = { type: "none" };

const REFUSAL_KEY = {
  none: "skillHistory.noteNotPublished",
  several: "skillHistory.noteTextRepeats",
} as const satisfies Record<
  Exclude<PassageMatch["type"], "once">,
  TranslationKey
>;

type NoteActionProps = {
  onStart: (range: PublishedRange) => void;
  passage: string;
  publishedRevisionId: string | null;
  skillId: string;
};

/** Offers the note, or says in plain words why this passage takes none. */
const NoteAction = ({
  onStart,
  passage,
  publishedRevisionId,
  skillId,
}: NoteActionProps) => {
  const t = useTranslations();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const published = queryView(
    useQuery(
      skillRevisionOptions(
        activeOrganizationId,
        userId,
        skillId,
        publishedRevisionId,
      ),
    ),
  );
  useQueryViewError(published, "SkillNoteEditor:published");
  const matchIn = (publishedBody: string | null): PassageMatch | null => {
    // A skill nobody has published yet has no text to write on.
    if (publishedRevisionId === null) {
      return NOT_PUBLISHED;
    }
    return publishedBody === null
      ? null
      : publishedPassage(publishedBody, passage);
  };
  if (published.type === "error") {
    return <QueryViewFeedback view={published} />;
  }
  const match = matchIn(
    published.type === "items" ? published.items.body : null,
  );
  const refusal =
    match === null || match.type === "once" ? null : t(REFUSAL_KEY[match.type]);
  return (
    <div className="flex max-w-72 flex-col items-start">
      <Button
        disabled={refusal !== null}
        disabledReason={refusal}
        loading={match === null}
        onClick={() => {
          if (match?.type === "once" && publishedRevisionId !== null) {
            onStart({
              end: match.end,
              revisionId: publishedRevisionId,
              start: match.start,
            });
          }
        }}
        size="sm"
        variant="ghost"
      >
        <AddCommentIcon className="size-3.5" />
        {t("common.note")}
      </Button>
      {refusal !== null && (
        <p className="text-muted-foreground px-2 pb-1 text-xs">{refusal}</p>
      )}
    </div>
  );
};
