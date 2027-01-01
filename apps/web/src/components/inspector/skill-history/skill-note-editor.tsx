import { useRef, useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { MarkdownHybridEditor } from "@stll/markdown-editor";
import type {
  MarkdownHighlightPlace,
  MarkdownHybridEditorHandle,
  MarkdownHybridEditorProps,
  MarkdownSelection,
} from "@stll/markdown-editor";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { AddCommentIcon } from "@stll/ui/icons";
import { ScrollArea } from "@stll/ui/scroll-area";
import { cn } from "@stll/ui/utils";

import { isUnderDialog } from "@/components/page-escape";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import {
  type CommentWrite,
  SelectionCommentComposer,
} from "@/components/selection-comment";
import { SelectionToolbar } from "@/components/selection-toolbar";
import { selectionToolbarAnchor } from "@/components/selection-toolbar.logic";
import { useSelectionToolbarSurfaces } from "@/components/use-selection-toolbar-surfaces";
import type { TranslationKey } from "@/i18n/types";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { skillRevisionOptions } from "@/lib/knowledge/queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

import type { SkillCommentRow } from "./skill-history.logic";
import { type SkillNoteActions, SkillNoteCard } from "./skill-note-list";
import {
  findPassage,
  noteHighlights,
  type PassageMatch,
  publishedPassage,
  type SkillNote,
} from "./skill-notes.logic";

type PublishedRange = { start: number; end: number; revisionId: string };

type Selected = Pick<MarkdownSelection, "anchorRect" | "doc" | "text"> & {
  boundaryRect: DOMRect;
};

/** Places a bar over text of the editor's, while it is in view. */
const anchorOver = (host: HTMLElement, rect: DOMRect) =>
  selectionToolbarAnchor({
    // The editor ends with its last line; the note may reach past it, rather
    // than turn upwards over the text being read.
    root: host.parentElement ?? host,
    range: { caretRect: rect },
  });

type SkillNoteEditorProps = {
  Editor?: typeof MarkdownHybridEditor;
  comments: readonly SkillCommentRow[];
  editor: Omit<MarkdownHybridEditorProps, "ref">;
  visible?: boolean;
  onSave: (note: PublishedRange & { body: string }) => CommentWrite;
  /** The note the reader has opened, shown beside its passage. */
  opened?: Omit<OpenedNoteProps, "place"> | null;
  /** The newest published revision, which new notes are written on. */
  publishedRevisionId: string | null;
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
  visible = true,
  comments,
  editor,
  onSave,
  opened = null,
  publishedRevisionId,
  skillId,
  writable,
}: SkillNoteEditorProps) => {
  const handle = useRef<MarkdownHybridEditorHandle>(null);
  const [ready, setReady] = useState(false);
  const passage = visible ? opened?.note.anchorText : undefined;
  // A mounted editor in a hidden tab cannot measure a passage to scroll to.
  useExternalSyncEffect(() => {
    const current = handle.current;
    if (ready && current && passage !== undefined) {
      const match = findPassage(current.currentMarkdown(), passage);
      if (match.type === "once") {
        current.revealRange(match);
      }
    }
  }, [ready, passage]);
  const t = useTranslations();
  const [selection, setSelection] = useState<
    (Selected & Pick<MarkdownSelection, "clear" | "host">) | null
  >(null);
  const [draft, setDraft] = useState<(Selected & PublishedRange) | null>(null);
  const [passagePlace, setPassagePlace] =
    useState<MarkdownHighlightPlace | null>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const select = (next: MarkdownSelection | null) => {
    const geometry =
      next === null || next.text.trim() === ""
        ? null
        : anchorOver(next.host, next.anchorRect);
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
  const bar = writable ? (place ?? draft) : null;

  return (
    <>
      <Editor
        {...editor}
        ref={handle}
        onReady={() => {
          setReady(true);
          editor.onReady?.();
        }}
        findHighlights={noteHighlights(
          comments,
          draft?.text ?? opened?.note.anchorText ?? null,
        )}
        onActiveHighlight={setPassagePlace}
        onMarkdownChange={(markdown) => {
          editor.onMarkdownChange(markdown);
          // Undoing the edit must not open the note again.
          if (
            opened !== null &&
            findPassage(markdown, opened.note.anchorText).type !== "once"
          ) {
            opened.onClose();
          }
        }}
        onRangeSelection={writable ? select : undefined}
      />
      {visible && opened !== null && passagePlace !== null && bar === null && (
        <OpenedNote key={opened.note.id} place={passagePlace} {...opened} />
      )}
      {bar !== null && (
        <SelectionToolbar
          anchorRect={bar.anchorRect}
          ariaLabel={t("common.note")}
          boundaryRect={bar.boundaryRect}
          className={cn("reader-chrome", !visible && "hidden")}
          doc={bar.doc}
          onAttach={(element) => {
            toolbar.current = element;
          }}
        >
          {draft === null ? (
            visible && (
              <NoteAction
                key={bar.text}
                onStart={(range) => setDraft({ ...bar, ...range })}
                passage={bar.text}
                publishedRevisionId={publishedRevisionId}
                skillId={skillId}
              />
            )
          ) : (
            <div className="w-72">
              <SelectionCommentComposer
                item={{
                  targetType: "skill",
                  onClose: () => {
                    setDraft(null);
                    // A note opened meanwhile gave way to the one written.
                    opened?.onClose();
                  },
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

type OpenedNoteProps = {
  actions: SkillNoteActions;
  note: SkillNote;
  onClose: () => void;
  place: MarkdownHighlightPlace;
};

/**
 * The note beside its passage. It takes the focus when it opens and gives it
 * back when it goes, unless the reader has moved on to something else. While
 * the passage is scrolled out of view it only steps aside.
 */
const OpenedNote = ({ actions, note, onClose, place }: OpenedNoteProps) => {
  const t = useTranslations();
  const { doc, host, rect } = place;
  const surfaces = useSelectionToolbarSurfaces(doc);
  const card = useRef<HTMLDivElement>(null);
  const anchor = anchorOver(host, rect);
  const isShown = anchor !== null;
  const isDismissedBy = useLatestCallback(surfaces.isDismissedBy);
  const owns = useLatestCallback(surfaces.owns);
  const close = useLatestCallback(onClose);
  useExternalSyncEffect(() => {
    // A click, not the press: a finger that scrolls the text closes nothing.
    const click = (event: Event) => {
      if (
        event.target instanceof Element &&
        event.target.closest('[data-slot="skill-page-tools"] [role="tab"]')
      ) {
        return;
      }
      // Deleting asks in a dialog of its own, outside the card.
      if (!owns(event) && !isUnderDialog(card.current)) {
        close();
      }
    };
    doc.addEventListener("click", click, true);
    return () => doc.removeEventListener("click", click, true);
  }, [close, doc, owns]);
  useExternalSyncEffect(() => {
    if (!isShown) {
      return undefined;
    }
    const escape = (event: KeyboardEvent) => {
      if (
        !event.defaultPrevented &&
        !event.isComposing &&
        isDismissedBy(event, card.current ?? host)
      ) {
        // One press closes one thing: not the chat or full screen as well.
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    };
    doc.addEventListener("keydown", escape);
    return () => doc.removeEventListener("keydown", escape);
  }, [close, doc, host, isDismissedBy, isShown]);
  const origin = useRef<Element | null>(null);
  useExternalSyncEffect(() => {
    if (!isShown) {
      return undefined;
    }
    // Only as it opens, not when it is scrolled back into view. The panel it
    // was opened from hands its own focus back first.
    const frame =
      origin.current === null
        ? requestAnimationFrame(() => {
            origin.current = doc.activeElement ?? doc.body;
            card.current?.focus({ preventScroll: true });
          })
        : null;
    return () => {
      if (frame !== null) {
        cancelAnimationFrame(frame);
      }
      const before = origin.current;
      // Asked once the card has left: its focus has fallen to the page by then.
      requestAnimationFrame(() => {
        if (
          (doc.activeElement === null || doc.activeElement === doc.body) &&
          before instanceof HTMLElement
        ) {
          before.focus({ preventScroll: true });
        }
      });
    };
  }, [doc, isShown]);
  return anchor === null ? null : (
    <SelectionToolbar
      anchorExtent={{
        bottom: Math.min(anchor.rect.bottom, anchor.bounds.bottom),
        top: Math.max(anchor.rect.top, anchor.bounds.top),
      }}
      anchorRect={anchor.rect}
      boundaryRect={anchor.bounds}
      className="reader-chrome flex"
      doc={doc}
      onAttach={surfaces.attachBar}
    >
      <div
        aria-label={t("common.note")}
        className="flex w-72 outline-none"
        ref={card}
        role="group"
        tabIndex={-1}
      >
        <ScrollArea className="max-h-64 w-full">
          <SkillNoteCard actions={actions} note={note} />
        </ScrollArea>
      </div>
    </SelectionToolbar>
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
