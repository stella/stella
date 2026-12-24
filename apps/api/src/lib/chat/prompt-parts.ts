/**
 * Fits a prompt into a limit without cutting any section in the middle.
 *
 * A section whose content can be long is a fitted part: it renders itself for
 * the room it is given, in whole units, and says in its own words what it
 * leaves out. Text that must be whole is a plain string, inside a section
 * whose least length is stated (`PROMPT_SECTION_LEAST_CHARS`).
 */
export type PromptPart = string | FittedPromptPart;

export type FittedPromptPart = {
  type: "fitted";
  /** At most `maxChars` long, or what the section is without its content. */
  fit: (maxChars: number) => string;
};

export const fittedPart = (fit: FittedPromptPart["fit"]): FittedPromptPart => ({
  fit,
  type: "fitted",
});

type FitUnitsOptions = {
  maxChars: number;
  /** The section with its first `shown` units. */
  render: (shown: number) => string;
  /** How many units there are to show. */
  size: number;
};

/** The section with as many whole units as fit; without any when none does. */
export const fitUnits = ({
  maxChars,
  render,
  size,
}: FitUnitsOptions): string => {
  const whole = render(size);
  let fitting = render(0);
  // What is said about units left out can be longer than the units.
  if (whole.length <= Math.max(maxChars, fitting.length)) {
    return whole;
  }
  let least = 0;
  let most = size - 1;
  while (least < most) {
    const shown = Math.ceil((least + most) / 2);
    const text = render(shown);
    if (text.length <= maxChars) {
      fitting = text;
      least = shown;
    } else {
      most = shown - 1;
    }
  }
  return fitting;
};

/** Text is fitted in steps: a section renders itself for each one tried. */
const TEXT_STEP_CHARS = 250;

type FitTextOptions = {
  maxChars: number;
  /** The most of the text the section ever shows. */
  maxTextChars: number;
  /** The section with at most `textChars` characters of its text. */
  render: (textChars: number) => string;
};

/** The section with as much of its text as fits. */
export const fitText = ({
  maxChars,
  maxTextChars,
  render,
}: FitTextOptions): string =>
  fitUnits({
    maxChars,
    render: (steps) => render(Math.min(maxTextChars, steps * TEXT_STEP_CHARS)),
    size: Math.ceil(maxTextChars / TEXT_STEP_CHARS),
  });

type FitPromptPartsOptions = {
  maxChars: number;
  parts: readonly PromptPart[];
  separator: string;
};

/**
 * The parts in order, empty ones left out. Plain text and what each fitted
 * part is without its content come first; the fitted parts share what is left,
 * the smallest first, so what a small one does not need goes to the larger.
 *
 * Longer than `maxChars` only when that first text already is.
 */
export const fitPromptParts = ({
  maxChars,
  parts,
  separator,
}: FitPromptPartsOptions): string => {
  const costOf = (text: string) =>
    text === "" ? 0 : text.length + separator.length;
  const join = (texts: readonly string[]) =>
    texts.filter((text) => text !== "").join(separator);

  const whole = parts.map((part) =>
    typeof part === "string" ? part : part.fit(Number.POSITIVE_INFINITY),
  );
  if (join(whole).length <= maxChars) {
    return join(whole);
  }

  const texts = parts.map((part) =>
    typeof part === "string" ? part : part.fit(0),
  );
  let spare = maxChars - join(texts).length;
  const waiting = parts
    .flatMap((part, index) => {
      if (typeof part === "string") {
        return [];
      }
      const least = costOf(texts[index] ?? "");
      return [
        { index, least, part, wants: costOf(whole[index] ?? "") - least },
      ];
    })
    .toSorted((one, other) => one.wants - other.wants);
  for (const [served, { index, least, part }] of waiting.entries()) {
    const share = Math.floor(spare / (waiting.length - served));
    if (share <= 0) {
      break;
    }
    const text = part.fit(least + share - separator.length);
    // The part's own promise, held here so that no part can spend another's.
    if (costOf(text) > least + share) {
      continue;
    }
    texts[index] = text;
    spare -= costOf(text) - least;
  }
  return join(texts);
};
