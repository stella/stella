/** Plain text above either limit becomes a draft attachment. */
export const PASTED_TEXT_CHIP_MAX_CHARS = 1500;
export const PASTED_TEXT_CHIP_MAX_LINES = 20;

export const shouldChipPaste = (text: string): boolean =>
  text.length > PASTED_TEXT_CHIP_MAX_CHARS ||
  text.split(/\r\n?|\n/u).length > PASTED_TEXT_CHIP_MAX_LINES;

export const PASTED_TEXT_CHIP = {
  paste: "attachment",
  prompt: "reference",
  skill: "reference",
  command: "command",
} as const;

export type PastedTextSource = keyof typeof PASTED_TEXT_CHIP;

export const isPastedTextSource = (value: unknown): value is PastedTextSource =>
  typeof value === "string" && Object.hasOwn(PASTED_TEXT_CHIP, value);
