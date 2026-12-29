/**
 * ReviewBar — floating bottom-center pill over the DOCX editor that
 * drives a keyboard-first review loop through the AI's pending
 * changes. Shares the review-store (and {@link useReviewActions})
 * with the inspector's document-review facet, so stepping / accepting /
 * rejecting here and there can never disagree.
 *
 * Keyboard (active while the bar is visible and focus is in the editor
 * or on the bar, never in the chat composer or a form field). The bindings
 * below are the DEFAULTS; each is a registry entry (`acceptSuggestion`,
 * `rejectSuggestion`, `previousSuggestion`, `nextSuggestion`) that the user
 * can rebind, so the handler matches the effective binding rather than a
 * hardcoded chord:
 *   Alt+Enter        accept the focused change and advance
 *   Alt+Shift+Enter  reject the focused change and advance
 *   Alt+ArrowUp      focus the previous change
 *   Alt+ArrowDown    focus the next change
 *
 * Alt (not Cmd/Ctrl) is the DEFAULT because folio binds Mod+Enter to a document-level
 * page break in the capture phase and Mod+Backspace to delete-backward;
 * Alt+Enter, Alt+Shift+Enter and Alt+ArrowUp/Down are all unbound.
 * Reject deliberately avoids Alt+Backspace: that IS macOS delete-word
 * inside the editor, so claiming it would destructively reject a
 * suggestion when a user only meant to delete a word mid-review.
 * Alt+Shift+Enter does not collide with folio's hard break (plain
 * Shift+Enter, no Alt). The listener still runs in the capture phase so
 * it wins over any editor default before the editor can act.
 */

import { use, useRef } from "react";
import type { RefObject } from "react";

import { matchesKeyboardEvent } from "@tanstack/react-hotkeys";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import type { DocxEditorRef } from "@stll/folio-react";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import {
  useExternalSyncEffect,
  useLatestCallback,
  useMountEffect,
} from "@stll/ui/effects";
import { ChevronDownIcon, ChevronUpIcon } from "@stll/ui/icons";
import { OVERLAY_LAYER_CLASS_NAMES } from "@stll/ui/overlay-layer";
import { ReviewDecisionActions } from "@stll/ui/review-decision-actions";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { AcceptAllButton } from "@/components/ai-suggestions/accept-all-button";
import { DOCKED_COMPOSER_WIDTH_CLASS } from "@/components/ai-suggestions/composer-geometry";
import { reviewSessionKey } from "@/components/ai-suggestions/playbook-review-store";
import {
  getReviewBarAction,
  getReviewBarFocusTarget,
  getReviewBarPosition,
  groupReviewChanges,
  orderSuggestionsByDocumentPosition,
  reviewBarHeading,
  reviewChangeStatus,
} from "@/components/ai-suggestions/review-bar.logic";
import type { ReviewChange } from "@/components/ai-suggestions/review-bar.logic";
import { showReviewInspector } from "@/components/ai-suggestions/review-inspector";
import { describeSuggestionChange } from "@/components/ai-suggestions/review-operation-labels";
import type { SuggestionChange } from "@/components/ai-suggestions/review-operation-labels";
import {
  findLiveSuggestion,
  getReviewFocusedId,
  useReviewStore,
} from "@/components/ai-suggestions/review-store";
import type { ReviewSuggestion } from "@/components/ai-suggestions/review-store";
import { useFolioDocumentBlocks } from "@/components/ai-suggestions/use-folio-document-blocks";
import { useReviewActions } from "@/components/ai-suggestions/use-review-actions";
import { useReviewChangeSummary } from "@/components/ai-suggestions/use-review-change-summary";
import { WaitingForDocxDocument } from "@/components/chat/chat-approval-context";
import {
  DockedChatSurface,
  useDockedChatSlot,
} from "@/components/chat/docked-chat-stack";
import type {
  DocxEditBlockReason,
  DocxEditModeResult,
} from "@/components/docx/docx-browser-editor.logic";
import { useFormatHotkey } from "@/hooks/use-hydration-safe-hotkey-platform";
import { detached } from "@/lib/detached";
import { useEffectiveHotkey } from "@/lib/use-effective-shortcuts";

const EMPTY_SUGGESTIONS: readonly ReviewSuggestion[] = [];

const isPending = (change: ReviewChange): boolean =>
  reviewChangeStatus(change) === "pending";

type ReviewBarProps = {
  entityId: string;
  persistence:
    | { type: "local" }
    | { type: "workspace"; workspaceId: string; fileFieldId: string };
  docxEditorRef: RefObject<DocxEditorRef | null>;
  /** Whether the editor currently accepts edit operations. */
  docxEditable: boolean;
  /**
   * Why this document cannot be put into edit mode, when it cannot. `unsafe`
   * is the verdict that does not pass: the bar then offers reading, not
   * applying, rather than buttons whose click cannot land.
   */
  applyBlockReason?: DocxEditBlockReason | null;
  requestDocxEditMode?: (() => Promise<DocxEditModeResult>) | undefined;
};

export const ReviewBar = ({
  entityId,
  persistence,
  docxEditorRef,
  docxEditable,
  applyBlockReason = null,
  requestDocxEditMode,
}: ReviewBarProps) => {
  const t = useTranslations();
  // An enabled decision can itself start opening the stored draft. Keep
  // its owner alive through that transition and gate only new decisions.
  const waiting = use(WaitingForDocxDocument);
  const reviewSlot = useDockedChatSlot("review");
  const formatHotkey = useFormatHotkey();
  // Effective (user-rebindable) bindings for the four review shortcuts. The
  // capture-phase handler below matches against these, and the tooltips render
  // them, so a rebind changes both behavior and the discoverable hint. These
  // are keyboard tokens (⌥↵ / Alt+Enter), not translatable prose.
  const acceptHotkey = useEffectiveHotkey("acceptSuggestion");
  const rejectHotkey = useEffectiveHotkey("rejectSuggestion");
  const prevHotkey = useEffectiveHotkey("previousSuggestion");
  const nextHotkey = useEffectiveHotkey("nextSuggestion");
  // `?? EMPTY_SUGGESTIONS` shares one module-level array for no-session
  // reads so useSyncExternalStore doesn't loop on a fresh `[]` each call.
  const storeSuggestions =
    useReviewStore((state) => state.sessions[entityId]) ?? EMPTY_SUGGESTIONS;
  // Reading order, not hydration order: the stepper walks the document top to
  // bottom the way the reviewer does. Read once the editor is readable; until
  // then the session is passed through untouched.
  const sourceKey =
    persistence.type === "workspace"
      ? reviewSessionKey(entityId, persistence.fileFieldId)
      : entityId;
  const documentBlocks = useFolioDocumentBlocks(
    docxEditorRef,
    !waiting && storeSuggestions.length > 0 ? sourceKey : null,
  );
  // The replacement can have a different paragraph order. Keep the row
  // in place, but do not act on it until the new snapshot is ready.
  const disabled = waiting || documentBlocks.length === 0;
  const changes = groupReviewChanges(
    orderSuggestionsByDocumentPosition(storeSuggestions, documentBlocks),
    documentBlocks,
  );
  const focusedId = useReviewStore((state) =>
    getReviewFocusedId(state, entityId),
  );
  const setFocusedId = useReviewStore((state) => state.setFocusedId);
  const {
    applyMode,
    setApplyMode,
    acceptChange,
    rejectChange,
    acceptAll,
    revertChange,
    continueDraft,
    navigateTo,
  } = useReviewActions({
    entityId,
    persistence,
    docxEditorRef,
    docxEditable,
    requestDocxEditMode,
  });

  const pendingChanges = changes.filter(isPending);
  const { activeIndex, current, total } = getReviewBarPosition(
    changes,
    focusedId,
  );
  const activeChange = changes.at(activeIndex);
  const activeAction =
    activeChange === undefined ? "busy" : getReviewBarAction(activeChange);

  // The first proposed edit must be visible in the document as soon as the
  // review controls appear. Without this, the bar says "1 / n" but Folio has
  // no focused id, so it renders only generic underlines rather than the
  // exact struck-through/replacement pair the reviewer is about to resolve.
  const focusTargetId = getReviewBarFocusTarget(changes, focusedId);
  useExternalSyncEffect(() => {
    if (!disabled && focusTargetId !== null) {
      setFocusedId(entityId, focusTargetId);
    }
  }, [disabled, entityId, focusTargetId, setFocusedId]);

  const focusAt = useLatestCallback((index: number) => {
    const change = changes.at(index);
    if (change) {
      navigateTo(change);
    }
  });

  const goPrev = useLatestCallback(() => {
    focusAt(activeIndex <= 0 ? 0 : activeIndex - 1);
  });

  const goNext = useLatestCallback(() => {
    focusAt(Math.min(total - 1, activeIndex + 1));
  });

  // Guards against a second acceptance starting while the current one is
  // still applying (rapid Alt+Enter / double-click), which would otherwise
  // apply the same stale change twice before the store settles.
  const acceptBusyRef = useRef(false);
  const acceptAndAdvance = useLatestCallback(async () => {
    if (disabled || acceptBusyRef.current) {
      return;
    }
    const target = changes.at(activeIndex);
    if (target === undefined || !isPending(target)) {
      return;
    }
    // Capture the neighbour BEFORE accepting: after accept the target
    // leaves the pending queue, so the "next" to park on is the change that
    // followed it (or the one before, at the end of the list).
    const next = changes.at(activeIndex + 1);
    acceptBusyRef.current = true;
    // `.finally` (not try/finally): a try-without-catch trips the React
    // Compiler's HIR lowering and bails the component out of optimization.
    await acceptChange(target).finally(() => {
      acceptBusyRef.current = false;
    });
    // A failed unlock releases the claim. Keep the same change selected
    // for the next press instead of advancing past it.
    const live = useReviewStore.getState().sessions[entityId];
    if (
      next &&
      next.id !== target.id &&
      target.members.some(
        (item) => findLiveSuggestion(live, item.id)?.status === "accepted",
      )
    ) {
      navigateTo(next);
    }
  });

  const rejectAndAdvance = useLatestCallback(() => {
    if (disabled) {
      return;
    }
    const target = changes.at(activeIndex);
    if (target === undefined || !isPending(target)) {
      return;
    }
    const next = changes.at(activeIndex + 1);
    rejectChange(target);
    if (next && next.id !== target.id) {
      navigateTo(next);
    }
  });

  // The reasoning behind a proposal lives on its card in the review panel.
  // Bring that panel forward and park it on this change rather than
  // restating the argument on a bar that has room for one line.
  const showWhy = useLatestCallback(() => {
    const target = changes.at(activeIndex);
    if (target === undefined) {
      return;
    }
    setFocusedId(entityId, target.id);
    showReviewInspector(entityId);
  });

  const revertActive = useLatestCallback(() => {
    const target = changes.at(activeIndex);
    if (target === undefined || getReviewBarAction(target) !== "revert") {
      return;
    }
    revertChange(target);
  });

  const handleKeyDown = useLatestCallback((event: KeyboardEvent) => {
    if (disabled || total === 0 || !shouldHandleReviewShortcut()) {
      return;
    }
    // Match against the effective bindings. `matchesKeyboardEvent` compares
    // modifiers exactly, so accept (default Alt+Enter) and reject (default
    // Alt+Shift+Enter) stay distinct even though they share the Enter key, and
    // a stray Shift can never turn one into the other.
    if (matchesKeyboardEvent(event, rejectHotkey)) {
      if (activeAction !== "resolve") {
        return;
      }
      claimShortcut(event);
      rejectAndAdvance();
      return;
    }
    if (matchesKeyboardEvent(event, acceptHotkey)) {
      if (activeAction !== "resolve") {
        return;
      }
      claimShortcut(event);
      detached(acceptAndAdvance(), "review-bar.accept-and-advance");
      return;
    }
    if (matchesKeyboardEvent(event, prevHotkey)) {
      claimShortcut(event);
      goPrev();
      return;
    }
    if (matchesKeyboardEvent(event, nextHotkey)) {
      claimShortcut(event);
      goNext();
    }
  });

  // Capture-phase document listener so the shortcuts win over any editor
  // default before the editor can act. Registered once; `handleKeyDown`
  // reads the latest state on each call.
  useMountEffect(() => {
    document.addEventListener("keydown", handleKeyDown, { capture: true });
    return () => {
      document.removeEventListener("keydown", handleKeyDown, { capture: true });
    };
  });

  if (total === 0) {
    return null;
  }

  const bar = (
    <div
      aria-label={t("docxReview.barLabel")}
      data-docx-review-bar=""
      inert={disabled}
      aria-disabled={disabled}
      className={cn(
        // The bar is its own container: it is docked over a document on one
        // surface and inside a 320px inspector pane on another, and what it
        // can show depends on the width it actually got, not on the width of
        // whatever it floats over.
        "text-popover-foreground border-foreground/15 @container/review-bar pointer-events-auto flex items-center gap-1 rounded-2xl border py-0.5 ps-1.5 pe-1",
        reviewSlot === null
          ? cn(
              "absolute start-1/2 bottom-24 -translate-x-1/2",
              OVERLAY_LAYER_CLASS_NAMES["chrome-raised"],
              DOCKED_COMPOSER_WIDTH_CLASS,
            )
          : "relative w-full",
        "bg-(--doc-float-surface) [--doc-float-surface:var(--color-white)] dark:[--doc-float-surface:var(--popover)]",
        "shadow-floating-ring",
        disabled && "opacity-50",
        "animate-in fade-in-0 slide-in-from-bottom-1 motion-reduce:animate-none",
      )}
      role="toolbar"
    >
      {activeChange !== undefined && (
        <ChangeLabel
          change={activeChange}
          onActivate={() => navigateTo(activeChange)}
        />
      )}
      <span className="text-muted-foreground min-w-14 px-1 text-center text-xs font-medium tabular-nums">
        {t("common.stepProgress", {
          current: String(current),
          total: String(total),
        })}
      </span>
      <Button
        aria-label={t("common.previous")}
        disabled={activeIndex <= 0}
        disabledReason={t("docxReview.firstChangeReached")}
        onClick={goPrev}
        size="icon-sm"
        tooltip={`${t("common.previous")} · ${formatHotkey(prevHotkey)}`}
        variant="ghost"
      >
        <ChevronUpIcon className="size-4" />
      </Button>
      <Button
        aria-label={t("common.next")}
        disabled={activeIndex >= changes.length - 1}
        disabledReason={t("docxReview.lastChangeReached")}
        onClick={goNext}
        size="icon-sm"
        tooltip={`${t("common.next")} · ${formatHotkey(nextHotkey)}`}
        variant="ghost"
      >
        <ChevronDownIcon className="size-4" />
      </Button>
      <Button
        className="text-muted-foreground hover:text-foreground h-7 px-2"
        onClick={showWhy}
        size="sm"
        variant="ghost"
      >
        {t("inspector.review.why")}
      </Button>
      <span aria-hidden="true" className="bg-border mx-0.5 h-5 w-px" />
      {applyBlockReason === "unsafe" && (
        // Folio cannot rewrite this DOCX, so no accept can land. Say that once,
        // quietly, instead of offering buttons whose click does nothing.
        <span className="text-muted-foreground px-1 text-xs">
          {t("docxReview.readOnlyNotice")}
        </span>
      )}
      {activeChange?.members[0].resumedFromDraft === true &&
        continueDraft !== null && (
          <Button onClick={continueDraft} size="xs" variant="ghost">
            {t("inspector.review.continueDraft")}
          </Button>
        )}
      {applyBlockReason !== "unsafe" && activeAction === "revert" && (
        <ReviewDecisionActions
          onRevert={revertActive}
          // Unlike accept/reject, revert keeps its label at every width: it is
          // the only action in this state and a ghost button with a hidden
          // label would collapse to nothing.
          revertLabel={t("docxReview.revert")}
          size="xs"
          state="accepted"
        />
      )}
      {applyBlockReason !== "unsafe" &&
        activeAction !== "revert" &&
        activeAction !== "resolved" && (
          <ReviewDecisionActions
            acceptLabel={
              <span className="@max-[30rem]/review-bar:hidden">
                {t("common.accept")}
              </span>
            }
            acceptTooltip={`${t("common.accept")} · ${formatHotkey(acceptHotkey)}`}
            onAccept={() => {
              detached(acceptAndAdvance(), "review-bar.accept-and-advance");
            }}
            onReject={rejectAndAdvance}
            rejectLabel={
              <span className="@max-[30rem]/review-bar:hidden">
                {t("docxReview.reject")}
              </span>
            }
            rejectTooltip={`${t("docxReview.reject")} · ${formatHotkey(rejectHotkey)}`}
            size="xs"
            applyingReason={t("docxReview.applyingReviewDecision")}
            state={activeAction === "busy" ? "applying" : "pending"}
          />
        )}
      {applyBlockReason !== "unsafe" && pendingChanges.length > 0 && (
        <AcceptAllButton
          className="h-7 px-2.5 text-xs"
          onAcceptAll={async (rows) => {
            if (!disabled) {
              await acceptAll(rows);
            }
          }}
          pendingChanges={pendingChanges}
          size="sm"
          variant="ghost"
        >
          <span className="@max-[30rem]/review-bar:hidden">
            {t("docxReview.acceptAll")}
          </span>
        </AcceptAllButton>
      )}
      {applyBlockReason !== "unsafe" && (
        <>
          <span aria-hidden="true" className="bg-border mx-0.5 h-5 w-px" />
          <Select
            onValueChange={(value) => {
              if (value === "tracked-changes" || value === "direct") {
                setApplyMode(value);
              }
            }}
            value={applyMode}
          >
            <SelectTrigger
              aria-label={t("docxReview.applyAs")}
              className="hover:bg-muted h-7 w-auto max-w-64 min-w-0 justify-between gap-1 rounded-full border-0 bg-transparent px-2 text-xs font-medium @max-[26rem]/review-bar:max-w-36"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="tracked-changes">
                {t("docxReview.applyTracked")}
              </SelectItem>
              <SelectItem value="direct">
                {t("docxReview.applyDirect")}
              </SelectItem>
            </SelectPopup>
          </Select>
        </>
      )}
    </div>
  );
  // With a composer on this host the pill docks in its column, on the bar;
  // a host without one (chat off) keeps it over the document's foot.
  return reviewSlot === null ? (
    bar
  ) : (
    <DockedChatSurface slot="review">{bar}</DockedChatSurface>
  );
};

type ChangeLabelProps = {
  change: ReviewChange;
  onActivate: () => void;
};

/**
 * What the reviewer is about to decide, in two lines.
 *
 * The issue on top, because that is the reason the change exists: a review
 * finding's title, or — for a change the chat proposed, which has no finding —
 * what the change does. The wording that would land underneath it, quietly,
 * because the reviewer needs to recognise it, not read it here; the panel card
 * and the document's own redline carry the full text. A deletion run lands no
 * wording, and its heading already names every paragraph it removes.
 */
const ChangeLabel = ({ change, onActivate }: ChangeLabelProps) => {
  const summarize = useReviewChangeSummary();
  const heading = summarize(reviewBarHeading(change));
  const wording = (() => {
    switch (change.type) {
      case "single": {
        const operation = change.members[0].pendingOperation;
        return operation === null ? null : describeSuggestionChange(operation);
      }
      case "deletionRun":
        return null;
      default:
        change satisfies never;
        return panic(`Unhandled review change: ${String(change)}`);
    }
  })();

  return (
    <Button
      className="min-w-0 flex-1 @max-[24rem]/review-bar:hidden"
      onClick={onActivate}
      // The heading truncates to one line; the tooltip keeps all of it.
      tooltip={heading}
      variant="plain"
    >
      <span className="hover:bg-muted block min-w-0 flex-1 rounded-md px-1.5 py-0.5">
        <TruncatedText
          className="text-foreground text-xs font-medium"
          hint={false}
          render={<BidiText as="span" />}
        >
          {heading}
        </TruncatedText>
        {wording !== null && <SuggestionChangeLine change={wording} />}
      </span>
    </Button>
  );
};

/** The wording an accept would land, in the reader's language. */
const SuggestionChangeLine = ({
  change,
}: {
  change: NonNullable<SuggestionChange>;
}) => {
  const t = useTranslations();
  const text = (() => {
    switch (change.type) {
      case "replacement":
        return t("docxReview.change.replacement", {
          find: change.find,
          replace: change.replace,
        });
      case "text":
        return change.text;
      case "message":
        return t(change.key);
      default:
        change satisfies never;
        return panic(`Unhandled change: ${String(change)}`);
    }
  })();

  return (
    <TruncatedText
      className="text-muted-foreground text-2xs leading-4"
      render={<BidiText as="span" />}
    >
      {text}
    </TruncatedText>
  );
};

const claimShortcut = (event: KeyboardEvent) => {
  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation();
};

/**
 * Whether a review keyboard shortcut should act on the current focus.
 * Fires while the document editor has focus (the Word model) or focus
 * is on the bar itself; never while typing in the chat composer or any
 * other text input / rich editor.
 */
const shouldHandleReviewShortcut = (): boolean => {
  const el = document.activeElement;
  // No focused element (or focus on the body): the bar is the only relevant
  // surface, so claim the shortcut.
  if (!(el instanceof HTMLElement) || el === document.body) {
    return true;
  }
  // Positive scoping (per review): only fire when focus is inside the DOCX
  // editor — the Word model, where shortcuts must work while typing in the
  // document — or on the review bar's own controls. Focus anywhere else
  // (chat composer, sidebar, dialogs, nav, unrelated buttons/links) is left
  // to that surface.
  return (
    el.closest(".folio-docx-preview") !== null ||
    el.closest("[data-docx-review-bar]") !== null
  );
};
