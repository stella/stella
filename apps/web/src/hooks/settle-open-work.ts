import { Result } from "better-result";

import { withTimeout } from "@stll/concurrency/with-timeout";

import {
  isPageStoring,
  pageWorkFailures,
  pageWorkSettled,
  pageWorkUnderWay,
} from "@/lib/account/page-work";
import type { PageWorkKind } from "@/lib/account/page-work";
import { getAnalytics } from "@/lib/analytics/provider";

// A sign-out or another organization replaces the whole page, whichever route
// it shows, so whoever changes the session asks here first. `useUnsavedWork`
// registers every open editor.

/**
 * How long a save, or a file being prepared, may take before the person decides
 * without it: well over what either needs, and short enough to be waited for.
 * An upload has a limit of its own.
 */
export const SAVE_ANSWER_WAIT_MS = 10_000;

/**
 * How long whoever leaves right after the page appeared waits for the question
 * to load. What loads the change itself loads after it.
 */
const QUESTION_MOUNT_WAIT_MS = 2000;

/** "leave" drops nothing: the work goes with the page, once the session has
 *  changed. */
export type LeaveAnswer = "leave" | "stay";

export type OpenWork =
  /** The editor has a dialog of its own. */
  | {
      asks: "itself";
      isUnsaved: () => boolean;
      ask: () => Promise<LeaveAnswer>;
    }
  /** The editor saves without asking; true once nothing is left unsaved. */
  | {
      asks: "when-not-saved";
      isUnsaved: () => boolean;
      save: () => Promise<boolean>;
    }
  | { asks: "with-the-rest"; isUnsaved: () => boolean }
  /** A save that runs a moment after the last change; `flush` starts it now. */
  | { asks: "nothing"; flush: () => void };

let openWork: readonly OpenWork[] = [];

/** Has the work asked about before the session changes, until the returned
 *  function is called. */
export const registerOpenWork = (work: OpenWork): (() => void) => {
  openWork = [...openWork, work];
  if (isAskedForHere(work)) {
    mounted?.prepare();
  }
  return () => {
    openWork = openWork.filter((other) => other !== work);
  };
};

/** The unfinished work of the page, which the question names. */
export type LeaveRisk =
  /** Changes nobody has saved yet. */
  | "unsaved-changes"
  /** A save or an upload that failed or takes too long. */
  | "unfinished-work";

export type LeaveQuestion = {
  readonly risk: LeaveRisk;
  /** Editors tell what they saved through their next render, so whoever asks
   *  reads it again after it. */
  readonly isAtRisk: () => boolean;
};

type OpenWorkQuestion = {
  ask: (question: LeaveQuestion) => Promise<LeaveAnswer>;
  /** Loads what asking needs, while the server still has this release. */
  prepare: () => void;
  /** Shows what the change waits for and offers to give it up, until the
   *  returned function is called. */
  showWait: (wait: LeaveWait) => () => void;
};

/** What the person asked for, and the wait names. */
export type SessionChangeKind = "organization" | "sign-out";

export type LeaveWait = {
  readonly change: SessionChangeKind;
  readonly work: PageWorkKind;
  /** Gives the change up: nothing has changed then. */
  readonly cancel: () => void;
};

/** The root route mounts one, which loads after the page. */
let mounted: OpenWorkQuestion | null = null;
let mounting = Promise.withResolvers<OpenWorkQuestion>();

type AskedWork = Exclude<OpenWork, { asks: "nothing" }>;

/** Whether the question mounted here may have to ask about the work. */
const isAskedForHere = (work: OpenWork): work is AskedWork =>
  work.asks !== "nothing";

/** Mounts the one question for whatever the dialogs of the editors and their
 *  saves have not settled. */
export const registerOpenWorkQuestion = (
  question: OpenWorkQuestion,
): (() => void) => {
  mounted = question;
  mounting.resolve(question);
  if (openWork.some(isAskedForHere)) {
    question.prepare();
  }
  return () => {
    if (mounted === question) {
      mounted = null;
      mounting = Promise.withResolvers();
    }
  };
};

const captureFailure = (error: unknown, step: "ask" | "save") => {
  getAnalytics().captureError(error, {
    fingerprintKey: `settle-open-work:${step}`,
    scope: { type: "handler", handlerId: `settle-open-work.${step}` },
  });
};

/** A save that fails or does not answer never keeps the person in. */
const isSaved = async (save: () => Promise<boolean>): Promise<boolean> => {
  const saved = await Result.tryPromise({
    try: async () =>
      await withTimeout(save, {
        label: "Saving open work",
        timeoutMs: SAVE_ANSWER_WAIT_MS,
      }),
    catch: (error) => error,
  });
  if (saved.isErr()) {
    captureFailure(saved.error, "save");
    return false;
  }
  return saved.value;
};

const askAboutTheRest = async (
  question: LeaveQuestion,
): Promise<LeaveAnswer> => {
  const answer = await Result.tryPromise({
    try: async () => {
      const { ask } = await withTimeout(async () => await mounting.promise, {
        label: "Mounting the question about open work",
        timeoutMs: QUESTION_MOUNT_WAIT_MS,
      });
      return await ask(question);
    },
    catch: (error) => error,
  });
  if (answer.isErr()) {
    // A page that cannot ask must still let the person sign out.
    captureFailure(answer.error, "ask");
    return "leave";
  }
  return answer.value;
};

type WaitedOptions<T> = {
  change: SessionChangeKind;
  work: PageWorkKind;
  /** `cancelled` ends with the person's choice to stay. */
  run: (cancelled: AbortSignal) => Promise<T>;
};

/** Runs what the change waits for under the view that names it; "stay" once
 *  the person gives the change up. */
const waited = async <T>({
  change,
  work,
  run,
}: WaitedOptions<T>): Promise<{ type: "ended"; value: T } | "stay"> => {
  const cancelled = new AbortController();
  const stay = Promise.withResolvers<"stay">();
  const hide = mounted?.showWait({
    change,
    work,
    cancel: () => {
      cancelled.abort();
      stay.resolve("stay");
    },
  });
  try {
    return await Promise.race([
      run(cancelled.signal).then((value) => ({
        type: "ended" as const,
        value,
      })),
      stay.promise,
    ]);
  } finally {
    hide?.();
  }
};

/** Asks in the dialogs editors have of their own, one at a time. Returns the
 *  work the person leaves. */
const askEditors = async (): Promise<ReadonlySet<OpenWork> | "stay"> => {
  const left = new Set<OpenWork>();
  for (const work of openWork) {
    if (work.asks !== "itself" || !work.isUnsaved()) {
      continue;
    }
    if ((await work.ask()) === "stay") {
      return "stay";
    }
    left.add(work);
  }
  return left;
};

/** Has the editors that save without asking do so; "stay" once the person
 *  gives the change up. */
const saveOpenWork = async (
  change: SessionChangeKind,
): Promise<{ isAllSaved: boolean } | "stay"> => {
  const saves = openWork.flatMap((work) =>
    work.asks === "when-not-saved" && work.isUnsaved() ? [work.save] : [],
  );
  if (saves.length === 0) {
    return { isAllSaved: true };
  }
  const saved = await waited({
    change,
    work: "write",
    run: async () =>
      await Promise.all(saves.map(async (save) => await isSaved(save))),
  });
  return saved === "stay"
    ? "stay"
    : { isAllSaved: !saved.value.includes(false) };
};

const flushTimedSaves = () => {
  for (const work of openWork) {
    if (work.asks === "nothing") {
      work.flush();
    }
  }
};

/** Lets the saves and transfers of the page finish before its session goes. A
 *  file still being prepared for the person does not count as unfinished: it
 *  can be prepared again. */
const waitForPageWork = async (
  change: SessionChangeKind,
): Promise<{ isUnfinished: () => boolean } | "stay"> => {
  flushTimedSaves();
  const [work] = pageWorkUnderWay();
  if (work === undefined) {
    return { isUnfinished: () => false };
  }
  const failedBefore = pageWorkFailures();
  const ended = await waited({
    change,
    work,
    run: async (cancelled) => {
      let isGoingOn = true;
      while (isGoingOn) {
        await pageWorkSettled(
          AbortSignal.any([
            cancelled,
            AbortSignal.timeout(SAVE_ANSWER_WAIT_MS),
          ]),
        );
        if (cancelled.aborted) {
          return;
        }
        const isTimedOut = pageWorkUnderWay().size > 0;
        // The person can type until the view of the wait covers the page.
        flushTimedSaves();
        const underWay = pageWorkUnderWay();
        // An upload goes on for as long as it has something to send.
        isGoingOn = isTimedOut ? underWay.has("upload") : underWay.size > 0;
      }
    },
  });
  return ended === "stay"
    ? "stay"
    : {
        isUnfinished: () =>
          pageWorkFailures() !== failedBefore || isPageStoring(),
      };
};

/**
 * Every answer comes before any effect of leaving. Editors with a dialog go
 * first, so staying in one leaves the others as they are. Once the page's work
 * has ended every editor is looked at again, since one can have been opened or
 * typed in meanwhile. Whatever is at risk then is one question, not one for
 * each kind.
 */
const askOpenWork = async (change: SessionChangeKind): Promise<LeaveAnswer> => {
  const left = await askEditors();
  if (left === "stay") {
    return "stay";
  }
  const saved = await saveOpenWork(change);
  // `leaveOpenWork` can have ended the session meanwhile.
  if (saved === "stay" || isOpenWorkLeft()) {
    return "stay";
  }
  const pageWork = await waitForPageWork(change);
  if (pageWork === "stay" || isOpenWorkLeft()) {
    return "stay";
  }
  const isUnfinished = () => !saved.isAllSaved || pageWork.isUnfinished();
  const isAtRisk = () =>
    isUnfinished() ||
    openWork.some(
      (work) => isAskedForHere(work) && !left.has(work) && work.isUnsaved(),
    );
  return isAtRisk()
    ? await askAboutTheRest({
        risk: isUnfinished() ? "unfinished-work" : "unsaved-changes",
        isAtRisk,
      })
    : "leave";
};

const SETTLED: unique symbol = Symbol("settled-work");

/** Shows that the open work was asked about: only this module makes one, and
 *  it holds for the one change it was made for. */
export type SettledWork = {
  readonly [SETTLED]: true;
  readonly isCurrent: () => boolean;
  /** The page goes with the session, so nothing on it asks again. */
  readonly endPage: () => void;
};

type Phase = "idle" | "asking" | "changing" | "page-ends";

const current: { phase: Phase } = { phase: "idle" };

/** Whether the person has left the open work: neither a navigation nor the
 *  browser asks about it a second time. */
export const isOpenWorkLeft = (): boolean =>
  current.phase === "changing" || current.phase === "page-ends";

type SessionChange<T> = (left: SettledWork) => Promise<T>;

const runChange = async <T>(change: SessionChange<T>): Promise<T> => {
  const state = { isCurrent: true, pageEnds: false };
  current.phase = "changing";
  try {
    return await change({
      [SETTLED]: true,
      isCurrent: () => state.isCurrent,
      endPage: () => {
        state.pageEnds = true;
      },
    });
  } finally {
    state.isCurrent = false;
    // After a change that failed, the page and the work are still there.
    current.phase = state.pageEnds ? "page-ends" : "idle";
  }
};

export type SessionChangeOutcome<T> =
  /** Nothing was sent. */
  { type: "stayed" } | { type: "ran"; result: T };

/**
 * Asks in the dialogs editors have of their own, waits for what the page has on
 * its way, asks once about whatever is still at risk, and runs the change when
 * nothing holds it back.
 * While one is asked about or runs, another one is not started.
 */
export const settleBeforeSessionChange = async <T>(
  change: SessionChange<T>,
  kind: SessionChangeKind = "organization",
): Promise<SessionChangeOutcome<T>> => {
  if (current.phase === "asking" || current.phase === "changing") {
    return { type: "stayed" };
  }
  current.phase = "asking";
  let answer: LeaveAnswer;
  try {
    answer = await askOpenWork(kind);
  } finally {
    // `leaveOpenWork` can have ended the session while the question was open.
    if (!isOpenWorkLeft()) {
      current.phase = "idle";
    }
  }
  return answer === "stay" || isOpenWorkLeft()
    ? { type: "stayed" }
    : { type: "ran", result: await runChange(change) };
};

/** For a session that is over already, with nothing left to save to: nobody is
 *  asked. */
export const leaveOpenWork = async <T>(
  change: SessionChange<T>,
): Promise<SessionChangeOutcome<T>> => ({
  type: "ran",
  result: await runChange(change),
});
