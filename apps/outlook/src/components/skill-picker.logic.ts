/**
 * Where a "/" was just typed that opens the skills, or null. Only one typed on
 * its own counts, at the start or after a space: "and/or", a date or a pasted
 * address stay text.
 */
export const typedSkillSlash = ({
  caret,
  next,
  previous,
}: {
  /** The caret after the change; null where the browser does not say. */
  caret: number | null;
  next: string;
  previous: string;
}): number | null => {
  if (caret === null || caret === 0 || next[caret - 1] !== "/") {
    return null;
  }
  const at = caret - 1;
  if (withoutSlash(next, at) !== previous) {
    return null;
  }
  return at === 0 || /\s/u.test(next.charAt(at - 1)) ? at : null;
};

/** The text without the "/" that opened the skills, if it is still there. */
export const withoutSlash = (text: string, at: number): string =>
  text[at] === "/" ? text.slice(0, at) + text.slice(at + 1) : text;
