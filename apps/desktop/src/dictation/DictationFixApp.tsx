import { useRef, useState } from "react";
import type { RefObject } from "react";

import { invoke } from "@tauri-apps/api/core";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { createCoalescedDrain } from "@stll/concurrency/coalesced-drain";
import { Button } from "@stll/ui/button";
import {
  useExternalSyncEffect,
  useLatestCallback,
  useLayoutSyncEffect,
  useMountEffect,
} from "@stll/ui/effects";
import { Field, FieldLabel } from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { ArrowRightIcon, XIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { ScrollArea } from "@stll/ui/scroll-area";
import { Textarea } from "@stll/ui/textarea";
import { TruncatedText } from "@stll/ui/truncated-text";

import { subscribeDesktopEvent } from "../shared/desktop-events";
import { isImeComposing } from "../shared/ime";
import {
  DESKTOP_TELEMETRY_ERROR_CODES,
  DESKTOP_TELEMETRY_OPERATIONS,
  DESKTOP_TELEMETRY_WINDOWS,
  rejectionReason,
  reportDesktopError,
} from "../telemetry/desktop-telemetry";
import {
  dismissalKey,
  hasUnsavedEdits,
  isFixDiff,
  isFixManySaved,
  isFixRequest,
  isFixSaved,
  pairKey,
} from "./dictation-fix";
import type {
  FixDiff,
  FixPair,
  FixRefusal,
  FixRequest,
  PanelMode,
} from "./dictation-fix";

/** Mirrors `CHANGED_EVENT` in `dictation_fix.rs`; payload-free. */
const FIX_CHANGED_EVENT = "dictation-fix-changed";
/** Mirrors `WIDTH` in `dictation_fix.rs`. */
const FIX_WINDOW_WIDTH = 440;
/** Mirrors `MAX_LAST_WORDS` in `dictation_fix.rs`. */
const MAX_LAST_WORDS = 400;
const DIFF_TIMEOUT_MS = 2500;
const STATUS_ANNOUNCE_DELAY_MS = 350;
const EMPTY_DIFF: FixDiff = {
  pairs: [],
  tooLarge: false,
  tooLongRun: false,
  unrememberable: false,
};

const panelMode = (request: FixRequest | null): PanelMode => {
  if (request === null) {
    return "loading";
  }
  if (request.selection !== null) {
    return "selection";
  }
  if (request.lastText !== null) {
    return "lastDictation";
  }
  return "nothing";
};

type DiffState = {
  failed: boolean;
  result: FixDiff;
  text: string;
};

/**
 * The panel that fixes the spelling of dictated words: the words selected
 * in the app the speaker works in, or else the last dictation to edit
 * directly while stella extracts the changed words. Saving teaches stella
 * the fixes; the native side closes the panel then.
 */
const DictationFixApp = () => {
  const t = useTranslations("dictation.fixPanel");
  const [request, setRequest] = useState<FixRequest | null>(null);
  const [edited, setEdited] = useState("");
  const [diffState, setDiffState] = useState<DiffState>({
    failed: false,
    result: EMPTY_DIFF,
    text: "",
  });
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [focusTicket, setFocusTicket] = useState(0);
  const [outcome, setOutcome] = useState<Outcome>({ status: "editing" });
  const panelRef = useRef<HTMLElement>(null);
  const rowsScrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const replacementRef = useRef<HTMLInputElement>(null);
  const modeRef = useRef<PanelMode>("loading");
  const selectionRef = useRef<string | null>(null);
  const originalRef = useRef<string | null>(null);
  const editedRef = useRef("");
  const fromRef = useRef("");
  const toRef = useRef("");
  const dismissedRef = useRef<ReadonlySet<string>>(new Set());
  const diffStateRef = useRef<DiffState>({
    failed: false,
    result: EMPTY_DIFF,
    text: "",
  });
  const diffSeq = useRef(0);
  const submitSeqRef = useRef(0);
  const pendingDiffRef = useRef<{
    promise: Promise<FixDiff | null>;
    text: string;
  } | null>(null);
  const closingRef = useRef(false);
  // Set before the first await, so a second submit cannot start a save
  // while one runs.
  const saving = useRef(false);
  const locked = outcome.status === "saving";

  const mode = panelMode(request);
  const displayedDiff = diffState.failed ? EMPTY_DIFF : diffState.result;
  const diffPending =
    mode === "lastDictation" && diffState.text !== edited && !diffState.failed;
  const visibleRows = displayedDiff.pairs.filter(
    (pair) => !dismissed.has(dismissalKey(pair)),
  );
  const canSaveSingle = !locked && canSubmitSingle(from, to);
  const canSaveMany = canSubmitMany({
    diffFailed: diffState.failed,
    edited,
    lastText: request?.lastText ?? null,
    locked,
    visibleRowCount: visibleRows.length,
  });

  const commitDiffState = (next: DiffState) => {
    diffStateRef.current = next;
    setDiffState(next);
  };

  useMountEffect(() => {
    let disposed = false;
    const hasEdits = () =>
      hasUnsavedEdits({
        edited: editedRef.current,
        from: fromRef.current,
        mode: modeRef.current,
        original: originalRef.current,
        selection: selectionRef.current,
        to: toRef.current,
      });
    const read = async (keepEdits: boolean) => {
      if (keepEdits && hasEdits()) {
        return;
      }
      const next = await fetchFixRequest();
      if (disposed || (keepEdits && hasEdits())) {
        return;
      }
      closingRef.current = false;
      diffSeq.current += 1;
      submitSeqRef.current += 1;
      pendingDiffRef.current = null;
      modeRef.current = panelMode(next);
      selectionRef.current = next.selection;
      originalRef.current = next.lastText;
      editedRef.current = next.lastText ?? "";
      fromRef.current = next.selection ?? "";
      toRef.current = next.selection ?? "";
      dismissedRef.current = new Set();
      setRequest(next);
      setEdited(next.lastText ?? "");
      commitDiffState({
        failed: false,
        result: EMPTY_DIFF,
        text: next.lastText ?? "",
      });
      setDismissed(new Set());
      setFrom(next.selection ?? "");
      setTo(next.selection ?? "");
      setOutcome({ status: "editing" });
      if (next.selection !== null || next.lastText !== null) {
        setFocusTicket((n) => n + 1);
      }
    };
    const stopListening = subscribeDesktopEvent({
      event: FIX_CHANGED_EVENT,
      handler: () => {
        void read(true);
      },
      onError: reportFailure,
    });
    void read(false);
    return () => {
      disposed = true;
      stopListening();
    };
  });

  const handleClose = useFixClose(closingRef, submitSeqRef);

  useEscapeToClose(handleClose);
  useFixWindowSize({
    depsKey: `${mode}:${visibleRows.length}:${String(displayedDiff.tooLongRun)}:${String(displayedDiff.tooLarge)}:${String(displayedDiff.unrememberable)}:${outcome.status}`,
    panelRef,
    rowsScrollRef,
  });
  useFixPanelFocus({ focusTicket, mode, replacementRef, textareaRef });

  const requestDiff = async (original: string, nextText: string) => {
    const seq = ++diffSeq.current;
    const promise = runDiffRequest({
      commitDiffState,
      diffSeq,
      nextText,
      original,
      pendingDiffRef,
      saving,
      seq,
      setOutcome,
    });
    pendingDiffRef.current = { promise, text: nextText };
    return await promise;
  };

  const handleEditedChange = (nextText: string) => {
    editedRef.current = nextText;
    setEdited(nextText);
    setOutcome({ status: "editing" });
    const original = originalRef.current;
    if (original === null) {
      return;
    }
    void requestDiff(original, nextText);
  };

  const dismissRow = (pair: FixPair, index: number) => {
    const next = new Set(dismissedRef.current);
    next.add(dismissalKey(pair));
    dismissedRef.current = next;
    setDismissed(next);
    setOutcome({ status: "editing" });
    focusAfterDismiss(rowsScrollRef, textareaRef, index);
  };

  const saveSingle = async () => {
    if (saving.current || readFlag(closingRef) || !canSaveSingle) {
      return;
    }
    await executeSave({
      action: async () => await saveSingleFix(from, to),
      diffSeq,
      pendingDiffRef,
      saving,
      setFocusTicket,
      setOutcome,
    });
  };

  const saveMany = async () => {
    const original = originalRef.current;
    if (saving.current || readFlag(closingRef) || original === null) {
      return;
    }
    const targetText = editedRef.current;
    const mySeq = ++submitSeqRef.current;
    if (targetText === original) {
      return;
    }
    const resolved = await waitForTargetDiff({
      closingRef,
      diffStateRef,
      editedRef,
      mySeq,
      original,
      pendingDiffRef,
      requestDiff,
      submitSeqRef,
      targetText,
    });
    if (
      readFlag(saving) ||
      readFlag(closingRef) ||
      submitSeqRef.current !== mySeq ||
      editedRef.current !== targetText ||
      resolved === null
    ) {
      return;
    }
    const pairsToSave = resolved.pairs.filter(
      (pair) => !dismissedRef.current.has(dismissalKey(pair)),
    );
    if (pairsToSave.length === 0) {
      return;
    }
    await executeSave({
      action: async () => await saveManyFixes(pairsToSave),
      diffSeq,
      pendingDiffRef,
      saving,
      setFocusTicket,
      setOutcome,
    });
  };

  const statusAnnouncement = useDebouncedStatus(
    buildStatusAnnouncement({
      displayedDiff,
      t,
      visibleRowCount: visibleRows.length,
    }),
  );

  return (
    <main
      className="dictation-fix-window bg-background text-foreground flex max-h-dvh flex-col gap-3 overflow-hidden rounded-2xl border p-4"
      ref={panelRef}
    >
      <Form
        className="min-h-0 flex-1"
        density="snug"
        onSubmit={(event) => {
          event.preventDefault();
          if (mode === "lastDictation") {
            void saveMany();
          } else {
            void saveSingle();
          }
        }}
      >
        <FixPanelHeader
          lastTextTruncated={request?.lastTextTruncated === true}
          mode={mode}
        />

        {mode === "lastDictation" ? (
          <LastDictationSection
            diff={displayedDiff}
            diffPending={diffPending}
            edited={edited}
            locked={locked}
            onDismiss={dismissRow}
            onEditedChange={handleEditedChange}
            onSubmit={() => {
              void saveMany();
            }}
            outcome={outcome}
            rowsScrollRef={rowsScrollRef}
            statusAnnouncement={statusAnnouncement}
            textareaRef={textareaRef}
            visibleRows={visibleRows}
          />
        ) : null}

        {mode === "selection" || mode === "nothing" ? (
          <SingleFixFields
            from={from}
            locked={locked}
            mode={mode}
            onFromChange={(value) => {
              fromRef.current = value;
              setFrom(value);
              setOutcome({ status: "editing" });
            }}
            onToChange={(value) => {
              toRef.current = value;
              setTo(value);
              setOutcome({ status: "editing" });
            }}
            replacementRef={replacementRef}
            to={to}
          />
        ) : null}

        <OutcomeLine outcome={outcome} />

        <FixPanelFooter
          canSaveMany={canSaveMany}
          canSaveSingle={canSaveSingle}
          locked={locked}
          mode={mode}
          onCancel={handleClose}
          visibleRowCount={visibleRows.length}
        />
      </Form>
    </main>
  );
};

const readFlag = (ref: RefObject<boolean>) => ref.current;

const canSubmitSingle = (from: string, to: string) =>
  from.trim() !== "" && to.trim() !== "" && to.trim() !== from.trim();

const canSubmitMany = ({
  diffFailed,
  edited,
  lastText,
  locked,
  visibleRowCount,
}: {
  diffFailed: boolean;
  edited: string;
  lastText: string | null;
  locked: boolean;
  visibleRowCount: number;
}) =>
  !locked &&
  (visibleRowCount > 0 ||
    (diffFailed && lastText !== null && edited !== lastText));

const useFixClose = (
  closingRef: RefObject<boolean>,
  submitSeqRef: RefObject<number>,
) =>
  useLatestCallback(() => {
    submitSeqRef.current += 1;
    closingRef.current = true;
    void close().then((closed) => {
      if (!closed) {
        closingRef.current = false;
      }
      return;
    });
  });

const executeSave = async ({
  action,
  diffSeq,
  pendingDiffRef,
  saving,
  setFocusTicket,
  setOutcome,
}: {
  action: () => Promise<Outcome>;
  diffSeq: RefObject<number>;
  pendingDiffRef: RefObject<{
    promise: Promise<FixDiff | null>;
    text: string;
  } | null>;
  saving: RefObject<boolean>;
  setFocusTicket: (update: (current: number) => number) => void;
  setOutcome: (next: Outcome) => void;
}) => {
  diffSeq.current += 1;
  pendingDiffRef.current = null;
  saving.current = true;
  setOutcome({ status: "saving" });
  try {
    const nextOutcome = await action();
    setOutcome(nextOutcome);
    if (needsRefocusAfterSave(nextOutcome)) {
      setFocusTicket((n) => n + 1);
    }
  } finally {
    saving.current = false;
  }
};

const runDiffRequest = async ({
  commitDiffState,
  diffSeq,
  nextText,
  original,
  pendingDiffRef,
  saving,
  seq,
  setOutcome,
}: {
  commitDiffState: (next: DiffState) => void;
  diffSeq: RefObject<number>;
  nextText: string;
  original: string;
  pendingDiffRef: RefObject<{
    promise: Promise<FixDiff | null>;
    text: string;
  } | null>;
  saving: RefObject<boolean>;
  seq: number;
  setOutcome: (next: Outcome | ((current: Outcome) => Outcome)) => void;
}): Promise<FixDiff | null> => {
  const result = await invokeDiffWithTimeout(original, nextText);
  if (seq !== diffSeq.current || readFlag(saving)) {
    return null;
  }
  pendingDiffRef.current = null;
  if (result !== null) {
    commitDiffState({ failed: false, result, text: nextText });
    setOutcome((current) =>
      current.status === "diffFailed" ? { status: "editing" } : current,
    );
    return result;
  }
  reportFailure();
  commitDiffState({ failed: true, result: EMPTY_DIFF, text: nextText });
  setOutcome({ status: "diffFailed" });
  return null;
};

const fetchFixRequest = async (): Promise<FixRequest> => {
  const result = await Result.tryPromise(async () =>
    invoke<unknown>("dictation_fix_get_state"),
  );
  if (Result.isOk(result) && isFixRequest(result.value)) {
    return result.value;
  }
  if (Result.isError(result)) {
    reportFailure();
  }
  return { lastText: null, lastTextTruncated: false, selection: null };
};

const needsRefocusAfterSave = (outcome: Outcome) =>
  outcome.status === "refusedAt" ||
  outcome.status === "refused" ||
  outcome.status === "notSaved";

const focusAfterDismiss = (
  rowsScrollRef: RefObject<HTMLDivElement | null>,
  textareaRef: RefObject<HTMLTextAreaElement | null>,
  index: number,
) => {
  requestAnimationFrame(() => {
    const buttons =
      rowsScrollRef.current?.querySelectorAll<HTMLButtonElement>(
        "[data-dismiss-row]",
      );
    const nextButton = buttons?.item(index) ?? null;
    if (nextButton !== null) {
      nextButton.focus();
    } else {
      textareaRef.current?.focus();
    }
  });
};

const waitForTargetDiff = async ({
  closingRef,
  diffStateRef,
  editedRef,
  mySeq,
  original,
  pendingDiffRef,
  requestDiff,
  submitSeqRef,
  targetText,
}: {
  closingRef: RefObject<boolean>;
  diffStateRef: RefObject<DiffState>;
  editedRef: RefObject<string>;
  mySeq: number;
  original: string;
  pendingDiffRef: RefObject<{
    promise: Promise<FixDiff | null>;
    text: string;
  } | null>;
  requestDiff: (original: string, nextText: string) => Promise<FixDiff | null>;
  submitSeqRef: RefObject<number>;
  targetText: string;
}): Promise<FixDiff | null> => {
  while (!readFlag(closingRef) && submitSeqRef.current === mySeq) {
    let resolved: FixDiff | null;
    if (
      diffStateRef.current.text === targetText &&
      !diffStateRef.current.failed
    ) {
      resolved = diffStateRef.current.result;
    } else if (pendingDiffRef.current?.text === targetText) {
      resolved = await pendingDiffRef.current.promise;
    } else {
      resolved = await requestDiff(original, targetText);
    }
    if (
      readFlag(closingRef) ||
      submitSeqRef.current !== mySeq ||
      editedRef.current !== targetText
    ) {
      return null;
    }
    if (resolved !== null) {
      return resolved;
    }
    if (pendingDiffRef.current?.text === targetText) {
      continue;
    }
    return null;
  }
  return null;
};

const buildStatusAnnouncement = ({
  displayedDiff,
  t,
  visibleRowCount,
}: {
  displayedDiff: FixDiff;
  t: ReturnType<typeof useTranslations<"dictation.fixPanel">>;
  visibleRowCount: number;
}) =>
  [
    visibleRowCount > 0 ? t("changesFound", { count: visibleRowCount }) : "",
    displayedDiff.tooLongRun ? t("tooLongRun") : "",
    displayedDiff.tooLarge ? t("tooLarge") : "",
    displayedDiff.unrememberable ? t("unrememberable") : "",
  ]
    .filter(Boolean)
    .join(" ");

const FixPanelHeader = ({
  lastTextTruncated,
  mode,
}: {
  lastTextTruncated: boolean;
  mode: PanelMode;
}) => {
  const t = useTranslations("dictation.fixPanel");
  return (
    <div className="flex shrink-0 flex-col gap-0.5">
      <p className="text-sm font-medium">
        {mode === "lastDictation" ? t("titleLast") : t("title")}
      </p>
      {mode === "lastDictation" && lastTextTruncated ? (
        <p className="text-muted-foreground text-xs" data-slot="fix-truncated">
          {t("truncated", { count: MAX_LAST_WORDS })}
        </p>
      ) : null}
      {mode === "nothing" ? (
        <p className="text-muted-foreground text-xs">{t("nothing")}</p>
      ) : null}
    </div>
  );
};

const useDebouncedStatus = (text: string) => {
  const [announced, setAnnounced] = useState("");
  useExternalSyncEffect(() => {
    const timer = window.setTimeout(
      () => {
        setAnnounced(text);
      },
      text === "" ? 0 : STATUS_ANNOUNCE_DELAY_MS,
    );
    return () => {
      window.clearTimeout(timer);
    };
  }, [text]);
  return text === "" ? "" : announced;
};

const useEscapeToClose = (onClose: () => void) => {
  useExternalSyncEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (isImeComposing(event)) {
        return;
      }
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose]);
};

const useFixPanelFocus = ({
  focusTicket,
  mode,
  replacementRef,
  textareaRef,
}: {
  focusTicket: number;
  mode: ReturnType<typeof panelMode>;
  replacementRef: RefObject<HTMLInputElement | null>;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
}) => {
  useLayoutSyncEffect(() => {
    if (focusTicket === 0) {
      return;
    }
    if (mode === "lastDictation") {
      const textarea = textareaRef.current;
      if (textarea !== null) {
        textarea.focus();
        const end = textarea.value.length;
        textarea.setSelectionRange(end, end);
      }
      return;
    }
    const input = replacementRef.current;
    if (input !== null) {
      input.focus();
      input.select();
    }
  }, [focusTicket, mode, replacementRef, textareaRef]);
};

const FixPanelFooter = ({
  canSaveMany,
  canSaveSingle,
  locked,
  mode,
  onCancel,
  visibleRowCount,
}: {
  canSaveMany: boolean;
  canSaveSingle: boolean;
  locked: boolean;
  mode: PanelMode;
  onCancel: () => void;
  visibleRowCount: number;
}) => {
  const t = useTranslations("dictation.fixPanel");
  const tDialog = useTranslations("dialog");
  return (
    <>
      {mode === "lastDictation" && visibleRowCount > 0 ? (
        <p className="text-muted-foreground shrink-0 text-xs">
          {t("hintLast")}
        </p>
      ) : null}
      {mode === "selection" || mode === "nothing" ? (
        <p className="text-muted-foreground shrink-0 text-xs">{t("hint")}</p>
      ) : null}

      <div className="flex shrink-0 justify-end gap-2">
        <Button onClick={onCancel} size="sm" type="button" variant="outline">
          {tDialog("cancel")}
        </Button>
        {mode === "lastDictation" ? (
          <Button
            disabled={!canSaveMany}
            disabledReason={locked ? t("saving") : undefined}
            size="sm"
            type="submit"
          >
            {t("saveCount", { count: Math.max(visibleRowCount, 1) })}
          </Button>
        ) : (
          <Button
            disabled={!canSaveSingle}
            disabledReason={locked ? t("saving") : undefined}
            size="sm"
            type="submit"
          >
            {t("save")}
          </Button>
        )}
      </div>
    </>
  );
};

const useFixWindowSize = ({
  depsKey,
  panelRef,
  rowsScrollRef,
}: {
  depsKey: string;
  panelRef: RefObject<HTMLElement | null>;
  rowsScrollRef: RefObject<HTMLDivElement | null>;
}) => {
  const lastHeight = useRef<number | null>(null);
  const maxHeightRef = useRef(960);
  const disposedRef = useRef(false);

  const runFit = useLatestCallback(async () => {
    if (readFlag(disposedRef)) {
      return;
    }
    const node = panelRef.current;
    if (node === null) {
      return;
    }
    const viewport = rowsScrollRef.current?.querySelector(
      '[data-slot="scroll-area-viewport"]',
    );
    const rowsOverflow =
      viewport instanceof HTMLElement
        ? Math.max(0, viewport.scrollHeight - viewport.clientHeight)
        : 0;
    const desired = Math.ceil(
      Math.max(node.scrollHeight, node.getBoundingClientRect().height) +
        rowsOverflow,
    );
    const target = Math.min(desired, maxHeightRef.current);
    if (target <= 0 || target === lastHeight.current) {
      return;
    }
    lastHeight.current = target;
    const result = await Result.tryPromise(async () =>
      invoke<unknown>("fit_static_dialog", {
        height: desired,
        width: FIX_WINDOW_WIDTH,
      }),
    );
    if (readFlag(disposedRef)) {
      return;
    }
    if (Result.isError(result)) {
      reportFailure(result.error);
      return;
    }
    const bounds = readDialogBounds(result.value);
    if (bounds !== null) {
      maxHeightRef.current = bounds.maxHeight;
    }
  });

  const drainRef = useRef<ReturnType<typeof createCoalescedDrain> | null>(null);
  const scheduleFit = useLatestCallback(() => {
    drainRef.current ??= createCoalescedDrain(runFit);
    drainRef.current();
  });

  useLayoutSyncEffect(() => {
    disposedRef.current = false;
    const node = panelRef.current;
    if (node === null) {
      return undefined;
    }
    scheduleFit();
    const observer = new ResizeObserver(scheduleFit);
    observer.observe(node);
    return () => {
      disposedRef.current = true;
      observer.disconnect();
    };
  }, [scheduleFit, depsKey, panelRef]);
};

const LastDictationSection = ({
  diff,
  diffPending,
  edited,
  locked,
  onDismiss,
  onEditedChange,
  onSubmit,
  outcome,
  rowsScrollRef,
  statusAnnouncement,
  textareaRef,
  visibleRows,
}: {
  diff: FixDiff;
  diffPending: boolean;
  edited: string;
  locked: boolean;
  onDismiss: (pair: FixPair, index: number) => void;
  onEditedChange: (nextText: string) => void;
  onSubmit: () => void;
  outcome: Outcome;
  rowsScrollRef: RefObject<HTMLDivElement | null>;
  statusAnnouncement: string;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  visibleRows: readonly FixPair[];
}) => {
  const t = useTranslations("dictation.fixPanel");
  return (
    <>
      <Textarea
        aria-label={t("titleLast")}
        className="shrink-0"
        data-slot="fix-last-textarea"
        disabled={locked}
        maxRows={6}
        onChange={(event) => {
          onEditedChange(event.target.value);
        }}
        onKeyDown={(event) => {
          if (isImeComposing(event.nativeEvent)) {
            return;
          }
          if (event.key === "Enter") {
            event.preventDefault();
            onSubmit();
          }
        }}
        ref={textareaRef}
        spellCheck={false}
        style={{ resize: "none" }}
        value={edited}
      />
      <p aria-live="polite" className="sr-only" role="status">
        {statusAnnouncement}
      </p>
      {visibleRows.length > 0 ? (
        <FixRowsList
          dismissDisabled={locked || diffPending}
          locked={locked}
          onDismiss={onDismiss}
          outcome={outcome}
          rows={visibleRows}
          scrollRef={rowsScrollRef}
        />
      ) : null}
      {diff.tooLongRun ? (
        <p
          className="text-muted-foreground shrink-0 text-xs"
          data-slot="fix-too-long"
        >
          {t("tooLongRun")}
        </p>
      ) : null}
      {diff.tooLarge ? (
        <p
          className="text-muted-foreground shrink-0 text-xs"
          data-slot="fix-too-large"
        >
          {t("tooLarge")}
        </p>
      ) : null}
      {diff.unrememberable ? (
        <p
          className="text-muted-foreground shrink-0 text-xs"
          data-slot="fix-unrememberable"
        >
          {t("unrememberable")}
        </p>
      ) : null}
    </>
  );
};

const readDialogBounds = (
  value: unknown,
): { maxHeight: number; maxWidth: number } | null => {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const maxHeight: unknown = Reflect.get(value, "maxHeight");
  const maxWidth: unknown = Reflect.get(value, "maxWidth");
  if (typeof maxHeight !== "number" || typeof maxWidth !== "number") {
    return null;
  }
  return { maxHeight, maxWidth };
};

const SingleFixFields = ({
  from,
  locked,
  mode,
  onFromChange,
  onToChange,
  replacementRef,
  to,
}: {
  from: string;
  locked: boolean;
  mode: "selection" | "nothing";
  onFromChange: (value: string) => void;
  onToChange: (value: string) => void;
  replacementRef: RefObject<HTMLInputElement | null>;
  to: string;
}) => {
  const t = useTranslations("dictation.fixPanel");
  if (mode === "selection") {
    return (
      <div className="flex items-center gap-2" data-slot="fix-edit-row">
        <TruncatedText
          className="bg-muted text-foreground max-w-44 shrink-0 rounded-md px-2.5 py-1.5 text-sm font-medium"
          data-slot="fix-picked-words"
          dir="auto"
          render={<span />}
        >
          {from}
        </TruncatedText>
        <ArrowRightIcon
          aria-hidden="true"
          className="text-muted-foreground size-4 shrink-0 rtl:rotate-180"
        />
        <Input
          aria-label={t("writtenAs")}
          className="min-w-0 flex-1"
          disabled={locked}
          onChange={(event) => {
            onToChange(event.target.value);
          }}
          ref={replacementRef}
          spellCheck={false}
          value={to}
        />
      </div>
    );
  }
  return (
    <>
      <Field>
        <FieldLabel>{t("dictatedAs")}</FieldLabel>
        <Input
          autoFocus
          disabled={locked}
          onChange={(event) => {
            onFromChange(event.target.value);
          }}
          ref={replacementRef}
          spellCheck={false}
          value={from}
        />
      </Field>
      <Field>
        <FieldLabel>{t("writtenAs")}</FieldLabel>
        <Input
          disabled={locked}
          onChange={(event) => {
            onToChange(event.target.value);
          }}
          spellCheck={false}
          value={to}
        />
      </Field>
    </>
  );
};

const saveSingleFix = async (from: string, to: string): Promise<Outcome> => {
  const result = await Result.tryPromise(async () =>
    invoke<unknown>("dictation_fix_save", { from, to }),
  );
  if (Result.isError(result) || !isFixSaved(result.value)) {
    reportFailure();
    return { status: "notSaved" };
  }
  const saved = result.value;
  switch (saved.status) {
    case "saved":
      return { status: "editing" };
    case "refused":
      return { reason: saved.reason, status: "refused" };
    case "notSaved":
      return { status: "notSaved" };
    default:
      saved satisfies never;
      return panic("Unhandled dictation fix answer");
  }
};

const invokeDiffWithTimeout = async (
  original: string,
  edited: string,
): Promise<FixDiff | null> => {
  let timer: number | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = window.setTimeout(() => {
      resolve(null);
    }, DIFF_TIMEOUT_MS);
  });
  try {
    const request = Result.tryPromise(async () =>
      invoke<unknown>("dictation_fix_diff", { edited, original }),
    ).then((result) =>
      Result.isOk(result) && isFixDiff(result.value) ? result.value : null,
    );
    return await Promise.race([request, timeout]);
  } finally {
    if (timer !== undefined) {
      window.clearTimeout(timer);
    }
  }
};

const saveManyFixes = async (pairs: readonly FixPair[]): Promise<Outcome> => {
  const result = await Result.tryPromise(async () =>
    invoke<unknown>("dictation_fix_save_many", { pairs }),
  );
  if (Result.isError(result) || !isFixManySaved(result.value)) {
    reportFailure();
    return { status: "notSaved" };
  }
  const saved = result.value;
  switch (saved.status) {
    case "saved":
      return { status: "editing" };
    case "refused":
      if (saved.reason === "tooManyFixes") {
        return { reason: saved.reason, status: "refused" };
      }
      return {
        index: saved.index,
        reason: saved.reason,
        status: "refusedAt",
      };
    case "notSaved":
      return { status: "notSaved" };
    default:
      saved satisfies never;
      return panic("Unhandled dictation fix batch answer");
  }
};

const FixRowsList = ({
  dismissDisabled,
  locked,
  onDismiss,
  outcome,
  rows,
  scrollRef,
}: {
  dismissDisabled: boolean;
  locked: boolean;
  onDismiss: (pair: FixPair, index: number) => void;
  outcome: Outcome;
  rows: readonly FixPair[];
  scrollRef: RefObject<HTMLDivElement | null>;
}) => {
  const t = useTranslations("dictation.fixPanel");
  const refusedIndex = outcome.status === "refusedAt" ? outcome.index : null;
  useLayoutSyncEffect(() => {
    if (refusedIndex === null) {
      return;
    }
    scrollRef.current
      ?.querySelector('[data-refused="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [refusedIndex, scrollRef]);

  return (
    <div className="flex min-h-0 flex-1 flex-col" ref={scrollRef}>
      <ScrollArea axis="vertical" className="min-h-0 flex-1">
        <ul className="flex flex-col gap-1.5" data-slot="fix-rows">
          {rows.map((pair, index) => {
            const rowRefusal =
              outcome.status === "refusedAt" && outcome.index === index
                ? outcome.reason
                : null;
            return (
              <li
                className="flex flex-col gap-0.5"
                data-refused={rowRefusal === null ? undefined : "true"}
                data-slot="fix-row"
                key={pairKey(pair)}
              >
                <div className="bg-muted-subtle flex items-center gap-2 rounded-lg px-2.5 py-1">
                  <div className="flex min-w-0 flex-1 items-center gap-1.5 text-sm">
                    <TruncatedText
                      className="text-muted-foreground"
                      dir="auto"
                      render={<span />}
                    >
                      {pair.from}
                    </TruncatedText>
                    <ArrowRightIcon
                      aria-hidden="true"
                      className="text-muted-foreground size-3.5 shrink-0 rtl:rotate-180"
                    />
                    <TruncatedText
                      className="text-foreground font-medium"
                      dir="auto"
                      render={<span />}
                    >
                      {pair.to}
                    </TruncatedText>
                  </div>
                  <Button
                    aria-label={t("doNotRememberPair", {
                      from: pair.from,
                      to: pair.to,
                    })}
                    data-dismiss-row=""
                    disabled={dismissDisabled}
                    disabledReason={locked ? t("saving") : undefined}
                    onClick={() => {
                      onDismiss(pair, index);
                    }}
                    size="icon-xs"
                    tooltip={t("doNotRemember")}
                    type="button"
                    variant="ghost"
                  >
                    <XIcon aria-hidden="true" className="size-3.5" />
                  </Button>
                </div>
                {rowRefusal === null ? null : (
                  <p
                    className="text-destructive-foreground px-1 text-xs"
                    role="alert"
                  >
                    {t(REFUSAL_MESSAGES[rowRefusal])}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      </ScrollArea>
    </div>
  );
};

const OutcomeLine = ({ outcome }: { outcome: Outcome }) => {
  const t = useTranslations("dictation.fixPanel");
  switch (outcome.status) {
    case "editing":
    case "saving":
    case "refusedAt":
      return null;
    case "diffFailed":
      return (
        <p
          className="text-destructive-foreground shrink-0 text-xs"
          role="alert"
        >
          {t("diffFailed")}
        </p>
      );
    case "refused":
      return (
        <p
          className="text-destructive-foreground shrink-0 text-xs"
          role="alert"
        >
          {t(REFUSAL_MESSAGES[outcome.reason])}
        </p>
      );
    case "notSaved":
      return (
        <p
          className="text-destructive-foreground shrink-0 text-xs"
          role="alert"
        >
          {t("notSaved")}
        </p>
      );
    default:
      outcome satisfies never;
      return panic("Unhandled dictation fix outcome");
  }
};

/** The catalogue key that says why words cannot be a fix. */
const REFUSAL_MESSAGES = {
  conflict: "refused.conflict",
  empty: "refused.empty",
  lineBreak: "refused.lineBreak",
  punctuation: "refused.punctuation",
  same: "refused.same",
  tooLong: "refused.tooLong",
  tooManyFixes: "refused.tooManyFixes",
  tooManyWords: "refused.tooManyWords",
} as const satisfies Record<FixRefusal, string>;

type Outcome =
  | { status: "editing" }
  | { status: "saving" }
  | { status: "diffFailed" }
  | { reason: FixRefusal; status: "refused" }
  | { index: number; reason: FixRefusal; status: "refusedAt" }
  | { status: "notSaved" };

const close = async (): Promise<boolean> => {
  const result = await Result.tryPromise(async () =>
    invoke<unknown>("dictation_fix_close"),
  );
  if (Result.isError(result)) {
    reportFailure(result.error);
    return false;
  }
  return result.value === true;
};

const reportFailure = (rejection?: unknown) => {
  reportDesktopError({
    code: DESKTOP_TELEMETRY_ERROR_CODES.invokeFailed,
    operation: DESKTOP_TELEMETRY_OPERATIONS.runtime,
    ...rejectionReason(rejection),
    window: DESKTOP_TELEMETRY_WINDOWS.main,
  });
};

export default DictationFixApp;
