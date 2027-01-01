import { useRef, useState } from "react";

import { useBlocker } from "@tanstack/react-router";
import type { ShouldBlockFn } from "@tanstack/react-router";
import { panic, Result } from "better-result";

import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import {
  isAskedBeforeSessionChange,
  isAskedOnClose,
  isLeftWithSession,
} from "@/hooks/asked-on-close";
import type { UnsavedWorkSurface } from "@/hooks/asked-on-close";
import { registerOpenWork } from "@/hooks/open-work";
import type { LeaveAnswer, OpenWork } from "@/hooks/open-work";
import { registerTypedText } from "@/hooks/typed-text";
import { registerUnsavedWork } from "@/hooks/unsaved-work-registry";
import type { ReadDirty } from "@/hooks/unsaved-work-registry";
import { isLeavingHeldPage } from "@/lib/account/page-document";
import { getAnalytics } from "@/lib/analytics/provider";
import { transformUnknownError } from "@/lib/errors/client";

// The single owner of "local work a reload or navigation would lose".
// Editors report dirtiness through `useUnsavedWork`; route blocking and the
// `beforeunload` prompt both go through TanStack's history blocker here (or
// `holdUnsavedWork`, where no component lives as long as the work), and
// the stale-client refresh reads `unsaved-work-registry.ts` before reloading. A sign-out
// or another organization asks through `settle-open-work.ts`, where every guard
// here registers. The
// `no-direct-unsaved-work-guard` lint rule keeps other modules from
// installing their own blocker or unload listener.

/** Whoever leaves a held page is asked once about all of its work
 *  (`page-document-install.ts`). */
const isAskedWithHeldPage = (
  surface: UnsavedWorkSurface,
  { current, next }: Move,
): boolean =>
  isAskedBeforeSessionChange(surface) && isLeavingHeldPage(current, next);

/** Whether unsaved work of the surface is text the person can copy. */
const HOLDS_TYPED_TEXT = {
  "ai-provider-settings": true,
  "chat-draft": true,
  "chat-message-edit": true,
  "contact-field": true,
  "contact-notes": true,
  "contact-person-details": true,
  "docx-edit-session": true,
  // Only says that the document is open for editing; its edit session tells of
  // the edits.
  "document-docx-editor": false,
  "file-upload": false,
  "import-report": false,
  "knowledge-field": true,
  "inspector-tab": true,
  "pdf-content-editor": true,
  "pdf-page-organizer": false,
  "playbook-editor": true,
  "saved-field": true,
  "skill-editor": true,
  "template-studio": true,
  "waiting-change": false,
} as const satisfies Record<UnsavedWorkSurface, boolean>;

/**
 * For work a module holds beyond any mounted editor: closing the tab asks, and
 * the stale-client refresh waits, until the returned function is called.
 */
export const holdUnsavedWork = (surface: UnsavedWorkSurface): (() => void) => {
  const unregister = registerUnsavedWork();
  const unregisterOpen = registerOpenWork({
    asks: "with-the-rest",
    isUnsaved: () => true,
  });
  const unregisterText = registerTypedText(() => HOLDS_TYPED_TEXT[surface]);
  const listening = new AbortController();
  window.addEventListener(
    "beforeunload",
    (event) => {
      if (isAskedOnClose(surface)) {
        event.preventDefault();
      }
    },
    { signal: listening.signal },
  );
  return () => {
    listening.abort();
    unregisterText();
    unregisterOpen();
    unregister();
  };
};

/**
 * Reads an editor's late reports. An editor that cannot be read may hold a
 * change, so it counts as unsaved; that is reported once, since every way out
 * reads it again.
 */
const createLateReportReader = () => {
  let isFailureReported = false;

  return (isDirtyNow: ReadDirty | undefined): boolean => {
    if (isDirtyNow === undefined) {
      return false;
    }
    const dirty = Result.try({ try: isDirtyNow, catch: transformUnknownError });
    if (Result.isOk(dirty)) {
      return dirty.value;
    }
    if (!isFailureReported) {
      isFailureReported = true;
      getAnalytics().captureError(dirty.error, {
        fingerprintKey: "useUnsavedWork:lateReport",
        scope: { type: "handler", handlerId: "useUnsavedWork:lateReport" },
      });
    }
    return true;
  };
};

/** Saves or ends the work; resolves true when the navigation must not go on. */
type SettleWork = () => Promise<boolean>;

type Move = Parameters<ShouldBlockFn>[0];

/** Tells beforehand which navigations leave the work at all. */
type LeavesWork = (move: Pick<Move, "current" | "next">) => boolean;

/** For an editor that reports a change some time after it was made: read as
 *  the person leaves, so what `isDirty` has not heard of yet counts. */
type LateReports = { isDirtyNow?: ReadDirty };

/** For work the app may have begun by itself: only what the person added is
 *  asked about, before the session changes and by the browser. */
type OwnShare = {
  isOwnWork?: ReadDirty;
  /** What only closing the page loses, on top of `isOwnWork`. */
  isLostOnClose?: ReadDirty;
};

/** What a sign-out or another organization does about the work. */
type SettleForSession =
  /** Saves without asking; true once nothing is left unsaved. While `canSave`
   *  says no, the other guard of the same editor asks about the work. */
  | { type: "save"; save: () => Promise<boolean>; canSave?: () => boolean }
  /** Another guard of the same editor saves this work too. */
  | { type: "covered" };

type UnsavedWorkGuard =
  // Prompts on tab close or hard navigation; in-app navigation proceeds, so
  // this is for work that goes on past it: a parked editor, an unsent chat, an
  // upload.
  | ({
      guard: "unload";
      onSessionChange?: Extract<SettleForSession, { type: "save" }>;
    } & LateReports &
      OwnShare)
  // Blocks in-app navigation until the caller's dialog calls
  // `proceed` or `reset`. `shouldBlockNavigation` is read at navigation
  // time, for state a caller flips just before navigating away itself.
  | ({
      guard: "confirm-navigation";
      leavesWork?: LeavesWork;
      shouldBlockNavigation?: () => boolean;
    } & LateReports)
  // Blocks in-app navigation when `shouldBlockNavigation` resolves true;
  // the caller settles the work itself, with no resolver dialog. It is not told
  // the destination, because navigations that overlap share its answer.
  | ({
      guard: "decide-navigation";
      /** Work that is stored but not finished. Navigation and a session change
       *  settle it too; closing the page loses nothing of it, so nobody is
       *  asked there. */
      isUnfinished?: ReadDirty | undefined;
      leavesWork?: LeavesWork;
      onSessionChange: SettleForSession;
      shouldBlockNavigation: SettleWork;
    } & LateReports);

type UseUnsavedWorkOptions = UnsavedWorkGuard & {
  surface: UnsavedWorkSurface;
  isDirty: boolean;
};

export type UnsavedWorkBlocker =
  | { status: "idle" }
  | { status: "blocked"; proceed: () => void; reset: () => void };

const IDLE_BLOCKER: UnsavedWorkBlocker = { status: "idle" };

/** Puts the question of a session change to a dialog that takes a blocker. */
export const useLeaveQuestion = () => {
  const [blocker, setBlocker] = useState<UnsavedWorkBlocker>(IDLE_BLOCKER);
  const pendingRef = useRef<((answer: LeaveAnswer) => void) | null>(null);

  const ask = useLatestCallback(async (): Promise<LeaveAnswer> => {
    const asked = Promise.withResolvers<LeaveAnswer>();
    const answer = (value: LeaveAnswer) => {
      pendingRef.current = null;
      setBlocker(IDLE_BLOCKER);
      asked.resolve(value);
    };
    pendingRef.current = asked.resolve;
    setBlocker({
      status: "blocked",
      proceed: () => answer("leave"),
      reset: () => answer("stay"),
    });
    return await asked.promise;
  });

  // Work that is gone has nothing left to ask about.
  useExternalSyncEffect(() => () => pendingRef.current?.("leave"), []);

  return { ask, blocker };
};

/**
 * Navigations that overlap share one settlement and its answer. Refusing the
 * later one instead would roll the browser's history back under the first.
 * Work saved on the way is no longer unsaved, and its settlement still runs.
 */
const createSharedSettlement = () => {
  let inFlight: Promise<boolean> | undefined;

  return (settleWork: SettleWork, isUnsaved: ReadDirty): SettleWork => {
    const settle = async () => {
      try {
        return await settleWork();
      } finally {
        inFlight = undefined;
      }
    };
    return async () => {
      if (inFlight === undefined && !isUnsaved()) {
        return false;
      }
      inFlight ??= settle();
      return await inFlight;
    };
  };
};

type ShouldBlockForOptions = {
  isDirtyNow: ReadDirty;
  options: UseUnsavedWorkOptions;
  shareSettlement: ReturnType<typeof createSharedSettlement>;
};

const shouldBlockFor = ({
  isDirtyNow,
  options,
  shareSettlement,
}: ShouldBlockForOptions): ShouldBlockFn => {
  switch (options.guard) {
    case "unload":
      return () => false;
    case "confirm-navigation": {
      const { isDirty, leavesWork, shouldBlockNavigation } = options;
      return (move) =>
        (isDirty || isDirtyNow()) &&
        leavesWork?.(move) !== false &&
        (shouldBlockNavigation?.() ?? true);
    }
    case "decide-navigation": {
      const { isDirty, isUnfinished, leavesWork } = options;
      const settle = shareSettlement(
        options.shouldBlockNavigation,
        () => isDirty || isDirtyNow() || isUnfinished?.() === true,
      );
      return async (move) =>
        leavesWork?.(move) === false ? false : await settle();
    }
    default:
      options satisfies never;
      return panic(`Unhandled unsaved-work guard: ${String(options)}`);
  }
};

/** How the work is asked about before the session changes; null when it is not
 *  asked about here. */
const asksOf = (
  options: UseUnsavedWorkOptions,
): Exclude<OpenWork["asks"], "timed"> | null => {
  if (!isAskedBeforeSessionChange(options.surface)) {
    return null;
  }
  switch (options.guard) {
    case "unload":
      return options.onSessionChange === undefined
        ? "with-the-rest"
        : "when-not-saved";
    case "confirm-navigation":
      return "itself";
    case "decide-navigation":
      return options.onSessionChange.type === "save" ? "when-not-saved" : null;
    default:
      options satisfies never;
      return panic(`Unhandled unsaved-work guard: ${String(options)}`);
  }
};

/** Has the editor asked before the session changes. Returns its question, for
 *  the dialog that asks about navigation too. */
const useOpenWork = (
  options: UseUnsavedWorkOptions,
  isDirtyNow: ReadDirty,
): UnsavedWorkBlocker => {
  const { ask, blocker } = useLeaveQuestion();
  const [readOwnShare] = useState(createLateReportReader);

  const isUnsaved = useLatestCallback(() =>
    options.guard === "unload" && options.isOwnWork !== undefined
      ? readOwnShare(options.isOwnWork)
      : options.isDirty || isDirtyNow(),
  );
  const isUnsettled = useLatestCallback(() => {
    if (
      options.guard !== "confirm-navigation" &&
      options.onSessionChange?.type === "save" &&
      options.onSessionChange.canSave?.() === false
    ) {
      return false;
    }
    return (
      isUnsaved() ||
      (options.guard === "decide-navigation" &&
        options.isUnfinished?.() === true)
    );
  });
  const isLeavingUnsaved = useLatestCallback(() => {
    const isSettled =
      options.guard === "confirm-navigation" &&
      options.shouldBlockNavigation?.() === false;
    return !isSettled && isUnsaved();
  });
  const save = useLatestCallback(async () =>
    (options.guard === "decide-navigation" || options.guard === "unload") &&
    options.onSessionChange?.type === "save"
      ? await options.onSessionChange.save()
      : panic("Only a guard that saves is asked to save"),
  );

  const asks = asksOf(options);
  useExternalSyncEffect(() => {
    switch (asks) {
      case null:
        return undefined;
      case "itself":
        return registerOpenWork({ asks, isUnsaved: isLeavingUnsaved, ask });
      case "when-not-saved":
        return registerOpenWork({ asks, isUnsaved: isUnsettled, save });
      case "with-the-rest":
        return registerOpenWork({ asks, isUnsaved });
      default:
        asks satisfies never;
        return panic(`Unhandled way to ask: ${String(asks)}`);
    }
  }, [ask, asks, isLeavingUnsaved, isUnsaved, isUnsettled, save]);

  const holdsTypedText = HOLDS_TYPED_TEXT[options.surface];
  useExternalSyncEffect(
    () => (holdsTypedText ? registerTypedText(isUnsaved) : undefined),
    [holdsTypedText, isUnsaved],
  );

  return blocker;
};

export const useUnsavedWork = (
  options: UseUnsavedWorkOptions,
): UnsavedWorkBlocker => {
  const { surface, isDirty, guard } = options;
  const [shareSettlement] = useState(createSharedSettlement);

  useExternalSyncEffect(() => {
    if (!isDirty) {
      return undefined;
    }
    return registerUnsavedWork();
  }, [isDirty]);

  const reportsLate = options.isDirtyNow !== undefined;
  const [readLateReport] = useState(createLateReportReader);
  const isDirtyNow = useLatestCallback(() =>
    readLateReport(options.isDirtyNow),
  );
  useExternalSyncEffect(() => {
    if (!reportsLate) {
      return undefined;
    }
    return registerUnsavedWork(isDirtyNow);
  }, [isDirtyNow, reportsLate]);

  const question = useOpenWork(options, isDirtyNow);

  // Its own work first: reading it stores the edits that are still on their way.
  const isLostOnClose = () =>
    options.guard === "unload" && options.isOwnWork !== undefined
      ? readLateReport(options.isOwnWork) ||
        readLateReport(options.isLostOnClose)
      : isDirty || isDirtyNow();

  const shouldBlock = shouldBlockFor({ isDirtyNow, options, shareSettlement });
  const blocker = useBlocker({
    shouldBlockFn: async (move) =>
      isLeftWithSession(surface) || isAskedWithHeldPage(surface, move)
        ? false
        : await shouldBlock(move),
    enableBeforeUnload: () => isAskedOnClose(surface) && isLostOnClose(),
    disabled:
      !isDirty &&
      !reportsLate &&
      (guard !== "decide-navigation" || options.isUnfinished === undefined),
    withResolver: guard === "confirm-navigation",
  });

  if (question.status === "blocked") {
    return question;
  }
  // TanStack returns an idle resolver whenever `withResolver` is off; the
  // `void` in its signature only reflects the non-literal flag.
  if (blocker === undefined || blocker.status === "idle") {
    return IDLE_BLOCKER;
  }
  return {
    status: "blocked",
    proceed: blocker.proceed,
    reset: blocker.reset,
  };
};
