/** Fewer letters than this say nothing; the part leaves the row instead. */
const MINIMUM_CRUMB_LETTERS = 6;
/** The most of the row the section takes while a title stands beside it. */
const SECTION_SHARE = 0.6;

/** The room the fewest readable letters and an ellipsis (about one) take. */
const minimumCrumbTextWidth = (text: number, letters: number): number =>
  letters === 0 ? 0 : ((MINIMUM_CRUMB_LETTERS + 1) * text) / letters;

/** A part's widths: whole, and the least of it that still reads. */
export type LawCrumbPart = { full: number; minimum: number };

/** Whether a part may stand cut, or shows only when it fits whole. */
export const LAW_CRUMB_CUT = { readable: "readable", never: "never" } as const;

type MeasuredCrumbText = {
  /** What stands around the text in its part: an icon, padding. */
  surround: number;
  /** The whole text's width, and how many letters it has. */
  text: number;
  letters: number;
  cut: (typeof LAW_CRUMB_CUT)[keyof typeof LAW_CRUMB_CUT];
};

export const lawCrumbPart = ({
  surround,
  text,
  letters,
  cut,
}: MeasuredCrumbText): LawCrumbPart => {
  const full = Math.ceil(surround + text);
  return {
    full,
    minimum:
      cut === LAW_CRUMB_CUT.never
        ? full
        : Math.ceil(surround + minimumCrumbTextWidth(text, letters)),
  };
};

type FitLawCrumbOptions = {
  available: number;
  gap: number;
  /** The case or act number, never cut to make room for another part. */
  number: LawCrumbPart;
  /** The act's short title or the decision's topic. */
  title: LawCrumbPart;
  section: LawCrumbPart;
};

/** The width each part is given; zero takes a title or section off the row. */
export type LawCrumbFit = { number: number; title: number; section: number };

const fitPart = ({ full, minimum }: LawCrumbPart, room: number): number => {
  const width = Math.min(full, room);
  return width >= Math.min(full, minimum) ? Math.max(0, width) : 0;
};

/**
 * The number stands whole, and alone where the row has room for nothing more:
 * one longer than the row is cut to it, down to its fewest readable letters
 * and what stands with it (the file's switcher). The title gives way before
 * the section, and either leaves the row rather than stand as a letter or two.
 */
export const fitLawCrumb = ({
  available,
  gap,
  number,
  title,
  section,
}: FitLawCrumbOptions): LawCrumbFit => {
  const numberWidth = Math.max(
    Math.min(number.full, available),
    Math.min(number.full, number.minimum),
  );
  const room = Math.max(0, available - numberWidth - gap);
  const fitted = fitBesideNumber({ gap, room, section, title });
  return { number: numberWidth, ...fitted };
};

type CourtNameFitsOptions = {
  /** The whole trail's width, and what every other crumb takes of it. */
  available: number;
  others: number;
  /** The number uncut, which the court's name makes room for. */
  number: number;
  /** The court's crumb with its name uncut. */
  court: number;
};

/** A court's name stands whole or leaves its badge alone, never cut. */
export const courtNameFits = ({
  available,
  court,
  number,
  others,
}: CourtNameFitsOptions): boolean => others + number + court <= available;

type FitBesideNumberOptions = Pick<
  FitLawCrumbOptions,
  "gap" | "section" | "title"
> & { room: number };

const fitBesideNumber = ({
  gap,
  room,
  section,
  title,
}: FitBesideNumberOptions): Omit<LawCrumbFit, "number"> => {
  if (section.full <= 0) {
    return { section: 0, title: fitPart(title, room) };
  }
  if (title.full > 0) {
    const shared = Math.max(0, room - gap);
    const sectionWidth = fitPart(
      section,
      Math.max(shared * SECTION_SHARE, shared - title.full),
    );
    const titleWidth = fitPart(title, shared - sectionWidth);
    if (sectionWidth > 0 && titleWidth > 0) {
      return { section: sectionWidth, title: titleWidth };
    }
  }
  const sectionAlone = fitPart(section, room);
  return sectionAlone > 0
    ? { section: sectionAlone, title: 0 }
    : { section: 0, title: fitPart(title, room) };
};
