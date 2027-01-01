import { Result } from "better-result";
import * as v from "valibot";

import {
  countDictationCodePoints,
  DESKTOP_DICTATION_CLEANUP_LIMITS,
  DESKTOP_DICTATION_DEFAULT_CLEANUP_STYLE,
  desktopDictationCleanupResponseSchema,
  dictationCleanupTimeLimitMs,
} from "@stll/api-contract/desktop-dictation-cleanup";
import type {
  DesktopDictationAppKind,
  DesktopDictationCleanupResponse,
  DesktopDictationCleanupStyle,
  DesktopDictationTranslationLanguage,
} from "@stll/api-contract/desktop-dictation-cleanup";
import { desktopDictationModelsSchema } from "@stll/api-contract/desktop-dictation-transcription";
import type { DesktopDictationModels } from "@stll/api-contract/desktop-dictation-transcription";
import {
  MAX_TRANSCRIPTION_AUDIO_SECONDS,
  MAX_TRANSCRIPTION_VOCABULARY_TERM_LENGTH,
  MAX_TRANSCRIPTION_VOCABULARY_TERMS,
  TRANSCRIPTION_LABELS_SHOWN_FIELD,
} from "@stll/api-contract/transcription";
import type { TRANSCRIPTION_AUDIO_MEDIA_TYPES } from "@stll/api-contract/transcription";
import { writeDictationCitations } from "@stll/transcript/citations";
import type { DictationCitationForm } from "@stll/transcript/citations";
import { applyLearnedFixes } from "@stll/transcript/corrections";
import type { LearnedFix } from "@stll/transcript/corrections";
import { joinDictation } from "@stll/transcript/join";
import { stripTrailingSubtitleCredits } from "@stll/transcript/post-process";
import { respell } from "@stll/transcript/spelling";

import type { Fetch } from "@/connection/http";
import { withinOrganization } from "@/connection/organization-source";
import type { AccessTokenSource } from "@/connection/session";
import { requestApi } from "@/state/api-request";
import type { ApiError } from "@/state/api-request";
import { sameClassFallback } from "@/state/dictation-fallback";
import type { ModelClass } from "@/state/dictation-fallback";
import type { DictationPreferences } from "@/state/dictation-preferences";
import { partOfType } from "@/state/form-part";
import type { FormPart } from "@/state/form-part";

/** The longest recording one transcription takes; recording stops there. */
export const DICTATION_MAX_SECONDS = MAX_TRANSCRIPTION_AUDIO_SECONDS;

/**
 * The server waits up to a minute for the transcription provider; the phone
 * waits a little longer, so the server's own answer arrives first.
 */
const TRANSCRIBE_TIMEOUT_MS = 75_000;

const transcriptionSchema = v.object({ text: v.string() });

/** What the recorder writes on iOS and Android: AAC in an MP4 container. */
const RECORDING_TYPE: (typeof TRANSCRIPTION_AUDIO_MEDIA_TYPES)[number] =
  "audio/mp4";

/** What one dictation is transcribed with, beyond the recording. */
export type TranscriptionChoice = {
  /**
   * The model the person picked from `readDictationModels`, whose labels
   * they saw there; absent, the server uses the one its region offers.
   */
  readonly modelId?: string | undefined;
  /** The matter the text is for, whose names the model should expect. */
  readonly matterId?: string | undefined;
  readonly vocabulary?: readonly string[] | undefined;
  /** The ISO 639-1 language spoken; absent, the model hears which. */
  readonly language?: string | undefined;
};

/**
 * Turns one recording into text through the server's transcription, which
 * keeps neither the audio nor the text. Without a chosen model the server
 * uses the one its region offers. A chosen model goes with the mark that
 * the person saw where it runs and whether its provider keeps the audio,
 * which the server needs before it serves such a model. The recording is an
 * AAC file in an MP4 container, what the recorder writes on iOS and Android.
 */
export const transcribeRecording = async ({
  fetch,
  source,
  audio,
  choice = {},
}: {
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
  /** The recording: on the phone, Expo's `File`. */
  readonly audio: FormPart;
  readonly choice?: TranscriptionChoice;
}): Promise<Result<string, ApiError>> => {
  const form = new FormData();
  form.append("file", partOfType(audio, RECORDING_TYPE));
  if (choice.modelId !== undefined) {
    form.append("modelId", choice.modelId);
    form.append(TRANSCRIPTION_LABELS_SHOWN_FIELD, "1");
  }
  if (choice.matterId !== undefined) {
    form.append("matterId", choice.matterId);
  }
  if (choice.language !== undefined) {
    form.append("language", choice.language);
  }
  if (choice.vocabulary !== undefined && choice.vocabulary.length > 0) {
    form.append("vocabulary", JSON.stringify(choice.vocabulary));
  }
  const transcribed = await requestApi({
    fetch,
    source: withinOrganization(source, null),
    path: "/v1/dictation/transcribe",
    body: form,
    schema: transcriptionSchema,
    timeoutMs: TRANSCRIBE_TIMEOUT_MS,
  });
  return transcribed.map(({ text }) => text.trim());
};

/**
 * The models the person may transcribe with, each with where it runs and
 * whether its provider keeps the audio, and the one used when none is
 * chosen.
 */
export const readDictationModels = async ({
  fetch,
  source,
}: {
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
}): Promise<Result<DesktopDictationModels, ApiError>> =>
  await requestApi({
    fetch,
    source,
    path: "/v1/dictation/models",
    schema: desktopDictationModelsSchema,
  });

/**
 * One recording's text, with the model the person picked. When the server
 * cannot serve it (503), the recording goes once more only to a model of
 * the same provider, region side and retention (`sameClassFallback`), the
 * picked model's class read from the list or, once it is withdrawn, from
 * `modelClass` as kept when it was picked. With none, it goes nowhere else
 * and the failure stands.
 */
export const transcribeWithinClass = async ({
  fetch,
  source,
  audio,
  choice,
}: {
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
  readonly audio: FormPart;
  readonly choice: TranscriptionChoice & {
    readonly modelClass: ModelClass | null;
  };
}): Promise<Result<string, ApiError>> => {
  const first = await transcribeRecording({ fetch, source, audio, choice });
  const picked = choice.modelId;
  if (
    picked === undefined ||
    !first.isErr() ||
    first.error._tag !== "ApiRequestError" ||
    first.error.status !== 503
  ) {
    return first;
  }
  const offered = await readDictationModels({ fetch, source });
  const fallback = offered.isOk()
    ? sameClassFallback(picked, choice.modelClass, offered.value)
    : undefined;
  return fallback === undefined
    ? first
    : await transcribeRecording({
        fetch,
        source,
        audio,
        choice: { ...choice, modelId: fallback },
      });
};

const vocabularySchema = v.object({
  candidates: v.array(v.object({ term: v.string(), weight: v.number() })),
});

/**
 * The names and references of a matter the transcription should expect,
 * the weightiest first, as many as one transcription takes.
 */
export const readMatterVocabulary = async ({
  fetch,
  source,
  matterId,
}: {
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
  readonly matterId: string;
}): Promise<Result<string[], ApiError>> => {
  const read = await requestApi({
    fetch,
    source: withinOrganization(source, null),
    path: `/v1/workspaces/${encodeURIComponent(matterId)}/vocabulary`,
    schema: vocabularySchema,
  });
  return read.map(({ candidates }) =>
    vocabularyTerms(candidates.map(({ term, weight }) => ({ term, weight }))),
  );
};

/** The terms one transcription takes: distinct, short enough, weightiest first. */
export const vocabularyTerms = (
  candidates: readonly { term: string; weight: number }[],
): string[] =>
  [
    ...new Set(
      // A new array, sorted in place: the phone's engine has no `toSorted`.
      candidates
        .filter(
          ({ term }) =>
            term.trim() !== "" &&
            term.length <= MAX_TRANSCRIPTION_VOCABULARY_TERM_LENGTH,
        )
        .toSorted((a, b) => b.weight - a.weight)
        .map(({ term }) => term.trim()),
    ),
  ].slice(0, MAX_TRANSCRIPTION_VOCABULARY_TERMS);

/** How a server from before a request field refuses it. */
const UNPROCESSABLE_STATUS = 422;

/**
 * Has stella AI fix recognition mistakes and turn spoken punctuation and
 * line breaks into typed ones, for a chat message. Only the text goes, never
 * the audio, and nothing is kept. A transcript longer than cleanup takes is
 * returned as it is. The style and the language to write in go only when
 * they differ from the defaults; a server from before them refuses them as
 * invalid, and is then asked again without them.
 */
export const cleanUpDictation = async ({
  fetch,
  source,
  transcript,
  locale,
  style,
  translateTo,
  appKind = "chat",
  customInstructions = null,
  cleanupModel = null,
}: {
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
  readonly transcript: string;
  /** The app's language, which names the spoken commands to expect. */
  readonly locale: string;
  readonly style: DesktopDictationCleanupStyle;
  /** The language to write the text in; null keeps the spoken one. */
  readonly translateTo: DesktopDictationTranslationLanguage | null;
  readonly appKind?: DesktopDictationAppKind;
  readonly customInstructions?: string | null;
  readonly cleanupModel?: string | null;
}): Promise<Result<string, ApiError>> => {
  if (
    countDictationCodePoints(transcript) >
    DESKTOP_DICTATION_CLEANUP_LIMITS.transcriptLength
  ) {
    return Result.ok(transcript);
  }
  const trimmedInstructions = customInstructions?.trim() ?? "";
  const writing = {
    ...(style === DESKTOP_DICTATION_DEFAULT_CLEANUP_STYLE ? {} : { style }),
    ...(translateTo === null ? {} : { translateTo }),
    ...(trimmedInstructions === ""
      ? {}
      : { customInstructions: trimmedInstructions }),
    ...(cleanupModel === null ? {} : { model: cleanupModel }),
  };
  const request = async (asked: typeof writing) =>
    await requestApi({
      fetch,
      source: withinOrganization(source, null),
      path: "/v1/dictation/cleanup",
      body: { transcript, locale, context: { appKind }, ...asked },
      schema: desktopDictationCleanupResponseSchema,
      timeoutMs: dictationCleanupTimeLimitMs(transcript),
    });
  const first = await request(writing);
  const cleaned =
    first.isErr() &&
    first.error._tag === "ApiRequestError" &&
    first.error.status === UNPROCESSABLE_STATUS &&
    Object.keys(writing).length > 0
      ? await request({})
      : first;
  return cleaned.map(({ segments }) => segmentsText(segments).trim());
};

/**
 * The joined text with its dictated legal citations written as the person
 * chose, then tidied by stella AI when they turned that on; without
 * cleanup, or when it fails, the words as heard. Citations are written
 * before cleanup, as on the desktop, and cleanup keeps them as written.
 */
export const finalText = async ({
  fetch,
  source,
  cleanup,
  style,
  translateTo,
  citations,
  spoken,
  joined,
  locale,
  appKind = "chat",
  customInstructions = null,
  cleanupModel = null,
}: {
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
  readonly cleanup: boolean;
  readonly style: DesktopDictationCleanupStyle;
  /** The language to write the text in; null keeps the spoken one. */
  readonly translateTo: DesktopDictationTranslationLanguage | null;
  readonly citations: DictationCitationForm;
  /** The languages spoken, as tags: the citations are written by theirs. */
  readonly spoken: readonly string[];
  readonly joined: string;
  /** The app's language, which names the spoken commands to expect. */
  readonly locale: string;
  readonly appKind?: DesktopDictationAppKind;
  readonly customInstructions?: string | null;
  readonly cleanupModel?: string | null;
}): Promise<string> => {
  const sanitized = stripTrailingSubtitleCredits(joined);
  if (sanitized === "") {
    return "";
  }
  const written = writeDictationCitations({
    text: sanitized,
    form: citations,
    tags: spoken,
  });
  if (!cleanup) {
    return written;
  }
  const cleaned = await cleanUpDictation({
    fetch,
    source,
    transcript: written,
    locale,
    style,
    translateTo,
    appKind,
    customInstructions,
    cleanupModel,
  });
  return cleaned.isOk() && cleaned.value !== "" ? cleaned.value : written;
};

/** Cleanup's typed segments as plain text: breaks as new lines, bold as text. */
export const segmentsText = (
  segments: DesktopDictationCleanupResponse["segments"],
): string => segments.map(segmentText).join("");

const segmentText = (
  segment: DesktopDictationCleanupResponse["segments"][number],
): string => {
  if (segment.type === "text") {
    return segment.text;
  }
  return segment.type === "lineBreak" ? "\n" : "\n\n";
};

/** Where the cursor is in a text field, in UTF-16 units as React Native reports it. */
export type TextSelection = { readonly start: number; readonly end: number };

/** A dictation's text and the names it was transcribed with. */
export type Dictated = {
  /** Available during transcription. Saved offers retain only the finished text. */
  readonly raw?: string;
  readonly text: string;
  /** The matter's names: a first word that is one of them keeps its capital. */
  readonly names: readonly string[];
  /** Whether something said is missing from it, which the person hears of. */
  readonly partly: boolean;
  /** The kept dictation this is the text of, while the phone still holds it. */
  readonly keptId?: string | undefined;
};

type FinishDictationOptions = {
  fetch: Fetch;
  source: AccessTokenSource;
  preferences: DictationPreferences;
  locale: string;
  joined: string;
  learned: readonly LearnedFix[];
  names?: readonly string[];
  spoken?: readonly string[];
  appKind?: DesktopDictationAppKind;
};

/** Keep the joined words available for review without storing a second transcript. */
export const finishDictation = async ({
  fetch,
  source,
  preferences,
  locale,
  joined,
  learned,
  names = [],
  spoken = [locale],
  appKind = "chat",
}: FinishDictationOptions) => {
  const text = await finalText({
    fetch,
    source,
    cleanup: preferences.cleanup,
    style: preferences.style,
    translateTo: preferences.translateTo,
    citations: preferences.citations,
    customInstructions: preferences.cleanupInstructions,
    cleanupModel: preferences.cleanupModel,
    spoken,
    joined,
    locale,
    appKind,
  });
  const corrected = applyLearnedFixes(text, learned);
  return {
    raw: joined,
    text: names.length === 0 ? corrected : respell(corrected, names),
    names,
  };
};

type InsertDictationOptions = {
  readonly draft: string;
  /** Unknown, the text goes at the end. */
  readonly selection: TextSelection | undefined;
  readonly dictated: Pick<Dictated, "text" | "names">;
  /** The app's language: in German, nouns keep their capital mid-sentence. */
  readonly locale: string;
};

/**
 * Puts dictated text where the cursor is, in place of any selection, joined
 * to what precedes it as `joinDictation` joins it (a comma or a full stop
 * takes back the spaces before it), with a space after it where a word
 * follows. A full stop before the sentence goes on after the cursor is
 * dropped. A selection of the whole text is kept, with the dictated text
 * after it: it is as often left from copying as meant to be replaced, and a
 * replaced draft is gone. Also where the dictated text starts, and where the
 * cursor ends up: after it.
 */
export const insertDictation = ({
  draft,
  selection,
  dictated,
  locale,
}: InsertDictationOptions): { text: string; start: number; caret: number } => {
  const selected = clampOffset(selection?.start ?? draft.length, draft);
  const end = Math.max(
    selected,
    clampOffset(selection?.end ?? selected, draft),
  );
  const start = selected === 0 && end === draft.length ? end : selected;
  const before = draft.slice(0, start);
  const after = draft.slice(end);
  const joined = joinDictation({
    before,
    text: dictated.text.trim(),
    names: dictated.names,
    locale,
  });
  let text = joined.text.trimStart();
  if (text === "") {
    return { text: draft, start: end, caret: end };
  }
  const lead = joined.text.slice(0, joined.text.length - text.length);
  const kept = before.slice(0, before.length - joined.erase);
  // The sentence goes on after the cursor, on the same line, in lower case
  // or after a comma.
  const next = after.replace(/^[^\S\n]+/u, "").at(0);
  if (
    next !== undefined &&
    /^[\p{Ll}.,;:!?]/u.test(next) &&
    text.endsWith(".") &&
    !text.endsWith("..")
  ) {
    text = text.slice(0, -1);
  }
  const trail = needsSpaceAfter(text, after) ? " " : "";
  const at = kept.length + lead.length;
  return {
    text: `${kept}${lead}${text}${trail}${after}`,
    start: at,
    caret: at + text.length,
  };
};

const clampOffset = (offset: number, text: string): number =>
  Math.min(Math.max(0, Math.trunc(offset)), text.length);

/** Quotes and brackets that close what precedes the cursor. */
const CLOSING = new Set([")", "]", "}", "»", "”", "“", "’", "'", '"']);

const needsSpaceAfter = (text: string, after: string): boolean => {
  const next = after.at(0);
  return (
    next !== undefined &&
    !/\s/u.test(next) &&
    !/^[.,;:!?…)\]}»%]/u.test(next) &&
    !CLOSING.has(next) &&
    !/\s$/u.test(text)
  );
};
