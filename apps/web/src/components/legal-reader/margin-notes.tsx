/**
 * Margin notes positioned alongside their exact text anchors.
 *
 * "card" items have a heading + optional annotation text, "annotation"
 * items are standalone AI annotation summaries, and "comment" items are a
 * reader's own words on a passage, signed with their avatar.
 */

import { useId, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";

import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import type { ReaderAnnotationTargetType } from "@stll/api-contract/legal-reader-annotations";
import { flashReaderBlock } from "@stll/decision-reader/reader-landing";
import type { CitedProvisionTarget } from "@stll/decision-reader/reader-types";
import type { NameAuthor } from "@stll/ui/attributed-name";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { useObservedPixels } from "@stll/ui/effects-dom";
import {
  PenIcon,
  SharedWithOrganizationIcon,
  Trash2Icon,
} from "@stll/ui/icons";
import { containedHandler } from "@stll/ui/use-contained-handler";
import { cn } from "@stll/ui/utils";

import { DeleteCommentConfirm } from "@/components/delete-comment-confirm";
import { commentWasEdited } from "@/components/legal-reader/annotations/comment-edit";
import type { CommentEdit } from "@/components/legal-reader/annotations/comment-edit";
import { isPendingAnnotationId } from "@/components/legal-reader/annotations/use-optimistic-annotation-mutations";
import { CitedProvisionExpansion } from "@/components/legal-reader/cited-provision-link";
import {
  ReaderSectionDot,
  ReaderSectionName,
} from "@/components/legal-reader/reader-section-name";
import { showReaderBlock } from "@/components/legal-reader/show-reader-block";
import {
  type CommentWrite,
  SelectionCommentComposer,
  SelectionCommentNote,
} from "@/components/selection-comment";
import Tooltip from "@/components/tooltip";
import {
  AnnotationVisibilityToggle,
  SHARED_LABEL_KEY,
} from "@/features/case-law/components/case-viewer/analysis/annotation-visibility-toggle";
import { ReaderAnswerCard } from "@/features/case-law/components/case-viewer/reader-answer-card";
import type { ReaderAnswerCardProps } from "@/features/case-law/components/case-viewer/reader-answer-card";
import { useRelativeTime } from "@/i18n/formatting-context";
import { detachedUserAction } from "@/lib/errors/user-toast";

import type { NotePlacement } from "./margin-notes.logic";
import {
  gutterIsAvailable,
  notePlacementPresentation,
  placeGutterNotes,
  UNMEASURED_NOTE_HEIGHT_PX,
} from "./margin-notes.logic";

const capitalize = (s: string): string =>
  s.charAt(0).toUpperCase() + s.slice(1);

type AnalysisMarginItemBase = {
  id: string;
  heading?: string | undefined;
  /** The CSS custom property the note's dot and leader are drawn in. */
  accentVar: string;
  depth: number;
  startAnchorId: string;
};

export type AnalysisMarginItem = AnalysisMarginItemBase &
  (
    | {
        kind: "card";
        heading: string;
        /** A model wrote the heading: the mark's translated words. */
        ai: NameAuthor;
        text: string;
      }
    | { kind: "annotation"; heading?: undefined; ai?: undefined; text: string }
    | {
        /**
         * The shape a note takes, shown before any analysis exists: the
         * category is real, the lines are placeholders. Never invented text
         * beside a real decision.
         */
        kind: "example";
        lines: readonly number[];
      }
  );

/**
 * Whether the surface can bring a deleted comment back. Where it cannot, the
 * comment's Delete button asks first.
 */
type CommentDeletion =
  | { type: "undoable"; run: () => void }
  | { type: "permanent"; run: () => Promise<unknown> };

export type CommentMarginItem = {
  kind: "comment";
  id: string;
  text: string;
  startAnchorId: string;
  author: { image: string | null; name: string | null };
  /** When it was written and last changed, as ISO instants. */
  createdAt: string;
  updatedAt: string;
  /** The current reader wrote it, so they may change or remove it. */
  mine: boolean;
  /** What it sits on, which decides who a shared comment reaches. */
  targetType: ReaderAnnotationTargetType;
  visibility: "private" | "shared";
  deletion: CommentDeletion;
  /**
   * Saves an edit of the words and visibility in one call, so the owner can
   * order the writes; absent where a comment is not editable.
   */
  onSavePrivate?: ((body: string) => CommentWrite) | undefined;
  onEdit?: ((edit: CommentEdit) => CommentWrite) | undefined;
  onToggleVisibility: () => void;
};

/** A comment being written, beside the paragraph it will belong to. */
export type ComposerMarginItem = {
  kind: "composer";
  id: string;
  startAnchorId: string;
  /** What the comment will sit on, which decides who sharing reaches. */
  targetType: ReaderAnnotationTargetType;
  onClose: () => void;
  onSubmit: (body: string, visibility: "private" | "shared") => CommentWrite;
};

export type AnswerMarginItem = ReaderAnswerCardProps & {
  kind: "answer";
  id: string;
  startAnchorId: string;
};

export type ProvisionMarginItem = {
  kind: "provision";
  id: string;
  startAnchorId: string;
  citations: readonly CitedProvisionTarget[];
};

export type MarginItem =
  | AnalysisMarginItem
  | CommentMarginItem
  | ComposerMarginItem
  | AnswerMarginItem
  | ProvisionMarginItem;

type MarginNotesProps =
  | {
      items: MarginItem[];
      /** Painted into the reader's own margin, beside their anchors. */
      placement: "gutter";
      scrollContainerRef: RefObject<HTMLElement | null>;
    }
  | {
      items: MarginItem[];
      /** Drawn in the text's flow, under the paragraph they belong to. */
      placement: "inline";
    };

/**
 * The notes on a document, wherever the reader has room for them. The gutter
 * is the wide reader's; a pane too narrow for a second column takes the same
 * notes in the text's own flow.
 */
export const MarginNotes = (props: MarginNotesProps) => {
  switch (props.placement) {
    case "gutter": {
      return (
        <GutterNotes
          items={props.items}
          scrollContainerRef={props.scrollContainerRef}
        />
      );
    }
    case "inline": {
      return <InlineNotes items={props.items} />;
    }
    default: {
      props satisfies never;
      return panic(`Unhandled notes placement: ${String(props)}`);
    }
  }
};

/**
 * The notes under their paragraph, in reading order. Nothing is measured:
 * the note sits where the document puts it, so it cannot drift from its
 * anchor and needs no leader line back to it.
 */
const InlineNotes = ({ items }: { items: MarginItem[] }) => (
  <div className="reader-chrome" data-reader-chrome="">
    {items.map((item) => (
      <MarginNote item={item} key={item.id} placement={{ type: "inline" }} />
    ))}
  </div>
);

/**
 * One comment card in the text's flow, for a surface that lists comments and
 * no other note kind (a document's comment panel): it draws the comment card
 * alone, without the dispatch over every note kind.
 */
export const InlineCommentNote = ({ item }: { item: CommentMarginItem }) => (
  <div className="reader-chrome" data-reader-chrome="">
    <div className="contents" data-margin-note={item.kind}>
      <CommentNote
        item={item}
        placement={{ type: "inline" }}
        presence="normal"
      />
    </div>
  </div>
);

/** Pixel measurements keyed by what they measure. */
type MeasuredRecord = Readonly<Record<string, number>>;

const NO_HEIGHTS: MeasuredRecord = {};

type PositionedItem = MarginItem & {
  top: number;
  /** Where the note's text anchor actually is; `top` may sit lower when
   * earlier notes pushed it down, or when the anchor sits above the region
   * the notes own. The gap is bridged by a leader line. */
  anchorTop: number;
};

/** A human comment belongs to the selected words, not merely their paragraph. */
// A hovered note's anchor carries `on`; leaving sets `off` instead of removing
// the attribute, so the reader's wash layer stays and fades out.
const NOTE_HOVER = { on: "on", off: "off" } as const;

const resolveItemAnchor = (
  scrollContainer: HTMLElement,
  item: MarginItem,
): HTMLElement | null => {
  if (item.kind === "comment") {
    const annotation = scrollContainer.querySelector<HTMLElement>(
      `[data-annotation-id="${CSS.escape(item.id)}"]`,
    );
    if (annotation !== null) {
      return annotation;
    }
  }
  return scrollContainer.querySelector<HTMLElement>(
    `[data-anchor="${CSS.escape(item.startAnchorId)}"], #${CSS.escape(item.startAnchorId)}`,
  );
};

const GutterNotes = ({
  items,
  scrollContainerRef,
}: {
  items: MarginItem[];
  scrollContainerRef: RefObject<HTMLElement | null>;
}) => {
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  // The notes' region width and where each item's text anchor sits in it
  // (`top:<id>`), read again as the reader scrolls or the window resizes, and
  // for every new set of items.
  const anchors = useObservedPixels<HTMLDivElement, MeasuredRecord | null>(
    container,
    (wrapper, emit) => {
      const sc = scrollContainerRef.current;
      if (sc === null) {
        return () => undefined;
      }
      const measure = () => {
        const wrapperRect = wrapper.getBoundingClientRect();
        emit(
          Object.fromEntries([
            ["width", wrapperRect.width],
            ...items.flatMap((item) => {
              const el = resolveItemAnchor(sc, item);
              return el === null
                ? []
                : [
                    [
                      `top:${item.id}`,
                      el.getBoundingClientRect().top - wrapperRect.top,
                    ] as const,
                  ];
            }),
          ]),
        );
      };
      measure();
      sc.addEventListener("scroll", measure, { passive: true });
      globalThis.addEventListener("resize", measure);
      return () => {
        sc.removeEventListener("scroll", measure);
        globalThis.removeEventListener("resize", measure);
      };
    },
    [scrollContainerRef, items],
    null,
  );
  const region = { width: anchors?.["width"] ?? 0 };
  // The stylesheet collapses the gutter on narrow viewports; measuring it
  // rather than repeating the breakpoint keeps one owner for the decision.
  const anchored =
    anchors !== null && gutterIsAvailable(region)
      ? items.flatMap((item) => {
          const anchorTop = anchors[`top:${item.id}`];
          return anchorTop === undefined ? [] : [{ anchorTop, item }];
        })
      : [];
  const noteIds = anchored.map(({ item }) => item.id).join("\u0000");
  // Each rendered note's own height, which decides where the next one
  // starts. Measured before paint whenever the items or the set of notes
  // change (an activated answer's reveal frame reads the placement), and
  // again when a note resizes or swaps its element (a comment opened for
  // editing).
  const heights = useObservedPixels<HTMLDivElement, MeasuredRecord>(
    container,
    (wrapper, emit) => {
      const observed = new Set<Element>();
      let observer: ResizeObserver | null = null;
      const measure = () => {
        const measured: (readonly [string, number])[] = [];
        const present = new Set<Element>();
        for (const slot of wrapper.children) {
          const id =
            slot instanceof HTMLElement ? slot.dataset["marginNoteId"] : null;
          const note = slot.firstElementChild;
          if (
            id === undefined ||
            id === null ||
            !(note instanceof HTMLElement)
          ) {
            continue;
          }
          measured.push([id, note.offsetHeight]);
          present.add(note);
          if (!observed.has(note)) {
            observed.add(note);
            observer?.observe(note);
          }
        }
        for (const note of observed) {
          if (!present.has(note)) {
            observed.delete(note);
            observer?.unobserve(note);
          }
        }
        emit(Object.fromEntries(measured));
      };
      observer =
        typeof ResizeObserver === "undefined"
          ? null
          : new ResizeObserver(measure);
      const swaps = new MutationObserver(measure);
      swaps.observe(wrapper, { childList: true, subtree: true });
      measure();
      return () => {
        observer?.disconnect();
        swaps.disconnect();
      };
    },
    [items, noteIds],
    NO_HEIGHTS,
  );
  const positioned: PositionedItem[] = placeGutterNotes({
    notes: anchored.map(({ anchorTop, item }) => ({
      anchorTop,
      height: heights[item.id] ?? UNMEASURED_NOTE_HEIGHT_PX,
      note: item,
    })),
    region,
  }).map(({ anchorTop, note, top }) => ({ ...note, anchorTop, top }));

  // Hovering annotated TEXT lights its notes and slightly dims the rest of
  // the margin, mirroring the note→text hover. One listener pair on the
  // scroll container (not one per paragraph); the hovered block is read
  // from the event target.
  const [textHoverAnchor, setTextHoverAnchor] = useState<string | null>(null);

  useExternalSyncEffect(() => {
    const sc = scrollContainerRef.current;
    if (!sc) {
      return undefined;
    }
    const onPointerOver = (event: Event) => {
      const target = event.target;
      const block =
        target instanceof Element ? target.closest("[data-anchor]") : null;
      setTextHoverAnchor(
        block instanceof HTMLElement ? (block.dataset["anchor"] ?? null) : null,
      );
    };
    const onPointerLeave = () => setTextHoverAnchor(null);
    sc.addEventListener("pointerover", onPointerOver, { passive: true });
    sc.addEventListener("pointerleave", onPointerLeave, { passive: true });
    return () => {
      sc.removeEventListener("pointerover", onPointerOver);
      sc.removeEventListener("pointerleave", onPointerLeave);
    };
  }, [scrollContainerRef]);

  const scrollTo = (item: MarginItem) => {
    const sc = scrollContainerRef.current;
    if (!sc) {
      return;
    }
    const el = resolveItemAnchor(sc, item);
    if (!el) {
      return;
    }
    showReaderBlock(el, sc);
    flashReaderBlock(el);
  };

  // Hovering (or focusing) a note tints the paragraph it belongs to and
  // lights the note's leader line, so the reader sees what a note is about
  // without jumping to it.
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const noteHover = (item: MarginItem, on: boolean) => {
    setHoveredId(on ? item.id : null);
    const sc = scrollContainerRef.current;
    const el = sc === null ? null : resolveItemAnchor(sc, item);
    if (!el) {
      return;
    }
    el.dataset["noteHover"] = on ? NOTE_HOVER.on : NOTE_HOVER.off;
  };

  const notePresence = (item: MarginItem): NotePresence => {
    if (textHoverAnchor === null || item.kind === "composer") {
      return "normal";
    }
    return item.startAnchorId === textHoverAnchor ? "highlighted" : "dimmed";
  };

  return (
    <div className="absolute inset-0" ref={setContainer}>
      {positioned.map((item) => {
        // A note pushed away from its paragraph gets a bracket bridging the
        // gap while the note is hovered: along the gutter from the
        // paragraph's edge down to the note's own top. Invisible otherwise —
        // a resting line in empty space reads as a stray glyph, not a link.
        // Clamped to the region: an anchor beside the layers above it would
        // otherwise draw the bracket straight across them.
        const from = Math.max(item.anchorTop, 0);
        const drift = item.top - from;
        if (
          (drift < 16 && item.kind !== "answer") ||
          item.kind === "composer"
        ) {
          return null;
        }
        if (hoveredId !== item.id && item.kind !== "answer") {
          return null;
        }
        const color =
          item.kind === "comment" ||
          item.kind === "answer" ||
          item.kind === "provision"
            ? "var(--option-sky)"
            : `var(${item.accentVar})`;
        return (
          <div
            className="pointer-events-none absolute end-0 opacity-90"
            key={`leader-${item.id}`}
            style={{ top: from + 8 }}
          >
            <div
              className="absolute end-0 top-0 h-0.5 w-3 rounded-full"
              style={{ backgroundColor: color }}
            />
            {drift >= 16 && (
              <div
                className="absolute end-2.5 top-0 w-px"
                style={{ backgroundColor: color, height: drift + 6 }}
              />
            )}
          </div>
        );
      })}
      {positioned.map((item) => (
        <MarginNote
          item={item}
          key={item.id}
          onHover={(on) => noteHover(item, on)}
          onJump={() => scrollTo(item)}
          placement={{ type: "gutter", top: item.top }}
          presence={notePresence(item)}
        />
      ))}
    </div>
  );
};

type MarginNoteProps = {
  item: MarginItem;
  onHover?: ((on: boolean) => void) | undefined;
  onJump?: (() => void) | undefined;
  placement: NotePlacement;
  presence?: NotePresence | undefined;
};

/**
 * One note, in whichever of the two places the reader has room for it. The
 * wrapper draws no box of its own; it only marks the note's kind.
 */
const MarginNote = (props: MarginNoteProps) => (
  // `MARGIN_NOTE_KIND_ATTRIBUTE`, which the notes column's click reads.
  <div
    className="contents"
    data-margin-note={props.item.kind}
    data-margin-note-id={props.item.id}
  >
    <MarginNoteBody {...props} />
  </div>
);

const MarginNoteBody = ({
  item,
  onHover,
  onJump,
  placement,
  presence = "normal",
}: MarginNoteProps) => {
  switch (item.kind) {
    case "provision": {
      const position = notePlacementPresentation(placement);
      return (
        <div className={position.className} style={position.style}>
          <CitedProvisionExpansion
            citations={item.citations}
            placement={placement.type}
          />
        </div>
      );
    }
    case "answer": {
      const position = notePlacementPresentation(placement);
      return (
        <div
          className={position.className}
          style={position.style}
          onMouseEnter={() => onHover?.(true)}
          onMouseLeave={() => onHover?.(false)}
        >
          <ReaderAnswerCard {...item} />
        </div>
      );
    }
    case "comment": {
      return (
        <CommentNote
          item={item}
          onHover={onHover}
          onJump={onJump}
          placement={placement}
          presence={presence}
        />
      );
    }
    case "composer": {
      return <SelectionCommentComposer item={item} placement={placement} />;
    }
    case "example": {
      return (
        <ExampleNote item={item} placement={placement} presence={presence} />
      );
    }
    case "card":
    case "annotation": {
      return (
        <AnalysisNote
          item={item}
          onHover={onHover}
          onJump={onJump}
          placement={placement}
          presence={presence}
        />
      );
    }
    default: {
      item satisfies never;
      return panic(`Unhandled item: ${String(item)}`);
    }
  }
};

type NotePresence = "normal" | "highlighted" | "dimmed";

type NoteProps<T extends MarginItem> = {
  item: T;
  onHover?: ((on: boolean) => void) | undefined;
  /** Gutter only: an inline note already sits at its anchor. */
  onJump?: (() => void) | undefined;
  placement: NotePlacement;
  /** Reverse hover: the reader's pointer is on annotated text — its own
   * notes light up, every other note steps back. */
  presence: NotePresence;
};

type AnalysisNoteStyleOptions = {
  item: AnalysisMarginItem;
  placement: NotePlacement;
  presence: NotePresence;
};

const analysisNoteStyle = ({
  item,
  placement,
}: Pick<AnalysisNoteStyleOptions, "item" | "placement">) => ({
  ...notePlacementPresentation(placement).style,
  paddingInlineStart: `${item.depth * 0.5}rem`,
});

const NoteDot = ({
  item,
  presence,
}: Omit<AnalysisNoteStyleOptions, "placement">) => {
  const color = `var(${item.accentVar})`;
  if (presence === "dimmed") {
    return (
      <ReaderSectionDot
        color={`color-mix(in srgb, ${color} 22%, transparent)`}
      />
    );
  }
  if (presence === "highlighted") {
    return <ReaderSectionDot color={color} highlighted />;
  }
  return (
    <ReaderSectionDot
      color={
        item.kind === "annotation"
          ? `color-mix(in srgb, ${color} 60%, transparent)`
          : color
      }
    />
  );
};

const NOTE_HEADING_CLASS_NAME =
  "text-foreground-strong-muted block text-[calc(0.8rem*var(--reader-text-scale))] leading-tight font-semibold";
const NOTE_TEXT_CLASS_NAME =
  "text-foreground-placeholder block text-[calc(0.75rem*var(--reader-text-scale))] leading-snug";

/**
 * The shape a note would take, before there is an analysis. Decorative: its
 * lines are placeholders at seeded paragraphs, so it is neither focusable nor
 * announced, and there is nothing to jump to. The invitation's button is the
 * keyboard path to the offer.
 */
const ExampleNote = ({
  item,
  placement,
  presence,
}: Omit<
  NoteProps<Extract<AnalysisMarginItem, { kind: "example" }>>,
  "onHover" | "onJump"
>) => (
  <div
    aria-hidden
    className={cn(
      "text-foreground-muted flex items-start gap-1.5 py-1 text-start",
      notePlacementPresentation(placement).className,
    )}
    style={analysisNoteStyle({ item, placement })}
  >
    <span className="flex h-4 items-center">
      <NoteDot item={item} presence={presence} />
    </span>
    <div className="min-w-0 flex-1">
      {item.heading && (
        <span className={cn("mb-0.5", NOTE_HEADING_CLASS_NAME)}>
          {capitalize(item.heading)}
        </span>
      )}
      <span className="mt-1 flex flex-col gap-1.5">
        {item.lines.map((width) => (
          <span
            className="bg-muted block h-2 rounded-full"
            key={width}
            style={{ width: `${width * 100}%` }}
          />
        ))}
      </span>
    </div>
  </div>
);

const AnalysisNote = ({
  item,
  onHover,
  onJump,
  placement,
  presence,
}: NoteProps<Extract<AnalysisMarginItem, { kind: "card" | "annotation" }>>) => {
  const textId = useId();
  const position = notePlacementPresentation(placement);
  const { ai, heading, text } = item;
  // An inline note already sits at its anchor, so there is nowhere to jump:
  // it is read, not operated. A button here would take a tab stop and
  // announce an action that does nothing.
  //
  // In the gutter the button's own words are the note's first line, and its
  // hit area covers the whole note. The mark beside a heading is a control
  // of its own, so it stands next to the button, above that area.
  const operable = (words: ReactNode, describedBy?: string): ReactNode =>
    onJump === undefined ? (
      words
    ) : (
      <Button
        aria-describedby={describedBy}
        className="static block min-w-0 after:absolute after:inset-0"
        onBlur={() => onHover?.(false)}
        onClick={onJump}
        onFocus={containedHandler(null, () => onHover?.(true))}
        variant="plain"
      >
        {words}
      </Button>
    );

  return (
    <div
      className={cn(
        "text-foreground-muted flex items-start gap-1.5 py-1 text-start",
        onJump !== undefined && "hover:text-foreground-strong-muted",
        position.className,
      )}
      onMouseEnter={() => onHover?.(true)}
      onMouseLeave={() => onHover?.(false)}
      style={analysisNoteStyle({ item, placement })}
    >
      <span className="flex h-4 items-center">
        <NoteDot item={item} presence={presence} />
      </span>
      <div className="min-w-0 flex-1">
        {heading && (
          <span className="mb-0.5 flex items-baseline gap-1.5">
            <ReaderSectionName
              ai={ai}
              control={(content) => (
                // `NOTE_HEADING_ATTRIBUTE`, which the section above the notes reads.
                <span
                  className={cn("min-w-0", NOTE_HEADING_CLASS_NAME)}
                  data-note-heading={heading}
                >
                  {operable(content, text ? textId : undefined)}
                </span>
              )}
              markClassName="relative z-1"
            >
              {capitalize(heading)}
            </ReaderSectionName>
          </span>
        )}
        {text && (
          <span className={NOTE_TEXT_CLASS_NAME} id={textId}>
            {heading ? text : operable(text)}
          </span>
        )}
      </div>
    </div>
  );
};

/** Says a comment changed after it was written, and when. */
const EditedMark = ({ updatedAt }: { updatedAt: string }) => {
  const t = useTranslations();
  const relativeTime = useRelativeTime();
  return (
    <span className="text-muted-foreground text-[calc(0.7rem*var(--reader-text-scale))]">
      <Tooltip
        content={t("legalReader.annotations.editedAt", {
          time: relativeTime(updatedAt),
        })}
        render={<time dateTime={updatedAt} />}
      >
        {t("common.edited")}
      </Tooltip>
    </span>
  );
};

const CommentDeleteButton = ({ deletion }: { deletion: CommentDeletion }) => {
  const t = useTranslations();
  const icon = <Trash2Icon className="size-3" />;
  switch (deletion.type) {
    case "undoable":
      return (
        <Button
          aria-label={t("common.delete")}
          onClick={deletion.run}
          size="icon-2xs"
          variant="muted-destructive"
        >
          {icon}
        </Button>
      );
    case "permanent":
      return (
        <DeleteCommentConfirm
          failureFallback={t("legalReader.annotations.deleteFailed")}
          onConfirm={async () => {
            await deletion.run();
            return "done";
          }}
          trigger={
            <Button
              aria-label={t("common.delete")}
              size="icon-2xs"
              variant="muted-destructive"
            >
              {icon}
            </Button>
          }
        />
      );
    default:
      deletion satisfies never;
      return panic("Unhandled comment deletion");
  }
};

/**
 * A reader's comment: the avatar says whose it is, next to the AI's notes
 * that carry none. The author alone gets the controls.
 */
const CommentNote = ({
  item,
  onHover,
  onJump,
  placement,
  presence,
}: NoteProps<CommentMarginItem>) => {
  const t = useTranslations();
  const [editing, setEditing] = useState<string | null>(null);
  // Leaving the editor hands focus back to the Edit button it came from; the
  // button mounts again only once the editor has gone.
  const refocusEdit = useRef(false);
  const shared = item.visibility === "shared";
  const position = notePlacementPresentation(placement);
  // A comment the server has not stored yet has no id to change or remove it
  // by; its controls appear once the create answers.
  const controllable = item.mine && !isPendingAnnotationId(item.id);
  const onEdit = controllable ? item.onEdit : undefined;

  if (editing !== null && onEdit !== undefined) {
    const stopEditing = () => {
      refocusEdit.current = true;
      setEditing(null);
    };
    return (
      <SelectionCommentComposer
        draft={{
          type: "edit",
          changedRevision:
            editing === item.updatedAt ? undefined : item.updatedAt,
          onSavePrivate: item.onSavePrivate,
          body: item.text,
          visibility: item.visibility,
          // Emptying the words first is the author's own confirmation.
          onDelete: () => {
            if (item.deletion.type === "undoable") {
              item.deletion.run();
              return;
            }
            detachedUserAction(item.deletion.run(), {
              context: "legal-reader.comment-delete",
              failureMessage: t("legalReader.annotations.deleteFailed"),
            });
          },
        }}
        item={{
          id: item.id,
          kind: "composer",
          startAnchorId: item.startAnchorId,
          targetType: item.targetType,
          onClose: stopEditing,
          onSubmit: async (body, visibility) => {
            if (body !== item.text || visibility !== item.visibility) {
              return await onEdit({ body, visibility });
            }
            return Result.ok(undefined);
          },
        }}
        placement={placement}
      />
    );
  }

  return (
    <SelectionCommentNote
      author={item.author}
      text={item.text}
      onJump={onJump}
      onHover={onHover}
      presence={presence}
      {...position}
      metadata={
        <>
          {shared && (
            <Tooltip
              content={t(SHARED_LABEL_KEY[item.targetType])}
              render={
                <span
                  aria-label={t(SHARED_LABEL_KEY[item.targetType])}
                  className="text-muted-foreground"
                  role="img"
                />
              }
            >
              <SharedWithOrganizationIcon className="size-3" />
            </Tooltip>
          )}
          {commentWasEdited(item) && <EditedMark updatedAt={item.updatedAt} />}
        </>
      }
    >
      {controllable && (
        <div
          className={cn(
            "mt-1 flex items-center gap-1 transition-opacity",
            // Inline is the layout a narrow pane and a touch screen get, where
            // there is no hover to reveal anything: a reader must be able to
            // reach their own comment's controls without a pointer.
            placement.type === "inline"
              ? "opacity-100"
              : "opacity-0 group-hover/comment:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100",
          )}
        >
          <AnnotationVisibilityToggle
            targetType={item.targetType}
            visibility={item.visibility}
            onToggle={item.onToggleVisibility}
          />
          {onEdit !== undefined && (
            <Button
              aria-label={t("legalReader.annotations.editComment")}
              // The ref only returns focus; an icon has no portaled
              // descendants to contain.
              onClick={containedHandler(null, () => setEditing(item.updatedAt))}
              ref={(button) => {
                if (button !== null && refocusEdit.current) {
                  refocusEdit.current = false;
                  button.focus();
                }
              }}
              size="icon-2xs"
              variant="muted"
            >
              <PenIcon className="size-3" />
            </Button>
          )}
          <CommentDeleteButton deletion={item.deletion} />
        </div>
      )}
    </SelectionCommentNote>
  );
};
