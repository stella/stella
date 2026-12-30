/**
 * The one owner of what the Transcribe window may start: the file native
 * code holds, the start on its way and what the start view says about them.
 * Whatever makes native code let go of the file empties the desk at once, so
 * an answer that arrives later finds nothing to offer or start.
 */

import { panic } from "better-result";

import type { FileChoice, TranscribeDestination } from "./transcribe-logic";

export type ReadyFile = Extract<FileChoice, { status: "ready" }>;
type RefusedFile = Extract<FileChoice, { status: "refused" }>;

/** Whether a start can go out now. A file for stella AI whose model is not
 *  shown yet waits for the user. */
export type StartReadiness = "usable" | "awaitsModel" | "unusable";

/** What the start view says about the last file it was given. A kept file
 *  starts only when the user asks. */
export type StartNotice =
  | { type: "none" }
  | { type: "refused"; file: RefusedFile }
  | { type: "kept"; file: ReadyFile }
  | { type: "failed"; kept: ReadyFile | null };

export type StartDeskState = {
  /** Native code takes no file while the window shows a session, so one
   *  announced then was already let go of. */
  phase: "choosing" | "session";
  /** The newest choice announced: events can arrive out of order. */
  newest: number;
  /** The file native code holds, as far as the window has heard. */
  held: ReadyFile | null;
  /** The file whose start has no answer yet; the held one may be newer. */
  sending: ReadyFile | null;
  /** A live recording on its way, or the last one that did not start. */
  live: "idle" | "starting" | "failed" | "lidClosed";
  notice: StartNotice;
};

export type StartDeskEvent =
  | { type: "fileAnnounced"; choice: FileChoice; readiness: StartReadiness }
  | { type: "keptFileAsked"; readiness: StartReadiness }
  | { type: "startSucceeded" }
  | {
      type: "startFailed";
      destination: TranscribeDestination;
      readiness: StartReadiness;
    }
  | { type: "liveAsked" }
  | { type: "liveFailed"; reason?: "lidClosed" }
  /** Native code let go of the file for a live recording. */
  | { type: "liveStarted" }
  /** The window asked native code to forget the file. */
  | { type: "sessionEnded" };

const EMPTY_DESK: StartDeskState = {
  phase: "choosing",
  newest: 0,
  held: null,
  sending: null,
  live: "idle",
  notice: { type: "none" },
};

type StartDeskStep = {
  desk: StartDeskState;
  /** The file to start now. */
  start: ReadyFile | null;
};

const rest = (desk: StartDeskState): StartDeskStep => ({ desk, start: null });

const settledLive = (live: StartDeskState["live"]): StartDeskState["live"] =>
  live === "failed" || live === "lidClosed" ? "idle" : live;

const begin = (
  before: StartDeskState,
  file: ReadyFile,
  readiness: StartReadiness,
): StartDeskStep => {
  const desk = { ...before, held: file, live: settledLive(before.live) };
  switch (readiness) {
    case "usable":
      return {
        desk: { ...desk, sending: file, notice: { type: "none" } },
        start: file,
      };
    case "awaitsModel":
      return rest({ ...desk, notice: { type: "kept", file } });
    case "unusable":
      return rest({ ...desk, notice: { type: "failed", kept: null } });
    default:
      readiness satisfies never;
      return panic("Unknown start readiness");
  }
};

/** The file the start view offers to start, if any. */
export const keptFile = (notice: StartNotice): ReadyFile | null => {
  switch (notice.type) {
    case "kept":
      return notice.file;
    case "failed":
      return notice.kept;
    case "none":
    case "refused":
      return null;
    default:
      notice satisfies never;
      return panic("Unknown start notice");
  }
};

const nextDesk = (
  desk: StartDeskState,
  event: StartDeskEvent,
): StartDeskStep => {
  switch (event.type) {
    case "fileAnnounced": {
      const { choice, readiness } = event;
      if (choice.selection < desk.newest) {
        return rest(desk);
      }
      const heard = { ...desk, newest: choice.selection };
      if (desk.phase === "session") {
        return rest(heard);
      }
      if (choice.status === "refused") {
        return rest({
          ...heard,
          held: null,
          notice: { type: "refused", file: choice },
        });
      }
      // Native code starts only the file it holds, so this one is next once
      // the start on its way is answered.
      return desk.sending === null
        ? begin(heard, choice, readiness)
        : rest({ ...heard, held: choice });
    }
    case "keptFileAsked": {
      const file = keptFile(desk.notice);
      return file === null || desk.sending !== null
        ? rest(desk)
        : begin(desk, file, event.readiness);
    }
    case "startSucceeded":
      return rest({
        ...desk,
        phase: "session",
        held: null,
        sending: null,
        notice: { type: "none" },
      });
    case "startFailed": {
      const answered = { ...desk, sending: null };
      if (desk.held === null) {
        return rest(answered);
      }
      // With stella AI the model is read again first, so the file waits for
      // the user until the model, and any warning about it, is shown again.
      if (event.destination === "cloud") {
        return rest({
          ...answered,
          notice: { type: "failed", kept: desk.held },
        });
      }
      return desk.held.selection === desk.sending?.selection
        ? rest({ ...answered, notice: { type: "failed", kept: null } })
        : begin(answered, desk.held, event.readiness);
    }
    case "liveAsked":
      return rest({ ...desk, live: "starting" });
    case "liveFailed":
      return rest({
        ...desk,
        live: event.reason === "lidClosed" ? "lidClosed" : "failed",
      });
    case "liveStarted":
      return rest({
        ...desk,
        phase: "session",
        held: null,
        live: "idle",
        notice: { type: "none" },
      });
    case "sessionEnded":
      return rest({
        ...desk,
        phase: "choosing",
        held: null,
        live: settledLive(desk.live),
        notice: { type: "none" },
      });
    default:
      event satisfies never;
      return panic("Unknown start event");
  }
};

/** Keeps the desk outside React, so an event reads what the last one left. */
export const createStartDesk = () => {
  let desk = EMPTY_DESK;
  const listeners = new Set<() => void>();
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => desk,
    /** Returns the file to start now, if any. */
    send: (event: StartDeskEvent): ReadyFile | null => {
      const next = nextDesk(desk, event);
      desk = next.desk;
      for (const listener of listeners) {
        listener();
      }
      return next.start;
    },
  };
};

export type StartDesk = ReturnType<typeof createStartDesk>;
