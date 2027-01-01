import { Result } from "better-result";
import * as v from "valibot";

import { joinChunks } from "@/state/dictation-chunks";
import type { KeyboardTimerAction, KeyboardTimerResult } from "@/state/timers";

/**
 * The stella keyboard's side of the app, without the device: what the
 * keyboard's link and the native session (`modules/keyboard-dictation`)
 * hand over, and how a keyboard dictation's pieces become its text.
 */

/**
 * The languages the keyboard settings offer, `auto` first: the
 * transcription then hears which one is spoken. The keyboard's own list
 * (`KeyboardDictationBridge.swift`) is pinned to this one by its test.
 */
export const KEYBOARD_LANGUAGES = [
  "auto",
  "cs",
  "sk",
  "en",
  "de",
  "pl",
] as const;

export type KeyboardLanguage = (typeof KEYBOARD_LANGUAGES)[number];

/**
 * The keyboard's letter layouts, as Settings offers them. The keyboard's own
 * list (`KeyboardLayoutChoice` in the bridge) is pinned to this one.
 */
export const ANDROID_KEYBOARD_LAYOUTS = ["qwertz", "qwerty"] as const;
export const KEYBOARD_LAYOUTS = [
  ...ANDROID_KEYBOARD_LAYOUTS,
  "sk",
  "de",
  "fr",
  "es",
  "it",
  "pt",
  "pl",
  "tr",
  "sv",
  "da",
  "no",
  "fi",
  "nl",
  "ro",
  "hu",
  "el",
  "ru",
  "uk",
  "ar",
  "he",
] as const;

export type KeyboardLayout = (typeof KEYBOARD_LAYOUTS)[number];

/**
 * Key and dictation haptic feedback strength; `off` disables every haptic
 * generator across the keyboard. Pinned to `KeyboardHapticsChoice` in the bridge.
 */
export const KEYBOARD_HAPTICS = ["off", "light", "medium", "strong"] as const;

export type KeyboardHaptics = (typeof KEYBOARD_HAPTICS)[number];

/** One cloud dictation model synced to the keyboard extension. */
export type KeyboardCloudModel = {
  readonly id: string;
  readonly label: string;
};

/**
 * Android reports only an explicit pick. iOS reports its resolved layout.
 */
export const defaultKeyboardLayout = (locale: string): KeyboardLayout => {
  const language = locale.split("-")[0];
  return language === "cs" || language === "sk" ? "qwertz" : "qwerty";
};

/** The language the transcription is told: none for `auto`. */
export const transcriptionLanguage = (
  language: KeyboardLanguage,
): string | undefined => (language === "auto" ? undefined : language);

/**
 * How long the app keeps the microphone warm after a keyboard dictation, in
 * seconds. Off (0), the keyboard opens the app for every dictation.
 */
export const KEEP_WARM_CHOICES = [0, 300, 900, 3600] as const;

export type KeepWarm = (typeof KEEP_WARM_CHOICES)[number];

/** What the session keeps; anything else is a setting this build never wrote, so off. */
export const keepWarmOf = (seconds: number): KeepWarm =>
  KEEP_WARM_CHOICES.find((choice) => choice === seconds) ?? 0;

/**
 * The app ignores older links before requesting microphone access
 * (`handoffWindowMs` in the bridge).
 */
export const KEYBOARD_HANDOFF_WINDOW_MS = 10_000;

/** What the keyboard's link asks the app to do as it opens. */
export type KeyboardHandoff =
  | {
      readonly type: "record";
      readonly jobId: string;
      readonly language: KeyboardLanguage;
      readonly modelId?: string | undefined;
    }
  | { readonly type: "ignored" };

const handoffSchema = v.object({
  job: v.pipe(v.string(), v.uuid()),
  language: v.picklist(KEYBOARD_LANGUAGES),
  model: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(128))),
  at: v.pipe(v.string(), v.digits(), v.transform(Number)),
});

/**
 * The keyboard's link, read from the route's parameters: a fresh one starts
 * the dictation it names, once `claim` confirms the keyboard itself left
 * that dictation in the App Group (any app can open the link, only the
 * keyboard can write there); a stale, partial, foreign or unclaimed one
 * leaves the microphone untouched.
 */
export const readKeyboardHandoff = (
  params: Readonly<Record<string, string | string[] | undefined>>,
  now: number,
  claim: (jobId: string, language: KeyboardLanguage) => boolean,
): KeyboardHandoff => {
  const parsed = v.safeParse(handoffSchema, params);
  if (!parsed.success) {
    return { type: "ignored" };
  }
  const { at, job, language, model } = parsed.output;
  const age = now - at;
  return age >= 0 && age <= KEYBOARD_HANDOFF_WINDOW_MS && claim(job, language)
    ? {
        type: "record",
        jobId: job,
        language,
        ...(model === undefined ? {} : { modelId: model }),
      }
    : { type: "ignored" };
};

export type RecordingRequest = Extract<KeyboardHandoff, { type: "record" }>;

export type HandoffStart =
  | { readonly type: "started"; readonly jobId: string }
  | { readonly type: "denied" }
  | { readonly type: "ignored" }
  | { readonly type: "failed"; readonly request: RecordingRequest };

type HandoffOptions = {
  current: () => boolean;
  active: () => boolean;
  wait: (ms: number) => Promise<void>;
  claim: () => KeyboardHandoff;
  permission: () => Promise<{ granted: boolean }>;
  open: (request: RecordingRequest) => "started" | "denied" | "failed";
};

// Opening the host and dismissing a permission prompt can both leave the
// audio session inactive for a moment. Never start after leaving the screen.
export const startKeyboardHandoff = async ({
  current,
  active,
  wait,
  claim,
  permission,
  open,
}: HandoffOptions): Promise<HandoffStart> => {
  const foreground = async () => {
    for (
      let attempt = 0;
      attempt < 30 && current() && !active();
      attempt += 1
    ) {
      await wait(100);
    }
    return current() && active();
  };
  if (!(await foreground()) || !current()) {
    return { type: "ignored" };
  }
  const request = claim();
  if (request.type === "ignored") {
    return request;
  }
  const access = await Result.tryPromise(permission);
  if (!current()) {
    return { type: "ignored" };
  }
  if (access.isErr()) {
    return { type: "failed", request };
  }
  if (!access.value.granted) {
    return { type: "denied" };
  }
  for (const delay of [0, 250, 500]) {
    if (delay > 0) {
      await wait(delay);
    }
    if (!(await foreground()) || !current()) {
      return { type: "ignored" };
    }
    const result = open(request);
    if (result === "started") {
      return { type: result, jobId: request.jobId };
    }
    if (result === "denied") {
      return { type: result };
    }
  }
  return { type: "failed", request };
};

const pieceSchema = v.object({
  jobId: v.pipe(v.string(), v.uuid()),
  index: v.pipe(v.number(), v.integer(), v.minValue(0)),
  /** Absent when the piece held no audio: a stop right after a cut. */
  uri: v.optional(v.string()),
  language: v.picklist(KEYBOARD_LANGUAGES),
  modelId: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(128))),
  durationMs: v.number(),
  last: v.boolean(),
  /** Something may have been said here, and the recorder kept no audio of it. */
  lost: v.optional(v.literal(true)),
  cancelled: v.optional(v.literal(true)),
});

/** One recorded piece of a keyboard dictation, as the session hands it over. */
export type KeyboardPiece = v.InferOutput<typeof pieceSchema>;

/**
 * The session's pieces. The native module and this bundle ship together
 * (an update reaches only builds of the same native fingerprint), so any
 * other shape is a bug, and fails loudly.
 */
export const parseKeyboardPieces = (raw: unknown): KeyboardPiece[] =>
  v.parse(v.array(pieceSchema), raw);

const statusSchema = v.object({
  active: v.boolean(),
  phase: v.picklist(["ready", "starting", "recording", "transcribing"]),
  audioLevel: v.optional(v.pipe(v.number(), v.minValue(0), v.maxValue(1))),
  failedStartJobId: v.optional(v.pipe(v.string(), v.uuid())),
  keepWarmSeconds: v.number(),
  warmUntil: v.optional(v.number()),
  jobId: v.optional(v.string()),
  keyboardSeenAt: v.optional(v.number()),
  inserted: v.optional(v.object({ jobId: v.string(), at: v.number() })),
  language: v.optional(v.picklist(KEYBOARD_LANGUAGES)),
  layout: v.optional(v.picklist(KEYBOARD_LAYOUTS)),
  haptics: v.optional(v.picklist(KEYBOARD_HAPTICS)),
  selectedModelId: v.optional(v.string()),
});

/** The session as the app shows it. */
type KeyboardSession =
  | { readonly type: "off" }
  | {
      readonly type: "warm";
      readonly phase: v.InferOutput<typeof statusSchema>["phase"];
      readonly audioLevel?: number;
      /** When a session with nothing under way closes. */
      readonly warmUntil: number;
      readonly jobId: string | undefined;
    };

export type KeyboardStatus = {
  readonly session: KeyboardSession;
  readonly failedStartJobId?: string;
  readonly keepWarm: KeepWarm;
  /** When the keyboard last ran with Full Access; null before it has. */
  readonly keyboardSeenAt: number | null;
  readonly inserted?: { jobId: string; at: number };
  /** The active layout, or null before a pick on Android. */
  readonly layout: KeyboardLayout | null;
  readonly language: KeyboardLanguage;
  /** Key and dictation haptic strength; `off` disables all haptics. */
  readonly haptics: KeyboardHaptics;
  /** Cloud dictation model selected on the keyboard; null for default. */
  readonly selectedModelId: string | null;
};

/** The session's status, as `parseKeyboardPieces` reads its pieces. */
export const parseKeyboardStatus = (raw: unknown): KeyboardStatus => {
  const {
    active,
    audioLevel,
    failedStartJobId,
    haptics,
    jobId,
    keepWarmSeconds,
    keyboardSeenAt,
    inserted,
    language,
    layout,
    phase,
    selectedModelId,
    warmUntil,
  } = v.parse(statusSchema, raw);
  return {
    ...(failedStartJobId === undefined ? {} : { failedStartJobId }),
    session: active
      ? {
          type: "warm",
          phase,
          warmUntil: warmUntil ?? 0,
          jobId,
          ...(phase === "recording" && audioLevel !== undefined
            ? { audioLevel }
            : {}),
        }
      : { type: "off" },
    keepWarm: keepWarmOf(keepWarmSeconds),
    keyboardSeenAt: keyboardSeenAt ?? null,
    ...(inserted ? { inserted } : {}),
    layout: layout ?? null,
    language: language ?? KEYBOARD_LANGUAGES[0],
    haptics: haptics ?? "off",
    selectedModelId:
      selectedModelId !== undefined && selectedModelId !== ""
        ? selectedModelId
        : null,
  };
};

/** A previous link must never expose controls for another dictation. */
export const handoffSession = (
  status: KeyboardStatus | null,
  jobId: string,
) => {
  if (status?.failedStartJobId === jobId) {
    return { type: "failed" } as const;
  }
  const session = status?.session;
  if (
    session?.type !== "warm" ||
    (session.phase !== "ready" && session.jobId !== jobId)
  ) {
    return { type: "off" } as const;
  }
  return session;
};

/** What a keyboard dictation came to, for the keyboard to insert or say. */
export type KeyboardOutcome =
  | { readonly type: "text"; readonly text: string }
  /** Text with a piece missing, which the keyboard inserts and says. */
  | { readonly type: "partial"; readonly text: string }
  | { readonly type: "silent" }
  | { readonly type: "failed" };

type KeyboardJobsOptions<Setup> = {
  /** What the dictation is transcribed with, read once per dictation. */
  readonly prepare: () => Promise<Setup>;
  /** One piece's text, null when it could not be transcribed. */
  readonly transcribe: (
    piece: {
      readonly uri: string;
      readonly language: KeyboardLanguage;
      readonly modelId?: string | undefined;
    },
    setup: Setup,
  ) => Promise<string | null>;
  /**
   * The joined text as the person gets it: cleaned up when they chose that,
   * with the languages its pieces were recorded in.
   */
  readonly finish: (
    joined: string,
    setup: Setup,
    languages: readonly KeyboardLanguage[],
  ) => Promise<string>;
  readonly deliver: (jobId: string, outcome: KeyboardOutcome) => void;
};

type Job<Setup> = {
  readonly setup: Promise<Setup>;
  /** Each piece's text by its index, transcribed as it arrives. */
  readonly pieces: Map<number, Promise<string | null>>;
  /** Every index taken, a last piece without audio included. */
  readonly seen: Set<number>;
  /** The keyboard languages its pieces were recorded in. */
  readonly languages: Set<KeyboardLanguage>;
  /** The last piece's index, once it came. */
  last: number | undefined;
};

/**
 * Keyboard dictations under way. Each piece is transcribed as it arrives,
 * while the next is recorded; the dictation ends once its last piece and
 * every one before it have come, in whatever order, and its pieces' texts
 * are joined in spoken order and delivered. A piece that failed or was
 * lost leaves a gap: the rest is still delivered, as partial. With nothing
 * heard, the outcome says whether nothing was said or nothing could be
 * transcribed.
 */
export const keyboardJobs = <Setup>(options: KeyboardJobsOptions<Setup>) => {
  const jobs = new Map<string, Job<Setup>>();
  return {
    /** Takes pieces in; settles once every dictation they ended is delivered, and never rejects. */
    take: async (pieces: readonly KeyboardPiece[]): Promise<void> => {
      const ended: Promise<void>[] = [];
      for (const piece of pieces) {
        if (piece.cancelled) {
          jobs.delete(piece.jobId);
          continue;
        }
        const job = jobs.get(piece.jobId) ?? {
          setup: options.prepare(),
          pieces: new Map(),
          seen: new Set(),
          languages: new Set(),
          last: undefined,
        };
        jobs.set(piece.jobId, job);
        const { uri } = piece;
        if (piece.lost) {
          job.pieces.set(piece.index, Promise.resolve(null));
        } else if (uri !== undefined) {
          job.pieces.set(piece.index, transcribed(options, job, uri, piece));
        }
        job.seen.add(piece.index);
        job.languages.add(piece.language);
        if (piece.last) {
          job.last = piece.index;
        }
        if (job.last !== undefined && job.seen.size > job.last) {
          jobs.delete(piece.jobId);
          ended.push(conclude(options, job, piece.jobId));
        }
      }
      await Promise.all(ended);
    },
  };
};

const transcribed = async <Setup>(
  options: KeyboardJobsOptions<Setup>,
  job: Job<Setup>,
  uri: string,
  { language, modelId }: KeyboardPiece,
): Promise<string | null> => {
  const text = await Result.tryPromise(
    async () =>
      await options.transcribe({ uri, language, modelId }, await job.setup),
  );
  return text.isOk() ? text.value : null;
};

const conclude = async <Setup>(
  options: KeyboardJobsOptions<Setup>,
  job: Job<Setup>,
  jobId: string,
): Promise<void> => {
  const texts = await Promise.all(
    // A fresh array, sorted in place: Hermes has no `toSorted`.
    [...job.pieces.entries()]
      .toSorted(([first], [second]) => first - second)
      .map(async ([, text]) => await text),
  );
  const heard = texts.filter((text) => text !== null);
  const joined = joinChunks(heard);
  const missing = heard.length < texts.length;
  if (joined === "") {
    options.deliver(jobId, { type: missing ? "failed" : "silent" });
    return;
  }
  const finished = await Result.tryPromise(
    async () =>
      await options.finish(joined, await job.setup, [...job.languages]),
  );
  const text =
    finished.isOk() && finished.value !== "" ? finished.value : joined;
  options.deliver(jobId, { type: missing ? "partial" : "text", text });
};

const timerNotices = {
  start: "timerStarted",
  pause: "timerPaused",
  resume: "timerResumed",
} as const satisfies Record<
  Exclude<KeyboardTimerResult, string>["action"],
  string
>;

export type KeyboardTimerNotice =
  | (typeof timerNotices)[keyof typeof timerNotices]
  | Extract<KeyboardTimerResult, string>;

export type KeyboardTimerHost = {
  take: () => string | null;
  run: (action: KeyboardTimerAction) => Promise<KeyboardTimerResult>;
  finish: (id: string, notice: KeyboardTimerNotice) => boolean;
};

/** A queued native event may outlive its sign-in. Never claim a tap after detach. */
export const keyboardTimerHost = ({ take, run, finish }: KeyboardTimerHost) => {
  let active = true;
  const isActive = () => active;
  let pending = false;
  let next: KeyboardTimerAction = { action: "quick" };
  return {
    drain: async () => {
      if (!active) {
        return;
      }
      const id = take();
      if (id === null) {
        return;
      }
      if (pending) {
        // A new native request can arrive after the previous reply timed out.
        finish(id, "timerUnknown");
        return;
      }
      pending = true;
      const action = next;
      next = { action: "quick" };
      const result = await Result.tryPromise(async () => run(action));
      pending = false;
      if (!isActive()) {
        return;
      }
      if (result.isErr()) {
        finish(id, "timerUnknown");
        return;
      }
      const change = result.value;
      if (typeof change === "string") {
        finish(id, change);
        return;
      }
      // Only a result the IME actually accepted can turn a neutral tap
      // into a guarded command for this particular timer.
      if (finish(id, timerNotices[change.action])) {
        next = {
          action: change.state === "running" ? "quickPause" : "quickResume",
          timerId: change.id,
        };
      }
    },
    close: () => {
      active = false;
    },
  };
};
