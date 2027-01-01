import { panic, TaggedError } from "better-result";
import * as v from "valibot";

import { AI_FAILURE_CODES } from "@stll/api-contract/ai-errors";
import {
  DESKTOP_DICTATION_CLEANUP_STYLES,
  DESKTOP_DICTATION_DEFAULT_CLEANUP_STYLE,
  DESKTOP_DICTATION_TRANSLATION_LANGUAGES,
} from "@stll/api-contract/desktop-dictation-cleanup";
import type {
  DesktopDictationCleanupStyle,
  DesktopDictationTranslationLanguage,
} from "@stll/api-contract/desktop-dictation-cleanup";

import type { ApiError, ApiRequestError } from "@/state/api-request";
import { modelClassSchema } from "@/state/dictation-fallback";
import type { ModelClass } from "@/state/dictation-fallback";

/**
 * A dictation that could not be transcribed is kept on the phone, never
 * lost: its recordings wait in an app-private folder until they are
 * transcribed, by themselves once the phone is online again or when the
 * person retries, or until the person discards them. Its text then goes to
 * the field it was dictated into, or, with that field closed, is offered
 * for pasting into another of its kind for a while.
 */

/** The kinds of field a dictation is for, which a recovered text is offered in. */
const DICTATION_FIELDS = [
  "chat",
  "message",
  "task",
  "timer",
  "document",
] as const;

export type DictationField = (typeof DICTATION_FIELDS)[number];

/** How long the word that nothing was said waits for a field to say it in. */
export const SILENT_NOTICE_MS = 10 * 60 * 1000;

/** One piece of a kept dictation, in spoken order. */
export type KeptPiece =
  /** Transcribed already. */
  | { readonly type: "text"; readonly text: string }
  /** The recording still to transcribe: a file in the dictation's folder. */
  | { readonly type: "audio"; readonly file: string }
  /** Something may have been said that no recording holds. */
  | { readonly type: "lost" };

/** Why a refused dictation waits, where the person can do more than retry. */
const KEPT_REFUSALS = [
  /** The picked model is not served at all. */
  "model",
  /** The model's provider gave no answer, and the server expects none. */
  "unanswered",
  /** The server answered for another organization than it was recorded in. */
  "organization",
] as const;

export type KeptRefusal = (typeof KEPT_REFUSALS)[number];

/** Where a kept dictation stands. */
type KeptState =
  | {
      readonly type: "waiting";
      readonly pieces: readonly KeptPiece[];
      /** Refused, or unreadable: tried again only when the person retries. */
      readonly refused: boolean;
      readonly refusedFor: KeptRefusal | null;
    }
  | {
      readonly type: "recovered";
      readonly text: string;
      /** The matter's names it was transcribed with, for how it is pasted. */
      readonly names: readonly string[];
      /** Whether something said is missing from it. */
      readonly partly: boolean;
      readonly recoveredAt: number;
    }
  /** No words came of it, which no field has told the person yet. */
  | {
      readonly type: "nothing";
      readonly notice: NothingNotice;
      readonly endedAt: number;
    };

/**
 * `silent`: nothing was said; `failed`: something was, and is gone. A field
 * shows one notice, so they are told in this order: the graver one stays.
 */
export const NOTHING_NOTICES = ["silent", "failed"] as const;

export type NothingNotice = (typeof NOTHING_NOTICES)[number];

/**
 * A kept dictation with what it is transcribed with, as when it was
 * recorded: the account, the matter whose names the model expects, the
 * model, and the language, cleanup choice, style and language to write in
 * of its text.
 */
export type KeptDictation = {
  readonly id: string;
  readonly serverUrl: string;
  readonly userId: string;
  /**
   * The organization it was recorded in, which alone may see or transcribe
   * it; null while that is not known.
   */
  readonly organizationId: string | null;
  /** The sign-in it was recorded in, which has one organization for good. */
  readonly signInId: string | null;
  readonly field: DictationField;
  readonly matterId: string | null;
  readonly modelId: string | null;
  readonly modelClass: ModelClass | null;
  readonly locale: string;
  readonly cleanup: boolean;
  readonly style: DesktopDictationCleanupStyle;
  readonly translateTo: DesktopDictationTranslationLanguage | null;
  readonly keptAt: number;
  readonly state: KeptState;
};

const pieceSchema = v.variant("type", [
  v.object({ type: v.literal("text"), text: v.string() }),
  v.object({
    type: v.literal("audio"),
    // A file name inside the dictation's own folder, never a path.
    file: v.pipe(v.string(), v.regex(/^[\w.-]+$/u)),
  }),
  v.object({ type: v.literal("lost") }),
]);

export const keptDictationSchema = v.object({
  id: v.pipe(v.string(), v.regex(/^[\w-]+$/u)),
  serverUrl: v.string(),
  userId: v.string(),
  // Kept before the organization was: unknown, so it waits for the person.
  organizationId: v.optional(v.nullable(v.string()), null),
  signInId: v.optional(v.nullable(v.string()), null),
  field: v.picklist(DICTATION_FIELDS),
  matterId: v.nullable(v.string()),
  modelId: v.nullable(v.string()),
  // Kept before the class was: unknown, so a withdrawn model falls back to
  // none.
  modelClass: v.optional(v.nullable(modelClassSchema), null),
  locale: v.string(),
  cleanup: v.boolean(),
  // Kept before the style and language were: the defaults.
  style: v.fallback(
    v.picklist(DESKTOP_DICTATION_CLEANUP_STYLES),
    DESKTOP_DICTATION_DEFAULT_CLEANUP_STYLE,
  ),
  translateTo: v.fallback(
    v.nullable(v.picklist(DESKTOP_DICTATION_TRANSLATION_LANGUAGES)),
    null,
  ),
  keptAt: v.number(),
  state: v.variant("type", [
    v.object({
      type: v.literal("waiting"),
      pieces: v.array(pieceSchema),
      refused: v.boolean(),
      // Kept before the reason was, or by a build with more of them: no
      // reason of its own, so the recording is still shown.
      refusedFor: v.fallback(v.nullable(v.picklist(KEPT_REFUSALS)), null),
    }),
    v.object({
      type: v.literal("recovered"),
      text: v.string(),
      names: v.array(v.string()),
      // Kept before this was: nothing known to be missing.
      partly: v.optional(v.boolean(), false),
      recoveredAt: v.number(),
    }),
    v.object({
      type: v.literal("nothing"),
      notice: v.picklist(NOTHING_NOTICES),
      endedAt: v.number(),
    }),
  ]),
});

/** A recording on the phone could not be read for its transcription. */
export class RecordingReadError extends TaggedError("RecordingReadError")<{
  message: string;
  cause?: unknown;
}> {}

/** Why one recording gave no text. */
export type PieceFailure = ApiError | RecordingReadError;

/** Whether a kept dictation belongs to the signed-in account. */
export const keptFor = (
  kept: KeptDictation,
  account: { readonly serverUrl: string; readonly userId: string },
): boolean =>
  kept.serverUrl === account.serverUrl && kept.userId === account.userId;

/** The sign-in whose kept dictations are shown. */
export type KeptAccount = {
  readonly serverUrl: string;
  readonly userId: string;
  readonly signInId: string;
  /** Null until an access token has said. */
  readonly organizationId: string | null;
};

/**
 * Where a dictation of the account was recorded: in the organization signed
 * in to, in another, or nobody knows, as it was kept before that was.
 */
export const standingOf = (
  kept: Pick<KeptDictation, "organizationId" | "signInId">,
  account: KeptAccount,
): "here" | "elsewhere" | "unknown" => {
  if (kept.organizationId !== null) {
    return kept.organizationId === account.organizationId
      ? "here"
      : "elsewhere";
  }
  return kept.signInId === account.signInId ? "here" : "unknown";
};

/**
 * Whether a failed transcription is tried again by itself: the phone was
 * offline, the server busy or down, or the sign-in could not be refreshed.
 * A refusal of the recording, or one the phone cannot read, waits for the
 * person to retry or discard it.
 */
export const retriesByItself = (error: PieceFailure): boolean => {
  switch (error._tag) {
    case "ApiRequestError":
      // The picked model is not served at all: trying it again by itself
      // would only fail again until the person retries or picks another.
      if (error.code !== undefined && MODEL_UNSERVED_CODES.has(error.code)) {
        return false;
      }
      if (calledFinal(error)) {
        return false;
      }
      return (
        error.status === undefined ||
        error.status === 408 ||
        error.status === 429 ||
        error.status >= 500
      );
    case "TokenError":
      return error.otherOrganization !== true;
    case "SignedOutError":
    case "RecordingReadError":
      return false;
    default:
      error satisfies never;
      return panic("A transcription failed with an error of no known kind");
  }
};

/** Why a failure waits for the person, where there is more to say than that. */
export const refusalOf = (error: PieceFailure): KeptRefusal | null => {
  if (error._tag === "TokenError" && error.otherOrganization === true) {
    return "organization";
  }
  if (error._tag !== "ApiRequestError") {
    return null;
  }
  if (error.code !== undefined && MODEL_UNSERVED_CODES.has(error.code)) {
    return "model";
  }
  return calledFinal(error) && (error.status ?? 0) >= 500 ? "unanswered" : null;
};

/**
 * How a dictation is kept once some of its recordings failed: tried again
 * by itself while any of them may still succeed so, otherwise left to the
 * person, with the reason when one of them has one.
 */
export const keptAfter = (
  failures: readonly PieceFailure[],
): { readonly refused: boolean; readonly refusedFor: KeptRefusal | null } => {
  const refused = !failures.some(retriesByItself);
  return {
    refused,
    refusedFor: refused
      ? (failures.map(refusalOf).find((reason) => reason !== null) ?? null)
      : null,
  };
};

const finalSchema = v.object({ retryable: v.literal(false) });

/** Whether the server said that sending the same again will not help. */
const calledFinal = ({ refusal }: ApiRequestError): boolean =>
  v.is(finalSchema, refusal);

/** What the server answers for a model it does not serve in the organization's region. */
const MODEL_UNSERVED_CODES: ReadonlySet<string> = new Set([
  "transcription_model_unavailable",
  AI_FAILURE_CODES.managed_provider_unavailable,
]);

const FIRST_RETRY_MS = 30_000;
const LONGEST_RETRY_MS = 10 * 60 * 1000;

/**
 * How long a kept dictation waits before it is tried again by itself after
 * `failures` tries in a row failed: half a minute, doubling up to ten.
 */
export const retryDelayMs = (failures: number): number =>
  Math.min(FIRST_RETRY_MS * 2 ** Math.max(0, failures - 1), LONGEST_RETRY_MS);

/**
 * When a kept dictation goes by itself: only the word that nothing was said.
 * Null for one that stays until the person has its text, discards it, or has
 * heard that words are gone.
 */
export const expiryOf = ({ state }: KeptDictation): number | null => {
  switch (state.type) {
    case "waiting":
    case "recovered":
      return null;
    case "nothing":
      return state.notice === "silent"
        ? state.endedAt + SILENT_NOTICE_MS
        : null;
    default:
      state satisfies never;
      return panic("A kept dictation is in no known state");
  }
};

/** The recordings of a waiting dictation still to transcribe, in spoken order. */
export const recordingsToTranscribe = (
  pieces: readonly KeptPiece[],
): string[] =>
  pieces.flatMap((piece) => (piece.type === "audio" ? [piece.file] : []));

/**
 * The pieces once a retry has transcribed some of them: each recording
 * with a text becomes that text, the others stay recordings.
 */
export const withTranscribed = (
  pieces: readonly KeptPiece[],
  texts: ReadonlyMap<string, string>,
): KeptPiece[] =>
  pieces.map((piece) => {
    if (piece.type !== "audio") {
      return piece;
    }
    const text = texts.get(piece.file);
    return text === undefined ? piece : { type: "text", text };
  });

/** Every piece's text in spoken order, or null while a recording is left. */
export const transcribedTexts = (
  pieces: readonly KeptPiece[],
): string[] | null => {
  const texts: string[] = [];
  for (const piece of pieces) {
    if (piece.type === "audio") {
      return null;
    }
    if (piece.type === "text") {
      texts.push(piece.text);
    }
  }
  return texts;
};

/** Whether something said is in none of the pieces. */
export const lacksPiece = (pieces: readonly KeptPiece[]): boolean =>
  pieces.some(({ type }) => type === "lost");
