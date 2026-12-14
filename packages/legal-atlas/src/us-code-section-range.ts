import { DASHED_LIKE_A_RANGE } from "./us-code-dashed-sections";

/**
 * What the far end of a range of United States Code sections names, however
 * the range is joined. Sections are in canonical form: lower case, every dash
 * a hyphen.
 *
 * A far end is printed whole (`1331-1343`, `2000e-2000e-17`) or by what
 * differs from the near end: its last digits and the letters after them
 * (`1331-32`, `1915-15a`, `1396a-96u`), or the last part of a dashed number
 * (`5714-21-25`). Either way it closes a range only above the near end.
 *
 * A shortened number keeps its last two digits or three, as US citations
 * print it. One digit is left alone: `1132-3` is a section's number.
 */

const LAST_PART = /^(?<head>.*-)?(?<digits>\d+)(?<letters>[a-z]*)$/u;
const PART = /^(?<digits>\d+)(?<letters>[a-z]*)$/u;

/**
 * A key that sorts sections in the Code's order: by number, then letters
 * (`300z` before `300aa`), then the parts after a dash.
 */
const orderKey = (section: string): string =>
  section
    .split("-")
    .map((part) => {
      const groups = PART.exec(part)?.groups;
      const letters = groups?.["letters"] ?? "";
      return `${(groups?.["digits"] ?? part).padStart(8, "0")}${String(letters.length)}${letters}`;
    })
    .join("-");

const leadDigits = (section: string): number =>
  /^\d+/u.exec(section)?.[0].length ?? 0;

/**
 * `printed` completed from `near`, if it can be the end of a longer number.
 * After a number with letters, other digits are an inserted section's
 * (`2000e-17`, `300aa-11`), so there they abbreviate the same number only.
 */
const completedEnd = (near: string, printed: string): string | null => {
  const base = LAST_PART.exec(near)?.groups;
  const tail = PART.exec(printed)?.groups;
  const digits = base?.["digits"];
  const last = tail?.["digits"];
  if (digits === undefined || last === undefined) {
    return null;
  }
  const head = base?.["head"] ?? "";
  const kept =
    last.length < digits.length
      ? last.length === 2 || last.length === 3
      : head !== "" && (last.length <= 2 || last.length < leadDigits(near));
  if (!kept) {
    return null;
  }
  const number = `${digits.slice(0, Math.max(0, digits.length - last.length))}${last}`;
  return head === "" && base?.["letters"] !== "" && number !== digits
    ? null
    : `${head}${number}${tail?.["letters"] ?? ""}`;
};

/**
 * The section a range from `near` ends on when its far end is printed as
 * `printed`. Null where no section above `near` fits, and where two do: 15 and
 * 12-15 both close `12-1 to 15`.
 */
export const farEndOfRange = (near: string, printed: string): string | null => {
  const whole = leadDigits(printed) >= leadDigits(near) ? printed : null;
  const ends = [whole, completedEnd(near, printed)].filter(
    (end) => end !== null && orderKey(end) > orderKey(near),
  );
  return ends.length === 1 ? (ends[0] ?? null) : null;
};

const keysOf = (
  byTitle: Readonly<Record<number, readonly string[]>>,
): ReadonlySet<string> =>
  new Set(
    Object.entries(byTitle).flatMap(([title, sections]) =>
      sections.map((section) => `${title} ${section}`),
    ),
  );

const PRINTED_SECTIONS = keysOf(DASHED_LIKE_A_RANGE.sections);
const LETTERED_BASES = keysOf(DASHED_LIKE_A_RANGE.letteredBases);

/** Whether the title prints `section`, dash and all, as one section. */
export const isPrintedDashedSection = (
  title: number,
  section: string,
): boolean => PRINTED_SECTIONS.has(`${String(title)} ${section}`);

/**
 * Whether `section(label)-` may be a misprint of a lettered section's dash:
 * `2000(e)-17` for 2000e-17, which is no range from 2000 to 2017.
 */
export const isLetteredBase = (
  title: number,
  section: string,
  label: string,
): boolean =>
  LETTERED_BASES.has(`${String(title)} ${section}${label.toLowerCase()}`);
