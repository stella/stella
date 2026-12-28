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
