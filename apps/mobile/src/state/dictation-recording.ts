import { Result } from "better-result";

/** Anything shorter was no dictation, whoever ended it. */
export const SHORTEST_DICTATION_MS = 300;

/** Whether what ran for `ranMs` may hold words. */
const ranLongEnough = (ranMs: number): boolean =>
  ranMs >= SHORTEST_DICTATION_MS;

export type PieceClock = ReturnType<typeof createPieceClock>;

/**
 * How long the current piece has run, by `now`, a clock that only moves
 * forward: from the call that records it to the first that asks it to stop.
 * The recorder's own reading comes late, or not at all.
 */
export const createPieceClock = (now: () => number) => {
  let piece: { startedAt: number; stoppedAt: number | null } | null = null;
  const ranMs = () =>
    piece === null ? 0 : (piece.stoppedAt ?? now()) - piece.startedAt;
  return {
    begin: () => {
      piece = { startedAt: now(), stoppedAt: null };
    },
    stop: () => {
      if (piece !== null) {
        piece.stoppedAt ??= now();
      }
    },
    /** 0 between pieces. */
    ranMs,
    /** Closes the piece; how long it ran. */
    end: () => {
      const ran = ranMs();
      piece = null;
      return ran;
    },
  };
};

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
type RecordingEnd = {
  readonly url: string | null;
  readonly hasError: boolean;
  readonly mediaServicesDidReset?: boolean | undefined;
};

/**
 * What an ended recording gives its dictation: the audio to transcribe,
 * whether something may have been said that no audio holds, which the person
 * hears of, and whether the dictation goes on with another recording. After
 * a restart of the system's audio without an error the recorder is ready
 * again, so the dictation goes on past the gap. One the person ended holds
 * words once it `ranMs` long enough; Android ends a shorter tap with an
 * error of its own.
 */
export const recordingLeaves = (
  { url, hasError, mediaServicesDidReset = false }: RecordingEnd,
  { meaning, ranMs }: { meaning: StopMeaning; ranMs: number },
): {
  readonly audio: string | null;
  readonly gap: boolean;
  readonly goesOn: boolean;
} =>
  meaning === "cancel"
    ? { audio: null, gap: false, goesOn: false }
    : {
        audio: url,
        gap:
          mediaServicesDidReset ||
          (hasError && (meaning === "cut" || ranLongEnough(ranMs))),
        goesOn: meaning === "cut" && !hasError,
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
