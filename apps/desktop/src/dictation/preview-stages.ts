/** Mirrors `Stage` in `dictation_preview.rs`, each shown stage with the
 *  line that names it. */
export const STAGE_LABELS = {
  cleaningUp: "transcribe.cleaned.running",
  finishing: "dictation.preview.finishing",
  listening: "dictation.preview.listening",
  locked: "dictation.preview.locked",
} as const;

export type ShownStage = keyof typeof STAGE_LABELS;

export const isShownStage = (value: unknown): value is ShownStage =>
  typeof value === "string" && Object.hasOwn(STAGE_LABELS, value);
