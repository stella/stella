/** Whether dictation, or stella AI transcription within it, can be used,
 *  and when not, whether the organization turned it off. Mirrors the native
 *  `DictationAccess` (`dictation.rs`). */
const DICTATION_ACCESS = ["available", "managed", "unavailable"] as const;

export type DictationAccess = (typeof DICTATION_ACCESS)[number];

export const isDictationAccess = (value: unknown): value is DictationAccess =>
  DICTATION_ACCESS.some((access) => access === value);
