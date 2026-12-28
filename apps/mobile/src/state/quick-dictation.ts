import { Result } from "better-result";

import {
  DOCX_MIME_TYPE,
  MARKDOWN_MIME_TYPE,
  PLAIN_TEXT_MIME_TYPE,
} from "@stll/api-contract/mime-types";
import type { LearnedFix } from "@stll/transcript/corrections";

import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import { finishDictation, transcribeWithinClass } from "@/state/dictation";
import {
  DICTATION_CHUNK_RULES,
  DICTATION_TOTAL_MAX_MS,
  joinChunks,
} from "@/state/dictation-chunks";
import { refusalOf, retriesByItself } from "@/state/dictation-kept";
import type { KeptRefusal } from "@/state/dictation-kept";
import { chosenModelId } from "@/state/dictation-preferences";
import type { DictationPreferences } from "@/state/dictation-preferences";
import type { FormPart } from "@/state/form-part";
import "@/state/stored-compression";

/**
 * A dictation started outside the app, from the Action Button, Siri,
 * Shortcuts or Control Center (`modules/quick-dictation`): the native side
 * records it under a Live Activity while the app may not be running, and
 * the app transcribes it once it opens (`src/app/dictation.tsx`).
 */

/** The Live Activity's layout name (`src/widgets/dictation-activity.ios.tsx`). */
export const DICTATION_ACTIVITY_NAME = "DictationActivity";

/** What the activity's Cancel button names; the native side answers it. */
export const DICTATION_CANCEL_TARGET = "stella-dictation:cancel";

/**
 * The layout prop the native side sets to when the dictation started, on
 * both faces (`QuickDictationActivity.clockProp`).
 */
export const DICTATION_ACTIVITY_CLOCK = "startedAtMs";

/** The app route a finished dictation opens on. */
export const DICTATION_ROUTE = "dictation";

type QuickDictationOpenerOptions = {
  canOpen: () => boolean;
  finished: () => Promise<boolean>;
  open: () => void;
  failed: () => void;
};

/** Launch, foreground and a native completion may race. Only the latest
 * observation of the signed-in, foreground screen can open the editor. */
export const quickDictationOpener = ({
  canOpen,
  finished,
  open,
  failed,
}: QuickDictationOpenerOptions) => {
  let observation = 0;
  const invalidate = () => {
    observation += 1;
  };
  const check = async () => {
    invalidate();
    if (!canOpen()) {
      return;
    }
    const current = observation;
    const result = await Result.tryPromise(finished);
    if (current !== observation || !canOpen()) {
      return;
    }
    if (result.isErr()) {
      failed();
    } else if (result.value) {
      open();
    }
  };
  return { check, invalidate };
};

/**
 * How long a finished dictation the app never opens is kept: the audio
 * stays on the phone only until it is transcribed, or until then.
 */
export const QUICK_DICTATION_KEEP_MS = 12 * 60 * 60 * 1000;

/** What the dictation's Live Activity draws, on either face. */
export type DictationActivityProps = {
  /** Recording, or finished and waiting for the app. */
  readonly phase: "recording" | "ready";
  /** When the dictation started; the clock counts from it. */
  readonly [DICTATION_ACTIVITY_CLOCK]: number;
  readonly title: string;
  readonly detail: string;
  readonly finishLabel: string;
  readonly cancelLabel: string;
  readonly cancelTarget: string;
  /** Opens the app on the dictation, finishing a recording first. */
  readonly link: string;
};

export type QuickDictationLabels = {
  readonly recordingTitle: string;
  readonly recordingDetail: string;
  readonly readyTitle: string;
  readonly readyDetail: string;
  readonly finish: string;
  readonly cancel: string;
};

/**
 * What the native side keeps while someone is signed in, so a press can
 * record while the app's JavaScript is not running: the activity's two
 * faces (their clock set natively), the Cancel target and the same rules
 * the composer's microphone cuts pieces by.
 */
export const quickDictationConfiguration = ({
  labels,
  link,
}: {
  labels: QuickDictationLabels;
  link: string;
}) => {
  const face = {
    [DICTATION_ACTIVITY_CLOCK]: 0,
    finishLabel: labels.finish,
    cancelLabel: labels.cancel,
    cancelTarget: DICTATION_CANCEL_TARGET,
    link,
  } as const;
  return {
    activityName: DICTATION_ACTIVITY_NAME,
    cancelTarget: DICTATION_CANCEL_TARGET,
    recording: {
      ...face,
      phase: "recording",
      title: labels.recordingTitle,
      detail: labels.recordingDetail,
    } satisfies DictationActivityProps,
    ready: {
      ...face,
      phase: "ready",
      title: labels.readyTitle,
      detail: labels.readyDetail,
    } satisfies DictationActivityProps,
    rules: {
      ...DICTATION_CHUNK_RULES,
      totalMaxMs: DICTATION_TOTAL_MAX_MS,
      keepMs: QUICK_DICTATION_KEEP_MS,
    },
  };
};

/** One piece of a finished dictation: its text, or, not transcribed, its place among the recordings. */
type QuickPiece =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "audio"; readonly index: number };

/** What a finished dictation came to. */
export type QuickDictationText =
  | { readonly type: "text"; readonly raw: string; readonly text: string }
  | { readonly type: "silent" }
  /**
   * A piece could not be transcribed: the pieces in spoken order, to keep
   * with the composer's dictations (`state/kept-dictations`), which retry
   * by themselves unless every failure was `refused`.
   */
  | {
      readonly type: "failed";
      readonly signedOut: boolean;
      readonly pieces: readonly QuickPiece[];
      readonly refused: boolean;
      readonly refusedFor: KeptRefusal | null;
    };

/**
 * The dictation's text: each piece transcribed with the model the person
 * picked, or only one of its provider, region side and retention when the
 * server cannot serve it (`transcribeWithinClass`), joined in spoken order,
 * its citations written and tidied by stella AI as the person chose
 * (`finishDictation`), with the fixes learned from their corrections.
 */
export const transcribeQuickDictation = async ({
  fetch,
  learned,
  locale,
  pieces,
  preferences,
  source,
}: {
  readonly fetch: Fetch;
  readonly learned: readonly LearnedFix[];
  readonly locale: string;
  readonly pieces: readonly FormPart[];
  readonly preferences: DictationPreferences;
  readonly source: AccessTokenSource;
}): Promise<QuickDictationText> => {
  const choice = {
    modelId: chosenModelId(preferences),
    modelClass: preferences.modelClass,
  };
  const texts = await Promise.all(
    pieces.map(
      async (audio) =>
        await transcribeWithinClass({ fetch, source, audio, choice }),
    ),
  );
  const failures = texts.flatMap((text) => (text.isErr() ? [text.error] : []));
  if (failures.length > 0) {
    const refused = !failures.some(retriesByItself);
    return {
      type: "failed",
      signedOut: failures.some(({ _tag }) => _tag === "SignedOutError"),
      pieces: texts.map((text, index): QuickPiece =>
        text.isOk()
          ? { type: "text", text: text.value }
          : { type: "audio", index },
      ),
      refused,
      refusedFor:
        refused && failures.some((failure) => refusalOf(failure) === "model")
          ? "model"
          : null,
    };
  }
  const joined = joinChunks(texts.map((text) => text.unwrapOr("")));
  if (joined === "") {
    return { type: "silent" };
  }
  const { text, raw } = await finishDictation({
    fetch,
    source,
    preferences,
    locale,
    joined,
    learned,
    appKind: "document",
  });
  return { type: "text", raw, text };
};

export type DictationFormat = "docx" | "txt" | "md";

export const dictationDocument = async (
  text: string,
  format: DictationFormat,
) => {
  if (format === "docx") {
    const { markdownToStellaDocx } =
      await import("@stll/docx-authoring/markdown");
    const document = await markdownToStellaDocx(text);
    return document.map((bytes) => ({
      mimeType: DOCX_MIME_TYPE,
      contents: new Uint8Array(bytes),
    }));
  }
  return Result.ok({
    mimeType: format === "md" ? MARKDOWN_MIME_TYPE : PLAIN_TEXT_MIME_TYPE,
    contents: text.endsWith("\n") ? text : `${text}\n`,
  });
};
