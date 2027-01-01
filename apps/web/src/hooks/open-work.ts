import type { PageWorkKind } from "@/lib/account/page-work";

// The open work of the page, and the one question about it. Whoever changes
// the session settles it first (`settle-open-work.ts`).

/**
 * How long a save, or a file being prepared, may take before the person decides
 * without it: well over what either needs, and short enough to be waited for.
 * An upload has a limit of its own.
 */
export const SAVE_ANSWER_WAIT_MS = 10_000;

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
  /** Retry a previous failure once, then only flush new edits during the wait. */
  | {
      asks: "timed";
      isUnsaved: () => boolean;
      flush: (mode: "retry" | "pending") => void;
    };

let openWork: readonly OpenWork[] = [];

export const openWorkNow = (): readonly OpenWork[] => openWork;

/** Has the work asked about before the session changes, until the returned
 *  function is called. */
export const registerOpenWork = (work: OpenWork): (() => void) => {
  openWork = [...openWork, work];
  return () => {
    openWork = openWork.filter((other) => other !== work);
  };
};

/** The unfinished work of the page, which the question names. */
export type LeaveRisk =
  /** Changes nobody has saved yet. */
  | "unsaved-changes"
  /** A save or an upload that failed or takes too long. */
  | "unfinished-work"
  /** Work that only another tab or window holds. */
  | "other-tab"
  /** Work here and in another tab or window. */
  | "both-tabs";

export type LeaveQuestion = {
  /** Null once nothing is at risk. Editors tell what they saved through their
   *  next render, so whoever asks reads it after that. */
  readonly readRisk: () => LeaveRisk | null;
};

type OpenWorkQuestion = {
  ask: (question: LeaveQuestion) => Promise<LeaveAnswer>;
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

/** Mounted with the first change of the session. */
let mounted: OpenWorkQuestion | null = null;
let mounting = Promise.withResolvers<OpenWorkQuestion>();

/** Mounts the one question for whatever the dialogs of the editors and their
 *  saves have not settled. */
export const registerOpenWorkQuestion = (
  question: OpenWorkQuestion,
): (() => void) => {
  mounted = question;
  mounting.resolve(question);
  return () => {
    if (mounted === question) {
      mounted = null;
      mounting = Promise.withResolvers();
    }
  };
};

/** The mounted question, once there is one. */
export const openWorkQuestion = async (): Promise<OpenWorkQuestion> =>
  await mounting.promise;

export type LeavePhase = "idle" | "asking" | "changing" | "page-ends";

let phase: LeavePhase = "idle";

export const leavePhase = (): LeavePhase => phase;

/** For `settle-open-work.ts`, which runs the change. */
export const setLeavePhase = (next: LeavePhase): void => {
  phase = next;
};

/** Whether the person has left the open work: neither a navigation nor the
 *  browser asks about it a second time. */
export const isOpenWorkLeft = (): boolean =>
  phase === "changing" || phase === "page-ends";
