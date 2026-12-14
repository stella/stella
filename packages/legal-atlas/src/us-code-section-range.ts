import { US_CODE_DASHED_SECTIONS } from "./us-code-dashed-sections";

/**
 * What a dash, or a word such as `to`, makes of two numbers of the United
 * States Code: one section printed with a dash (`2000e-17`), two ends of a
 * range (`1331-1343`, `1331-32`), or neither for certain. Sections are in
 * canonical form: lower case, every dash a hyphen.
 *
 * A far end is printed whole or by what differs from the near end: its last
 * digits and the letters after them (`1331-32`, `1915-15a`), or the last part
 * of a dashed number (`5714-21-25`). The same print can be one section
 * (`1132-3` of title 20), so a shortened end closes a range only after a
 * plural sign and only where the title lists both ends.
 */

/** The sections a title of the Code lists, as far as a reading needs them. */
export type UsCodeSectionList = {
  /** Whether the title lists `section`, repealed or in force. */
  names: (title: number, section: string) => boolean;
  /** Whether the title lists dashed sections after `base` (`2000e-2`). */
  insertsAfter: (title: number, base: string) => boolean;
  /**
   * Whether the title lists `near`, letters, a dash and `tail` as one section:
   * 2000e-5 for `2000` and `5`, which a print that lost the letter leaves.
   */
  insertsLettered: (title: number, near: string, tail: string) => boolean;
};

/** Whether the citation announces one section or several (`§§`). */
export type Announced = "one" | "several";

const LAST_PART = /^(?<head>.*-)?(?<digits>\d+)(?<letters>[a-z]*)$/u;
const PART = /^(?<digits>\d+)(?<letters>[a-z]*)$/u;
const NUMBER_ALONE = /^\d+(?:-|$)/u;
const NUMBER_ALONE_DASHED = /^\d+-/u;
/** One letter, or one repeated, as the Code letters its inserted sections. */
const LETTERED = /^\d+(?:(?<letter>[a-z])\k<letter>{0,3})?$/u;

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

const leadingDigits = (section: string): string =>
  /^\d+/u.exec(section)?.[0] ?? "";

const isAbove = (far: string, near: string): boolean =>
  orderKey(far) > orderKey(near);

/** `printed` completed from `near` to a higher section, if it can be. */
const completedEnd = (near: string, printed: string): string | null => {
  const { head = "", digits } = LAST_PART.exec(near)?.groups ?? {};
  const { digits: last, letters = "" } = PART.exec(printed)?.groups ?? {};
  if (
    digits === undefined ||
    last === undefined ||
    (last.length >= digits.length &&
      (head === "" ||
        (last.length > 2 && last.length >= leadingDigits(near).length)))
  ) {
    return null;
  }
  const kept = digits.slice(0, Math.max(0, digits.length - last.length));
  const far = `${head}${kept}${last}${letters}`;
  return isAbove(far, near) ? far : null;
};

/**
 * Whether `far`, completed from a near end that carries letters, stays on its
 * number. Other digits after letters are an inserted section's: 2000e-17 is
 * none of the sections from 2000e to 2017.
 */
const staysOnNumber = (near: string, far: string): boolean => {
  const from = LAST_PART.exec(near)?.groups;
  const to = LAST_PART.exec(far)?.groups;
  return (
    from?.["letters"] === "" ||
    from?.["head"] !== undefined ||
    from?.["digits"] === to?.["digits"]
  );
};

type PrintedPair = {
  sections: UsCodeSectionList;
  title: number;
  announced: Announced;
  near: string;
  /** What is printed after the separator, in canonical form. */
  printed: string;
};

/** The far end a shortened print names, where the title lists both ends. */
const listedEnd = ({
  sections,
  title,
  announced,
  near,
  printed,
}: PrintedPair): string | null => {
  const far = completedEnd(near, printed);
  return far !== null &&
    announced === "several" &&
    sections.names(title, near) &&
    sections.names(title, far)
    ? far
    : null;
};

/**
 * The section a range from `near` ends on when its far end is printed as
 * `printed`. Null where no section above `near` fits, and where two do.
 */
export const farEndOfRange = (pair: PrintedPair): string | null => {
  const { near, printed } = pair;
  const whole =
    !printed.startsWith("0") &&
    leadingDigits(printed).length >= leadingDigits(near).length &&
    isAbove(printed, near)
      ? printed
      : null;
  const listed = listedEnd(pair);
  const completed =
    listed !== null && staysOnNumber(near, listed) ? listed : null;
  return whole !== null && completed !== null ? null : (whole ?? completed);
};

/**
 * Whether `near-tail` has the form of a section inserted after `near`: a
 * shorter tail (`2000e-2`), or after a number of one digit or with letters a
 * lower or short one (`8-1`, `1a-10`, `300ff-101`).
 */
const hasInsertedForm = (near: string, tail: string): boolean => {
  const lead = leadingDigits(near);
  const digits = leadingDigits(tail);
  const lettered = /[a-z]$/u.test(near);
  return (
    digits.length < lead.length ||
    (digits.length === lead.length &&
      (lead.length === 1 || lettered) &&
      digits < lead) ||
    (lead.length === 1 && digits.length <= 2 && lettered)
  );
};

/** Each dash of `section` with what stands before it and up to the next. */
const dashesOf = (section: string): { near: string; tail: string }[] => {
  const parts = section.split("-");
  return parts.slice(1).map((tail, index) => ({
    near: parts.slice(0, index + 1).join("-"),
    tail,
  }));
};

/** Whether a section number is formed as the Code numbers its sections. */
export const hasSectionForm = (section: string): boolean =>
  dashesOf(section).every(({ near, tail }) => hasInsertedForm(near, tail));

type PrintedDash = PrintedPair & {
  /** Whether the dash is set off as one between words is. */
  setOff: boolean;
};

/** Whether only an insertion after a number with letters is printed so. */
const isInsertedAfterLetters = (near: string, printed: string): boolean => {
  if (NUMBER_ALONE.test(near) || !hasInsertedForm(near, printed)) {
    return false;
  }
  const far = completedEnd(near, printed);
  return far === null || !staysOnNumber(near, far);
};

/**
 * Whether the dash joins `near` and `printed` into one section's number: one
 * the title lists, or an insertion after a number with letters, which the
 * Code prints no other way. A number alone with digits after a dash that the
 * list does not name (`1331-2`, `2201-02`) is taken for no section.
 */
export const isDashedSection = (dash: PrintedDash): boolean => {
  const { sections, title, near, printed, setOff } = dash;
  if (sections.names(title, `${near}-${printed}`)) {
    return true;
  }
  return (
    !setOff && isInsertedAfterLetters(near, printed) && listedEnd(dash) === null
  );
};

/** Whether a section printed whole, after a single sign or none, is one. */
export const isPrintedSection = (
  sections: UsCodeSectionList,
  title: number,
  section: string,
): boolean =>
  section.split("-").every((part) => LETTERED.test(part)) &&
  dashesOf(section).every(({ near, tail }) =>
    isDashedSection({
      sections,
      title,
      announced: "one",
      near,
      printed: tail,
      setOff: false,
    }),
  );

const DASHED = new Map<string, ReadonlySet<string>>(
  Object.entries(US_CODE_DASHED_SECTIONS.titles).map(([title, sections]) => [
    title,
    new Set(sections.split(" ")),
  ]),
);

/**
 * What is known without the whole list, which is too large for a page in the
 * browser: the dashed sections whose number carries no letters. Any other
 * section printed as the Code prints them is taken to exist, so this names
 * links, which lead nowhere where it does not, and never an index's keys.
 */
export const DASHED_SECTION_LIST: UsCodeSectionList = {
  names: (title, section) =>
    DASHED.get(String(title))?.has(section) === true ||
    (!NUMBER_ALONE_DASHED.test(section) &&
      dashesOf(section).every(({ near, tail }) =>
        isInsertedAfterLetters(near, tail),
      )),
  insertsAfter: () => true,
  insertsLettered: (_title, _near, tail) => leadingDigits(tail).length === 1,
};
