import { Result } from "better-result";

/** Anything shorter was no dictation, whoever ended it. */
export const SHORTEST_DICTATION_MS = 300;

/** Whether what ran for `ranMs` may hold words. */
const ranLongEnough = (ranMs: number): boolean =>
  ranMs >= SHORTEST_DICTATION_MS;

export type RecordedPiece = ReturnType<typeof createRecordedPiece>;

/**
 * The piece a dictation records now, one after the other: how long it ran,
 * by `now`, a clock that only moves forward, and the stop asked of it. It
 * runs from the call that records it to the first that asks it to stop; the
 * recorder's own reading comes late, or not at all.
 */
export const createRecordedPiece = (now: () => number) => {
  let open: { readonly startedAt: number; stoppedAt: number | null } | null =
    null;
  const ranMs = () =>
    open === null ? 0 : (open.stoppedAt ?? now()) - open.startedAt;
  const isStopping = () => open !== null && open.stoppedAt !== null;
  return {
    begin: () => {
      open = { startedAt: now(), stoppedAt: null };
    },
    /** 0 between pieces. */
    ranMs,
    isStopping,
    /**
     * Asks the recorder to stop (`stop`), once per piece. `none`: its
     * finished status follows or already came, or no piece is open. When the
     * recorder refuses, `again`: a cut waits for the next pause; else the
     * piece ends here, as the person meant. An answer for an earlier piece
     * leaves the one open now alone.
     */
    stop: async ({
      stop,
      meaning,
    }: {
      stop: () => Promise<void>;
      meaning: () => StopMeaning;
    }): Promise<"none" | "again" | "finish" | "cancel"> => {
      const asked = open;
      if (asked === null || isStopping()) {
        return "none";
      }
      asked.stoppedAt = now();
      const stopped = await Result.tryPromise(stop);
      if (stopped.isOk() || open !== asked) {
        return "none";
      }
      const refused = meaning();
      if (refused !== "cut") {
        return refused;
      }
      asked.stoppedAt = null;
      return "again";
    },
    /** Closes the piece; how long it ran. */
    end: () => {
      const ran = ranMs();
      open = null;
      return ran;
    },
  };
};

/** How a piece ends whose recorder refused to stop: with no audio. */
export const REFUSED_STOP = {
  url: null,
  hasError: true,
} as const satisfies RecordingEnd;

/**
 * What it means that the system ends a dictation (a call, Siri, the
 * microphone unplugged): it is transcribed when it ran long enough, its
 * finished pieces (`doneMs`) counted.
 */
export const systemStop = ({
  doneMs,
  ranMs,
}: {
  doneMs: number;
  ranMs: number;
}): StopMeaning => (ranLongEnough(doneMs + ranMs) ? "finish" : "cancel");

/** What the next stop of the recorder means. */
export type StopMeaning = "cut" | "finish" | "cancel";

/** How the recorder says a recording ended. */
export type RecordingEnd = {
  readonly url: string | null;
  readonly hasError: boolean;
  readonly mediaServicesDidReset?: boolean | undefined;
};

/**
 * What an ended recording gives its dictation: the audio to transcribe,
 * whether something may have been said that no audio holds, which the person
 * hears of, and whether the dictation goes on with another recording
 * (`next`). After a restart of the system's audio without an error the
 * recorder is ready again, so the dictation goes on past the gap, once the
 * microphone is opened anew (`reopen`): the restart undid that. One the
 * person ended holds words once it `ranMs` long enough; Android ends a
 * shorter tap with an error of its own.
 */
export const recordingLeaves = (
  { url, hasError, mediaServicesDidReset = false }: RecordingEnd,
  { meaning, ranMs }: { meaning: StopMeaning; ranMs: number },
): {
  readonly audio: string | null;
  readonly gap: boolean;
  readonly next: "none" | "record" | "reopen";
} =>
  meaning === "cancel"
    ? { audio: null, gap: false, next: "none" }
    : {
        audio: url,
        gap:
          mediaServicesDidReset ||
          (hasError && (meaning === "cut" || ranLongEnough(ranMs))),
        next: nextAfter(meaning === "cut" && !hasError, mediaServicesDidReset),
      };

const nextAfter = (goesOn: boolean, restarted: boolean) => {
  if (!goesOn) {
    return "none";
  }
  return restarted ? "reopen" : "record";
};

/**
 * Starts a dictation's first piece. A recorder that refuses leaves nothing
 * behind: `undo` forgets the dictation and gives the microphone back.
 */
export const recordFirst = async ({
  record,
  undo,
}: {
  record: () => void;
  undo: () => Promise<void>;
}): Promise<"recording" | "failed"> => {
  if (Result.try(record).isOk()) {
    return "recording";
  }
  await undo();
  return "failed";
};

/**
 * Records the next piece after a cut. `ended`: the person stopped or left
 * meanwhile. `gap`: they still speak, and the recorder cannot go on.
 */
export const recordNext = async ({
  prepare,
  record,
  wanted,
}: {
  prepare: () => Promise<void>;
  record: () => void;
  wanted: () => boolean;
}): Promise<"recording" | "ended" | "gap"> => {
  const prepared = await Result.tryPromise(prepare);
  if (!wanted()) {
    return "ended";
  }
  return prepared.isOk() && Result.try(record).isOk() ? "recording" : "gap";
};
