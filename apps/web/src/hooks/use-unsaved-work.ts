import { useState } from "react";

import { useBlocker } from "@tanstack/react-router";
import type { ShouldBlockFn } from "@tanstack/react-router";
import { panic, Result } from "better-result";
import { create } from "zustand";

import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import { getAnalytics } from "@/lib/analytics/provider";
import { transformUnknownError } from "@/lib/errors/client";

// The single owner of "local work a reload or navigation would lose".
// Editors report dirtiness through `useUnsavedWork`; route blocking and the
// `beforeunload` prompt both go through TanStack's history blocker here (or
// `holdUnsavedWork`, where no component lives as long as the work), and
// the stale-client refresh reads `hasUnsavedWork()` before reloading. The
// `no-direct-unsaved-work-guard` lint rule keeps other modules from
// installing their own blocker or unload listener.

type UnsavedWorkSurface =
  | "ai-provider-settings"
  | "chat-draft"
  | "chat-message-edit"
  | "contact-notes"
  | "contact-person-details"
  | "docx-edit-session"
  | "document-docx-editor"
  | "file-upload"
  | "markdown-file"
  | "pdf-page-organizer"
  | "playbook-editor"
  | "skill-editor"
  | "template-studio";

// Open registrations per surface: a surface can be dirty in more than one
// mounted instance (a chat provider per shell), and each unregisters itself.
const useUnsavedWorkStore = create<
  Readonly<Record<UnsavedWorkSurface, number>>
>(() => ({
  "ai-provider-settings": 0,
  "chat-draft": 0,
  "chat-message-edit": 0,
  "contact-notes": 0,
  "contact-person-details": 0,
  "docx-edit-session": 0,
  "document-docx-editor": 0,
  "file-upload": 0,
  "markdown-file": 0,
  "pdf-page-organizer": 0,
  "playbook-editor": 0,
  "skill-editor": 0,
  "template-studio": 0,
}));

const adjustRegistrations = (surface: UnsavedWorkSurface, delta: 1 | -1) => {
  useUnsavedWorkStore.setState((counts) => ({
    [surface]: counts[surface] + delta,
  }));
};

const registerUnsavedWork = (surface: UnsavedWorkSurface): (() => void) => {
  adjustRegistrations(surface, 1);
  return () => adjustRegistrations(surface, -1);
};

/** Reads an editor that reports a change some time after it was made. */
type ReadDirty = () => boolean;
const useLateReportersStore = create<{ readers: readonly ReadDirty[] }>(() => ({
  readers: [],
}));

const registerLateReporter = (isDirtyNow: ReadDirty): (() => void) => {
  useLateReportersStore.setState(({ readers }) => ({
    readers: [...readers, isDirtyNow],
  }));
  return () => {
    useLateReportersStore.setState(({ readers }) => ({
      readers: readers.filter((reader) => reader !== isDirtyNow),
    }));
  };
};

export const hasUnsavedWork = (): boolean =>
  Object.values(useUnsavedWorkStore.getState()).some((count) => count > 0) ||
  useLateReportersStore.getState().readers.some((isDirtyNow) => isDirtyNow());

const askBeforeUnload = (event: BeforeUnloadEvent) => {
  event.preventDefault();
};

/**
 * For work a module holds beyond any mounted editor: closing the tab asks, and
 * the stale-client refresh waits, until the returned function is called.
 */
export const holdUnsavedWork = (surface: UnsavedWorkSurface): (() => void) => {
  const unregister = registerUnsavedWork(surface);
  const listening = new AbortController();
  window.addEventListener("beforeunload", askBeforeUnload, {
    signal: listening.signal,
  });
  return () => {
    listening.abort();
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

type UnsavedWorkGuard =
  // Only defers the silent stale-client reload; no prompt, no route block.
  | { guard: "silent-reload" }
  // Prompts on tab close or hard navigation; in-app navigation proceeds, so
  // this is for work that goes on past it: a parked editor, an upload.
  | ({ guard: "unload" } & LateReports)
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
  | {
      guard: "decide-navigation";
      leavesWork?: LeavesWork;
      shouldBlockNavigation: SettleWork;
    };

type UseUnsavedWorkOptions = UnsavedWorkGuard & {
  surface: UnsavedWorkSurface;
  isDirty: boolean;
};

export type UnsavedWorkBlocker =
  | { status: "idle" }
  | { status: "blocked"; proceed: () => void; reset: () => void };

const IDLE_BLOCKER: UnsavedWorkBlocker = { status: "idle" };

/**
 * Navigations that overlap share one settlement and its answer. Refusing the
 * later one instead would roll the browser's history back under the first.
 */
const createSharedSettlement = () => {
  let inFlight: Promise<boolean> | undefined;

  return (settleWork: SettleWork): SettleWork => {
    const settle = async () => {
      try {
        return await settleWork();
      } finally {
        inFlight = undefined;
      }
    };
    return async () => {
      inFlight ??= settle();
      return await inFlight;
    };
  };
};

/** The editor's own late reports, for the guards that take them. */
const lateReportsOf = (
  options: UseUnsavedWorkOptions,
): ReadDirty | undefined =>
  options.guard === "unload" || options.guard === "confirm-navigation"
    ? options.isDirtyNow
    : undefined;

type ShouldBlockForOptions = {
  isDirtyNow: ReadDirty;
  options: UseUnsavedWorkOptions;
  shareSettlement: (settleWork: SettleWork) => SettleWork;
};

const shouldBlockFor = ({
  isDirtyNow,
  options,
  shareSettlement,
}: ShouldBlockForOptions): ShouldBlockFn => {
  switch (options.guard) {
    case "silent-reload":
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
      const { leavesWork } = options;
      const settle = shareSettlement(options.shouldBlockNavigation);
      return async (move) =>
        leavesWork?.(move) === false ? false : await settle();
    }
    default:
      options satisfies never;
      return panic(`Unhandled unsaved-work guard: ${String(options)}`);
  }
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
    return registerUnsavedWork(surface);
  }, [isDirty, surface]);

  const reportsLate = lateReportsOf(options) !== undefined;
  const [readLateReport] = useState(createLateReportReader);
  const isDirtyNow = useLatestCallback(() =>
    readLateReport(lateReportsOf(options)),
  );
  useExternalSyncEffect(() => {
    if (!reportsLate) {
      return undefined;
    }
    return registerLateReporter(isDirtyNow);
  }, [isDirtyNow, reportsLate]);

  const blocker = useBlocker({
    shouldBlockFn: shouldBlockFor({ isDirtyNow, options, shareSettlement }),
    enableBeforeUnload: () => isDirty || isDirtyNow(),
    disabled: guard === "silent-reload" || (!isDirty && !reportsLate),
    withResolver: guard === "confirm-navigation",
  });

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
