/**
 * `text` cut to at most `max` UTF-16 units, never inside a surrogate pair. No
 * room, below zero included, keeps nothing.
 */
export const headOf = (text: string, max: number): string => {
  const head = text.slice(0, Math.max(0, max));
  const last = head.codePointAt(head.length - 1) ?? 0;
  // A lone high surrogate reads as itself.
  return last >= 0xd8_00 && last <= 0xdb_ff ? head.slice(0, -1) : head;
};

/** The texts in order, cut where they pass the limit together. A text after a cut one is empty. */
export const cutTexts = (
  texts: readonly string[],
  maxChars: number,
): string[] => {
  let left = maxChars;
  return texts.map((text) => {
    const cut = headOf(text, left);
    left = cut.length < text.length ? 0 : left - cut.length;
    return cut;
  });
};
