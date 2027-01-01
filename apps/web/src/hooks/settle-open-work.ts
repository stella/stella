import { Result } from "better-result";

import { withTimeout } from "@stll/concurrency/with-timeout";

import {
  isOpenWorkLeft,
  leavePhase,
  openWorkNow,
  openWorkQuestion,
  SAVE_ANSWER_WAIT_MS,
  setLeavePhase,
} from "@/hooks/open-work";
import type {
  LeaveAnswer,
  LeaveQuestion,
  LeaveRisk,
  OpenWork,
  SessionChangeKind,
} from "@/hooks/open-work";
import { OPEN_WORK_LOCK } from "@/hooks/open-work-flag";
import { fillOpenWorkQuestionSlot } from "@/hooks/open-work-question-slot";
import { getCoreTranslator } from "@/i18n/translator";
import { currentPageHold } from "@/lib/account/page-document";
import {
  isPageStoring,
  pageWorkFailures,
  pageWorkSettled,
  pageWorkUnderWay,
} from "@/lib/account/page-work";
import type { PageWorkKind } from "@/lib/account/page-work";
import { getAnalytics } from "@/lib/analytics/provider";
import { detached } from "@/lib/detached";
import { notifyUserProblem } from "@/lib/errors/user-toast";
import { OpenWorkQuestion } from "@/routes/-open-work-question";

// A sign-out or another organization replaces the whole page, whichever route
// it shows, so whoever changes the session asks here first. `useUnsavedWork`
// registers every open editor.

/** How long the page may take to mount the question. */
const QUESTION_MOUNT_WAIT_MS = 2000;

const ANSWER_LIMITS = {
  "other-tabs": { label: "Reading what other tabs hold", timeoutMs: 1000 },
  save: { label: "Saving open work", timeoutMs: SAVE_ANSWER_WAIT_MS },
};

const captureFailure = (
  error: unknown,
  step: "ask" | "other-tabs" | "save",
) => {
  getAnalytics().captureError(error, {
    fingerprintKey: `settle-open-work:${step}`,
    scope: { type: "handler", handlerId: `settle-open-work.${step}` },
  });
};

/** What fails or does not answer never keeps the person in: undefined then. */
const answerWithin = async <T>(
  ask: () => Promise<T>,
  step: "other-tabs" | "save",
): Promise<T | undefined> => {
  const answer = await Result.tryPromise({
    try: async () => await withTimeout(ask, ANSWER_LIMITS[step]),
    catch: (error) => error,
  });
  if (answer.isErr()) {
    captureFailure(answer.error, step);
    return undefined;
  }
  return answer.value;
};

const isSaved = async (save: () => Promise<boolean>): Promise<boolean> =>
  (await answerWithin(save, "save")) === true;

/** Whether another tab says that it holds work (`open-work-flag.ts`). */
const isWorkInOtherTab = async (): Promise<boolean> => {
  const locks =
    "locks" in navigator
      ? await answerWithin(
          async () => await navigator.locks.query(),
          "other-tabs",
        )
      : undefined;
  return locks?.held?.some(({ name }) => name === OPEN_WORK_LOCK) === true;
};

type LeaveDecision = LeaveAnswer | "unavailable";

const askAboutTheRest = async (
  question: LeaveQuestion,
): Promise<LeaveDecision> => {
  const answer = await Result.tryPromise({
    try: async () => {
      const { ask } = await withTimeout(openWorkQuestion, {
        label: "Mounting the question about open work",
        timeoutMs: QUESTION_MOUNT_WAIT_MS,
      });
      return await ask(question);
    },
    catch: (error) => error,
  });
  if (answer.isErr()) {
    captureFailure(answer.error, "ask");
    return "unavailable";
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
  const cancel = () => {
    cancelled.abort();
    stay.resolve("stay");
  };
  const over = new AbortController();
  const showWait = async () => {
    const question = await openWorkQuestion();
    if (over.signal.aborted) {
      return;
    }
    const hide = question.showWait({ change, work, cancel });
    over.signal.addEventListener("abort", hide, { once: true });
  };
  detached(showWait(), "settle-open-work.show-wait");
  try {
    return await Promise.race([
      run(cancelled.signal).then((value) => ({
        type: "ended" as const,
        value,
      })),
      stay.promise,
    ]);
  } finally {
    over.abort();
  }
};

/** Asks in the dialogs editors have of their own, one at a time. Returns the
 *  work the person leaves. */
const askEditors = async (): Promise<ReadonlySet<OpenWork> | "stay"> => {
  const left = new Set<OpenWork>();
  for (const work of openWorkNow()) {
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
  const saves = openWorkNow().flatMap((work) =>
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

const flushTimedSaves = (mode: "retry" | "pending") => {
  for (const work of openWorkNow()) {
    if (work.asks === "timed") {
      work.flush(mode);
    }
  }
};

/** Lets the saves and transfers of the page finish before its session goes. A
 *  file still being prepared for the person does not count as unfinished: it
 *  can be prepared again. */
const waitForPageWork = async (
  change: SessionChangeKind,
): Promise<{ isUnfinished: () => boolean } | "stay"> => {
  flushTimedSaves("retry");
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
        flushTimedSaves("pending");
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
 * each kind; with work in another tab, that question is for the editors too.
 */
const askOpenWork = async (
  change: SessionChangeKind,
  cancelled: () => boolean,
): Promise<LeaveDecision> => {
  const isElsewhere = change === "sign-out" && (await isWorkInOtherTab());
  const left = isElsewhere ? new Set<OpenWork>() : await askEditors();
  if (left === "stay") {
    return "stay";
  }
  const saved = await saveOpenWork(change);
  // `leaveOpenWork` can have ended the session meanwhile.
  if (saved === "stay" || isOpenWorkLeft()) {
    return "stay";
  }
  const pageWork = await waitForPageWork(change);
  if (pageWork === "stay" || isOpenWorkLeft() || cancelled()) {
    return "stay";
  }
  const isUnfinished = () => !saved.isAllSaved || pageWork.isUnfinished();
  const isUnsaved = () =>
    openWorkNow().some((work) => !left.has(work) && work.isUnsaved());
  const readRisk = (): LeaveRisk | null => {
    if (isElsewhere) {
      return isUnfinished() || isUnsaved() ? "both-tabs" : "other-tab";
    }
    if (isUnfinished()) {
      return "unfinished-work";
    }
    return isUnsaved() ? "unsaved-changes" : null;
  };
  return readRisk() === null ? "leave" : await askAboutTheRest({ readRisk });
};

/** A voluntary sign-in can replace the cookie in every tab. Never offer to
 * discard work here. Only a fresh click with nothing pending can open a tab. */
export const prepareSignIn = async (open: () => void) => {
  if (leavePhase() !== "idle") {
    return "stay";
  }
  const unsaved = () => openWorkNow().some((work) => work.isUnsaved());
  const before = pageWorkFailures();
  if (!isPageStoring() && !unsaved()) {
    open();
    return "opened";
  }
  setLeavePhase("asking");
  fillOpenWorkQuestionSlot(OpenWorkQuestion);
  try {
    const saved = await saveOpenWork("organization");
    if (saved === "stay" || isOpenWorkLeft()) {
      return "stay";
    }
    const pageWork = await waitForPageWork("organization");
    if (pageWork === "stay" || isOpenWorkLeft()) {
      return "stay";
    }
    return saved.isAllSaved &&
      !pageWork.isUnfinished() &&
      !unsaved() &&
      before === pageWorkFailures()
      ? "saved"
      : "unsaved";
  } finally {
    if (!isOpenWorkLeft()) {
      setLeavePhase("idle");
    }
  }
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

type SessionChange<T> = (left: SettledWork) => Promise<T>;

const runChange = async <T>(change: SessionChange<T>): Promise<T> => {
  const state = { isCurrent: true };
  setLeavePhase("changing");
  try {
    return await change({
      [SETTLED]: true,
      isCurrent: () => state.isCurrent,
      // At once: the next document is asked for while the change still runs.
      endPage: () => {
        setLeavePhase("page-ends");
      },
    });
  } finally {
    state.isCurrent = false;
    // After a change that failed, the page and the work are still there.
    if (leavePhase() !== "page-ends") {
      setLeavePhase("idle");
    }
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
  kind: SessionChangeKind | "held-page" = "organization",
): Promise<SessionChangeOutcome<T>> => {
  const hold = kind === "held-page" ? currentPageHold() : undefined;
  if (
    hold === null ||
    leavePhase() === "asking" ||
    leavePhase() === "changing"
  ) {
    return { type: "stayed" };
  }
  setLeavePhase("asking");
  fillOpenWorkQuestionSlot(OpenWorkQuestion);
  const cancelled = () => hold !== undefined && hold !== currentPageHold();
  let answer: LeaveDecision;
  try {
    answer = await askOpenWork(
      kind === "held-page" ? "organization" : kind,
      cancelled,
    );
  } finally {
    // `leaveOpenWork` can have ended the session while the question was open.
    if (!isOpenWorkLeft()) {
      setLeavePhase("idle");
    }
  }
  // A missing question must not prevent ordinary sign-out.
  if (hold && answer === "unavailable") {
    notifyUserProblem("reported", getCoreTranslator()("errors.api.unknown"));
    return { type: "stayed" };
  }
  return answer === "stay" || isOpenWorkLeft() || cancelled()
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
