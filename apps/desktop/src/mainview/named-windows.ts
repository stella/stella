/**
 * The windows the native side opens beside Settings, by window label. `main.tsx`
 * gives each one its screen.
 */
export const NAMED_WINDOWS = [
  "clipboard",
  "clipboard-editor",
  "activity",
  "onboarding",
  "transcribe",
  "accessibility-guide",
  "dictation-notice",
  "dictation-preview",
  "dictation-fix",
] as const;

export type NamedWindow = (typeof NAMED_WINDOWS)[number];
