import { describe, expect, test } from "bun:test";
import * as v from "valibot";

import {
  DEFAULT_SYNCED_DICTATION_PREFERENCES,
  dictationPreferencesSchema,
} from "./dictation-preferences";

describe("dictationPreferencesSchema", () => {
  test("accepts defaults and populated portable preferences", () => {
    expect(
      v.parse(dictationPreferencesSchema, DEFAULT_SYNCED_DICTATION_PREFERENCES),
    ).toEqual(DEFAULT_SYNCED_DICTATION_PREFERENCES);

    const custom = {
      modelId: "elevenlabs/scribe-v3",
      cleanup: true,
      style: "notes" as const,
      translateTo: "en" as const,
      citations: "as-dictated" as const,
      cleanupInstructions: "Use British spelling.",
      cleanupModel: "anthropic::claude-haiku-4-5",
      updatedAt: 1_800_000_000_000,
    };
    expect(v.parse(dictationPreferencesSchema, custom)).toEqual(custom);
  });

  test("rejects unknown device-local keys and invalid timestamps", () => {
    expect(
      v.safeParse(dictationPreferencesSchema, {
        ...DEFAULT_SYNCED_DICTATION_PREFERENCES,
        microphone: "built-in",
      }).success,
    ).toBe(false);
    expect(
      v.safeParse(dictationPreferencesSchema, {
        ...DEFAULT_SYNCED_DICTATION_PREFERENCES,
        updatedAt: -1,
      }).success,
    ).toBe(false);
  });
});
