import * as v from "valibot";

import {
  DESKTOP_DICTATION_CLEANUP_LIMITS,
  DESKTOP_DICTATION_CLEANUP_STYLES,
  DESKTOP_DICTATION_DEFAULT_CLEANUP_STYLE,
  DESKTOP_DICTATION_TRANSLATION_LANGUAGES,
} from "./desktop-dictation-cleanup";
import { STELLA_API_VERSION_PREFIX } from "./index";

/** Where a signed-in member (web, mobile) reads and updates synced dictation preferences. */
export const DICTATION_PREFERENCES_PATH =
  `${STELLA_API_VERSION_PREFIX}/dictation/preferences` as const;

/** The same for a linked desktop, with its account key and device proof. */
export const DESKTOP_DICTATION_PREFERENCES_PATH =
  `${STELLA_API_VERSION_PREFIX}/desktop/dictation/preferences` as const;

/** Member endpoint returning available dictation cleanup models for the organization. */
export const DICTATION_CLEANUP_MODELS_PATH =
  `${STELLA_API_VERSION_PREFIX}/dictation/cleanup-models` as const;

export const DICTATION_PREFERENCE_CITATION_FORMS = [
  "written",
  "as-dictated",
] as const;

export type DictationPreferenceCitationForm =
  (typeof DICTATION_PREFERENCE_CITATION_FORMS)[number];

/**
 * Portable dictation preferences shared across a member's desktop and mobile
 * devices. Device-local settings (enabled toggle, microphone routing, desktop
 * local vs cloud mode, iOS keep-warm, keyboard layout) remain on each device.
 */
export const dictationPreferencesSchema = v.strictObject({
  modelId: v.nullable(v.pipe(v.string(), v.minLength(1), v.maxLength(128))),
  cleanup: v.boolean(),
  style: v.picklist(DESKTOP_DICTATION_CLEANUP_STYLES),
  translateTo: v.nullable(v.picklist(DESKTOP_DICTATION_TRANSLATION_LANGUAGES)),
  citations: v.picklist(DICTATION_PREFERENCE_CITATION_FORMS),
  cleanupInstructions: v.nullable(
    v.pipe(
      v.string(),
      v.maxLength(DESKTOP_DICTATION_CLEANUP_LIMITS.customInstructionsLength),
    ),
  ),
  cleanupModel: v.nullable(
    v.pipe(
      v.string(),
      v.minLength(1),
      v.maxLength(DESKTOP_DICTATION_CLEANUP_LIMITS.modelLength),
    ),
  ),
  /** Client epoch ms of the latest change; higher timestamps win during sync. */
  updatedAt: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

export type SyncedDictationPreferences = v.InferOutput<
  typeof dictationPreferencesSchema
>;

export const DEFAULT_SYNCED_DICTATION_PREFERENCES: SyncedDictationPreferences =
  {
    modelId: null,
    cleanup: false,
    style: DESKTOP_DICTATION_DEFAULT_CLEANUP_STYLE,
    translateTo: null,
    citations: "written",
    cleanupInstructions: null,
    cleanupModel: null,
    updatedAt: 0,
  };
