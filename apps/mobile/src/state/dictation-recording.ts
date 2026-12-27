import { Result } from "better-result";

/** Anything shorter was no dictation, whoever ended it. */
export const SHORTEST_DICTATION_MS = 300;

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
          (hasError && (meaning === "cut" || ranMs >= SHORTEST_DICTATION_MS)),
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
