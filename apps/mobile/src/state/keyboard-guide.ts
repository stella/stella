import * as v from "valibot";

import type {
  KeyboardLayout,
  KeyboardOutcome,
  KeyboardStatus,
} from "./keyboard-dictation";

const guideSchema = v.object({
  added: v.optional(v.boolean()),
  selected: v.optional(v.boolean()),
});

export type GuideStatus = v.InferOutput<typeof guideSchema>;

/** An older binary or unreadable preferences cannot confirm a step. */
export const parseGuideStatus = (value: unknown): GuideStatus => {
  const result = v.safeParse(guideSchema, value);
  return result.success ? result.output : {};
};

export type GuideStep = "keyboard" | "microphone" | "choose" | "practice";
export const missingStep = ({
  added,
  selected,
  microphone,
  android,
  seen,
}: GuideStatus & {
  microphone: boolean | null;
  android: boolean;
  seen: boolean;
}): GuideStep | null => {
  if (added === false) {
    return "keyboard";
  }
  if (microphone === false) {
    return "microphone";
  }
  if (android && selected === false) {
    return "choose";
  }
  return seen ? null : "practice";
};

export const firstVisit = (status: GuideStatus, seen: boolean) =>
  !seen && status.added === false && status.selected !== true;

export type TrialResult =
  "listening" | "silent" | "failed" | "expired" | "complete";
type TrialEvent = { jobId: string; outcome: KeyboardOutcome };

// The already-transcribed result stays in memory only during this focused
// practice. The keyboard's acknowledgment has no text.
let listener: ((event: TrialEvent) => void) | undefined;
export const reportTrialResult = (event: TrialEvent) => listener?.(event);
export const observeTrialResults = (notify: (event: TrialEvent) => void) => {
  listener = notify;
  return () => {
    if (listener === notify) {
      listener = undefined;
    }
  };
};

// An idle trial can wait for the person to find the globe. This limit never
// changes the person's Keep microphone warm preference.
export const PRACTICE_SECONDS = 180;

type TrialOptions = {
  now: () => number;
  start: (seconds: number) => boolean;
  end: () => void;
  cancel: (jobId: string) => void;
  notify: (result: TrialResult) => void;
};

export const keyboardTrial = ({
  now,
  start,
  end,
  cancel,
  notify,
}: TrialOptions) => {
  let active = false;
  let previous: string | undefined;
  let started = 0;
  let job: string | undefined;
  let pending: { words: string; since: number; before: string } | undefined;
  let field = "";
  let receipt: KeyboardStatus["inserted"];
  const stop = () => {
    if (!active) {
      return;
    }
    active = false;
    if (job !== undefined && !pending) {
      cancel(job);
    }
    job = undefined;
    pending = undefined;
    receipt = undefined;
    field = "";
    end();
  };
  const error = (result: "failed" | "silent" | "expired") => {
    stop();
    notify(result);
  };
  const check = () => {
    if (
      !active ||
      !pending ||
      !receipt ||
      receipt.jobId !== job ||
      receipt.at < pending.since
    ) {
      return;
    }
    if (!containsInsertion(pending.before, field, pending.words)) {
      return;
    }
    job = undefined;
    stop();
    notify("complete");
  };
  return {
    open: (value: string, existing?: string) => {
      if (active) {
        return;
      }
      active = true;
      previous = existing;
      field = value;
      if (!start(PRACTICE_SECONDS)) {
        error("failed");
      }
    },
    leave: stop,
    lock: stop,
    timeout: () => {
      if (active && job === undefined) {
        error("expired");
      }
    },
    failedStart: (id: string) => {
      if (active && job === id) {
        error("failed");
      }
    },
    recording: (id: string) => {
      if (!active || previous === id || job === id) {
        return;
      }
      job = id;
      started = now();
      pending = undefined;
      receipt = undefined;
      notify("listening");
    },
    result: ({ jobId, outcome }: TrialEvent) => {
      if (!active || jobId !== job || pending) {
        return;
      }
      if (outcome.type !== "text" || !outcome.text.trim()) {
        job = undefined;
        error(outcome.type === "silent" ? "silent" : "failed");
        return;
      }
      pending = { words: outcome.text.trim(), since: started, before: field };
    },
    inserted: (ack: KeyboardStatus["inserted"]) => {
      if (!active || !pending || !ack || ack.jobId !== job) {
        return;
      }
      receipt = ack;
      check();
    },
    change: (value: string) => {
      if (!active) {
        return;
      }
      field = value;
      check();
    },
  };
};

// TextInput may send its change before or after the insertion event.
// Accept replacement of a selection and the keyboard's optional leading space.
const containsInsertion = (before: string, after: string, words: string) => {
  if (after === before) {
    return false;
  }
  let index = after.indexOf(words);
  while (index !== -1) {
    const left = after.slice(0, index);
    const right = after.slice(index + words.length);
    if (
      before.endsWith(right) &&
      [left, left.endsWith(" ") ? left.slice(0, -1) : left].some(
        (prefix) =>
          prefix.length + right.length <= before.length &&
          before.startsWith(prefix),
      )
    ) {
      return true;
    }
    index = after.indexOf(words, index + 1);
  }
  return false;
};

// The cross-runtime layout test checks each row against KeyboardLetters.swift.
export const keyboardRows = {
  qwertz: ["qwertzuiop", "asdfghjkl", "yxcvbnm"],
  sk: ["qwertzuiop", "asdfghjkl", "yxcvbnm"],
  hu: ["qwertzuiop", "asdfghjkl", "yxcvbnm"],
  qwerty: ["qwertyuiop", "asdfghjkl", "zxcvbnm"],
  it: ["qwertyuiop", "asdfghjkl", "zxcvbnm"],
  pt: ["qwertyuiop", "asdfghjkl", "zxcvbnm"],
  pl: ["qwertyuiop", "asdfghjkl", "zxcvbnm"],
  nl: ["qwertyuiop", "asdfghjkl", "zxcvbnm"],
  ro: ["qwertyuiop", "asdfghjkl", "zxcvbnm"],
  de: ["qwertzuiopü", "asdfghjklöä", "yxcvbnm"],
  fr: ["azertyuiop", "qsdfghjklm", "wxcvbn"],
  es: ["qwertyuiop", "asdfghjklñ", "zxcvbnm"],
  tr: ["qwertyuıopğü", "asdfghjklşi", "zxcvbnmöç"],
  sv: ["qwertyuiopå", "asdfghjklöä", "zxcvbnm"],
  fi: ["qwertyuiopå", "asdfghjklöä", "zxcvbnm"],
  da: ["qwertyuiopå", "asdfghjklæø", "zxcvbnm"],
  no: ["qwertyuiopå", "asdfghjkløæ", "zxcvbnm"],
  el: ["ςερτυθιοπ", "ασδφγηξκλ", "ζχψωβνμ"],
  ru: ["йцукенгшщзх", "фывапролджэ", "ячсмитьбю"],
  uk: ["йцукенгшщзхї", "фівапролджє", "ячсмитьбю"],
  ar: ["ضصثقفغعهخحج", "شسيبلاتنمكط", "ئءؤرىةوزظذد"],
  he: ["קראטוןםפ", "שדגכעיחלךף", "זסבהנמצתץ"],
} as const satisfies Record<KeyboardLayout, readonly [string, string, string]>;
