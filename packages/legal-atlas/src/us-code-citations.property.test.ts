import { describe, expect, test } from "bun:test";
import * as fc from "fast-check";

import {
  assertProperty,
  propertySeed,
  propertyTestTimeout,
} from "@stll/property-testing";

import { PROVISION_CITATION_GRAMMARS } from "./provision-citation-grammars";
import {
  formatUsCodeReference,
  isConcurrentUsCodeSection,
  isUsCodeWork,
  locateUsCodeCitations,
  normalizeUsCodeReference,
  parseUsCodeAnchor,
  parseUsCodeReference,
  parseUsCodeWorkIdentifier,
  readUsCodeCitations,
  US_CODE_CONCURRENT_SECTIONS,
  usCodeAnchor,
  usCodeReference,
  usCodeWorkEli,
  usCodeWorkIdentifier,
  usSectionIdentity,
} from "./us-code-citations";
import { decodeSections, UNCOUNTED_SECTIONS } from "./us-code-section-codec";
import { US_CODE_SECTIONS } from "./us-code-sections";
import { decodeDashedSections } from "./us-regulation-dashes";
import { US_REGULATION_PARTS } from "./us-regulation-parts";

const USC_SPELLINGS = [
  "U.S.C.",
  "U. S. C.",
  "USC",
  "U.S.C.A.",
  "U.S.C.S.",
  "U.S. Code",
  "United States Code",
] as const;
const CFR_SPELLINGS = ["C.F.R.", "CFR", "C. F. R."] as const;
const MARKERS = [" § ", " §", " sec. ", " Section ", " ", "\u00a0§\u00a0"];
const LABELS = ["a", "b", "1", "2", "10", "A", "B", "i", "ii", "iv", "I", "aa"];

const path = fc.array(fc.constantFrom(...LABELS), { maxLength: 4 });

/**
 * A Code section number: a base and the letters of an inserted section. One
 * with a dash (`2000e-2`) is a section only where the list has it, so those
 * come from the list (`DASHED_SECTIONS`).
 */
const uscSection = fc
  .record({
    number: fc.integer({ min: 1, max: 99_999 }),
    letters: fc.constantFrom("", "a", "b", "e", "j", "aa", "gg", "bbb"),
  })
  .map(({ number, letters }) => `${String(number)}${letters}`);

/** Every way to part the two ends of a range. */
const SEPARATORS = ["-", "\u2010", "\u2011", "\u2013", "\u2014", "\u2212"]
  .flatMap((dash) => [dash, ` ${dash} `, `${dash} `, ` ${dash}`])
  .concat([" to ", " through ", " thru "]);

const pathOf = fc.constantFrom("", "", "(a)", "(b)(1)");

/** The committed sections. */
const LISTED = Object.entries(US_CODE_SECTIONS.titles).map(([title, held]) => ({
  title: Number(title),
  sections: decodeSections(held).filter(
    (section) => section !== UNCOUNTED_SECTIONS,
  ),
}));

const isListed = (title: number, section: string): boolean =>
  LISTED.some(
    (listed) => listed.title === title && listed.sections.includes(section),
  );

const NUMBERED = /^(?<head>.*-)?(?<digits>\d+)(?<letters>[a-z]*)$/u;

/** The ways to print `far` shortened by what differs from `near`. */
const shortenings = (near: string, far: string): string[] => {
  const from = NUMBERED.exec(near)?.groups;
  const to = NUMBERED.exec(far)?.groups;
  const [low = "", high = ""] = [from?.["digits"], to?.["digits"]];
  if (
    from?.["head"] !== to?.["head"] ||
    low.length !== high.length ||
    // Other digits after letters are an insertion's: `2000e-17`.
    (from?.["head"] === undefined && from?.["letters"] !== "" && low !== high)
  ) {
    return [];
  }
  return [1, 2, 3, 4]
    .filter((kept) => kept < high.length)
    .filter((kept) => high.slice(0, -kept) === low.slice(0, -kept))
    .map((kept) => `${high.slice(-kept)}${to?.["letters"] ?? ""}`);
};

/**
 * The far end a shortened `tail` names after `near`, where the title lists
 * both ends, the far one later: the tail's digits replace as many last
 * digits of the near end, or after a dash the whole last number where the
 * tail is shorter than the first one (`3839aa-1-21`).
 */
const rangeEnd = (title: number, near: string, tail: string): string | null => {
  const { head = "", digits = "" } = NUMBERED.exec(near)?.groups ?? {};
  const tailDigits = /^\d+/u.exec(tail)?.[0] ?? "";
  const lead = /^\d+/u.exec(near)?.[0] ?? "";
  // A lone zero is no number a section is printed with.
  if (tailDigits === "" || tailDigits === "0") {
    return null;
  }
  const replacesLast =
    head !== "" &&
    tailDigits.length >= digits.length &&
    (tailDigits.length <= 2 || tailDigits.length < lead.length);
  if (tailDigits.length >= digits.length && !replacesLast) {
    return null;
  }
  const far = replacesLast
    ? `${head}${tail}`
    : `${head}${digits.slice(0, -tailDigits.length)}${tail}`;
  const sections =
    LISTED.find((listed) => listed.title === title)?.sections ?? [];
  const [at, to] = [sections.indexOf(near), sections.indexOf(far)];
  return at !== -1 &&
    to > at &&
    (replacesLast || shortenings(near, far).includes(tail))
    ? far
    : null;
};

/**
 * The far end `tail` names printed whole: a number as long as the section's
 * first one and higher (`1981-1983`), listed or not.
 */
const wholeEnd = (near: string, tail: string): string | null =>
  /^[1-9]\d*$/u.test(tail) &&
  tail.length >= String(leadOf(near)).length &&
  Number(tail) > leadOf(near)
    ? tail
    : null;

/** Whether a listed dashed section's print also names a range the list has. */
const readsBoth = (title: number, section: string): boolean => {
  const dash = section.lastIndexOf("-");
  return (
    rangeEnd(title, section.slice(0, dash), section.slice(dash + 1)) !== null
  );
};

const DASHED_SECTIONS = LISTED.flatMap(({ title, sections }) =>
  sections
    .filter((section) => section.includes("-"))
    .map((section) => [title, section] as const),
);

/** Dashed sections whose print also names a listed range: `270-3`. */
const RANGE_LIKE_SECTIONS = DASHED_SECTIONS.filter(([title, section]) =>
  readsBoth(title, section),
);

/** The parts of the regulations with a section in force. */
const REGULATION_PARTS = Object.entries(US_REGULATION_PARTS.titles).flatMap(
  ([title, { parts }]) =>
    decodeSections(parts)
      // A part of five digits is read in neither code.
      .filter((part) => /^\d{1,4}[a-zA-Z]?$/u.test(part))
      .map((part) => ({ title: Number(title), part })),
);

/** The regulations' sections with a dash, and whether one prints like a range. */
const DASHED_REGULATIONS = Object.entries(US_REGULATION_PARTS.titles).flatMap(
  ([title, { dashed, ranges }]) => {
    const like = new Set(decodeDashedSections(ranges));
    return decodeDashedSections(dashed).map((section) => ({
      title: Number(title),
      section,
      likeRange: like.has(section),
    }));
  },
);
const DASHED_IN_FORCE = new Map(
  DASHED_REGULATIONS.map(({ title, section, likeRange }) => [
    `${String(title)}|${section}`,
    likeRange,
  ]),
);

/** A section of either code that a citation can open on. */
const firstSection = fc.oneof(
  fc
    .tuple(
      fc.constantFrom(...LISTED.filter(({ sections }) => sections.length > 0)),
      fc.nat(),
    )
    .map(([{ title, sections }, at]) => ({
      code: "U.S.C.",
      title,
      section: sections[at % sections.length] ?? "1",
    })),
  fc
    .tuple(
      fc.constantFrom(...REGULATION_PARTS),
      fc.integer({ min: 1, max: 9999 }),
    )
    .map(([{ title, part }, number]) => ({
      code: "C.F.R.",
      title,
      section: `${part}.${String(number)}`,
    })),
  fc
    .constantFrom(...DASHED_REGULATIONS)
    .map(({ title, section }) => ({ code: "C.F.R.", title, section })),
);

/** Every dash and hyphen, and nothing else. */
const DASH_ONLY = /^[\p{Pd}\u2212]$/u;
/** The digits and letters printed tight from the start, with points and dashes. */
const TIGHT_RUN = /^[\p{L}\p{N}]+(?:[.\p{Pd}\u2212][\p{L}\p{N}]+)*/u;

/** Every dash and hyphen Unicode has, and the minus sign. */
const EVERY_DASH = Array.from({ length: 65_536 }, (_, code) =>
  String.fromCodePoint(code),
)
  .filter((char) => /\p{Pd}/u.test(char))
  .concat("\u2212");

/**
 * What a print may go on with after a section, and what that makes of it:
 * `dash` a dash spaced or not and a tail; `amount` a group of digits, a
 * percent or a currency; `unit` what an amount is counted in; `joined` a
 * connector and a number and a unit; `worded` a word; `ended` nothing that
 * goes on.
 */
/** A dash of any kind and spacing before `tails`, then the sentence goes on. */
const dashBefore = (tails: fc.Arbitrary<string>) =>
  fc
    .tuple(
      fc.constantFrom(...EVERY_DASH),
      fc.constantFrom("tight", "spaced", "before", "after"),
      tails,
      fc.constantFrom(" provides.", ".", " (2018).", " months."),
    )
    .map(([dash, spacing, tail, after]) => {
      const printedDash = {
        tight: dash,
        spaced: ` ${dash} `,
        before: ` ${dash}`,
        after: `${dash} `,
      }[spacing];
      return {
        type: "dash" as const,
        tail,
        after,
        spacing,
        parted: spacing !== "tight",
        print: `${printedDash}${tail}${after}`,
      };
    });

const continuation = fc.oneof(
  dashBefore(
    fc.oneof(
      fc.integer({ min: 1, max: 99 }).map(String),
      fc.constantFrom("l", "I", "ll", "lI", "S", "U", "c", "a", "of", "if"),
    ),
  ),
  fc
    .constantFrom(",000 dollars.", ",500,000.", "%.", " \u20ac.", " $.")
    .map((print) => ({ type: "amount" as const, print })),
  fc
    .constantFrom(
      " kilograms.",
      " percent.",
      " months in prison.",
      "-year term.",
      " dollars.",
    )
    .map((print) => ({ type: "unit" as const, print })),
  fc
    .tuple(
      fc.constantFrom(" to ", " through ", " or ", " and ", ", "),
      fc.integer({ min: 1, max: 999 }),
      fc.constantFrom(" kilograms.", " months.", " grams of cocaine."),
    )
    .map(([connector, number, unit]) => ({
      type: "joined" as const,
      print: `${connector}${String(number)}${unit}`,
    })),
  fc
    .tuple(
      fc.constantFrom(", ", " and ", "; ", " or "),
      fc.integer({ min: 1, max: 9999 }),
    )
    .map(([connector, number]) => ({
      type: "paired" as const,
      number: String(number),
      print: `${connector}${String(number)}.`,
    })),
  fc
    .constantFrom(" or more.", " provides that", " (one hundred) months.")
    .map((print) => ({ type: "worded" as const, print })),
  fc
    .constantFrom(".", " (2018).", " et seq.", "; see also id.", ")")
    .map((print) => ({ type: "ended" as const, print })),
);

type Continuation =
  typeof continuation extends fc.Arbitrary<infer Next> ? Next : never;

/**
 * A listed section and a shortened tail after a dash: one that names a range
 * the list has (`1981-83`), or a dashed section the list has as well
 * (`270-3`).
 */
const shortTail = fc.oneof(
  fc
    .tuple(
      fc.constantFrom(...LISTED.filter(({ sections }) => sections.length > 1)),
      fc.nat(),
      fc.integer({ min: 1, max: 12 }),
    )
    .map(([{ title, sections }, at, step]) => {
      const from = at % sections.length;
      const near = sections[from] ?? "1";
      const far = sections[Math.min(from + step, sections.length - 1)] ?? "1";
      return { title, near, tails: shortenings(near, far) };
    })
    .filter(({ tails }) => tails.length > 0)
    .chain(({ title, near, tails }) =>
      fc.constantFrom(...tails).map((tail) => ({ title, near, tail })),
    ),
  fc.constantFrom(...RANGE_LIKE_SECTIONS).map(([title, section]) => {
    const dash = section.lastIndexOf("-");
    return {
      title,
      near: section.slice(0, dash),
      tail: section.slice(dash + 1),
    };
  }),
);

/** A first section and what is printed after it. */
const printedAfter = fc.oneof(
  fc.tuple(firstSection, continuation),
  fc.tuple(
    fc
      .constantFrom(...DASHED_SECTIONS)
      .map(([title, section]) => ({ code: "U.S.C.", title, section })),
    continuation,
  ),
  shortTail.chain(({ title, near, tail }) =>
    dashBefore(fc.constant(tail)).map(
      (next) => [{ code: "U.S.C.", title, section: near }, next] as const,
    ),
  ),
);

type TruthOptions = {
  code: string;
  title: number;
  section: string;
  marker: string;
  next: Continuation;
};

/**
 * The keys a print holds and the numbers it leaves, by the rule alone: a
 * section stands where nothing that follows could continue it; a dash and a
 * tail continue it into the section the list has, or leave it open; an amount
 * leaves it open; without a sign, so do a unit, a connector and a word, but
 * not a connector before a number where the list has both. A dash and a
 * tail make the dashed section wherever the list has it; else a range to a
 * far end printed whole, or shortened where the list has both ends; else
 * nothing, and the numbers are counted. A regulation's dashed section in
 * force, and a connector and a number after a sign, are the other
 * properties' to say (`null`).
 */
const truthOf = ({
  code,
  title,
  section,
  marker,
  next,
}: TruthOptions): { keys: string[]; counted: number } | null => {
  const bare = marker === " ";
  switch (next.type) {
    case "dash": {
      // Letters a scan prints for digits continue the number, and against
      // the dash any one letter; a word after a dash is prose.
      if (
        /^\p{L}/u.test(next.tail) &&
        !/^[lIOS]{1,2}$/u.test(next.tail) &&
        (next.parted || next.tail.length > 1)
      ) {
        return bare
          ? { keys: [], counted: 1 }
          : { keys: [section], counted: 0 };
      }
      // A space beside the dash parts two printed numbers, a letter is none.
      const refused = {
        keys: [],
        counted: next.parted && /^\d/u.test(next.tail) ? 2 : 1,
      };
      const whole = `${section}-${next.tail}`;
      const ended = next.after === "." || next.after === " (2018).";
      if (code === "C.F.R.") {
        return DASHED_IN_FORCE.has(`${String(title)}|${whole}`)
          ? null
          : refused;
      }
      // The list names the dashed section itself, whatever range the print
      // could also name (`270-3`). A sign keeps it before a word, unless a
      // dash set off on both sides lets the word go on as prose.
      if (isListed(title, whole)) {
        if (ended) {
          return { keys: [whole], counted: 0 };
        }
        return bare ||
          (next.spacing === "spaced" && next.after === " provides.")
          ? refused
          : { keys: [whole], counted: 0 };
      }
      // A far end printed whole is one even where the list lacks it, but
      // set off from the near end only where the list has both; a shortened
      // one only where the list has both. Both readings at once are none.
      const printedWhole = wholeEnd(section, next.tail);
      const completed = rangeEnd(title, section, next.tail);
      const far =
        printedWhole !== null && completed !== null
          ? null
          : (printedWhole ?? completed);
      const proven =
        far !== null &&
        (completed !== null ||
          !next.parted ||
          (isListed(title, section) && isListed(title, far)));
      if (proven) {
        return ended || (!bare && !next.parted && next.after === " provides.")
          ? { keys: [section, far], counted: 0 }
          : refused;
      }
      // Neither a listed section nor a listed range.
      return refused;
    }
    case "paired": {
      if (
        code !== "U.S.C." ||
        !bare ||
        leadOf(next.number) === leadOf(section)
      ) {
        return null;
      }
      return isListed(title, section) && isListed(title, next.number)
        ? { keys: [section], counted: 1 }
        : { keys: [], counted: 2 };
    }
    case "amount":
      return { keys: [], counted: 1 };
    case "unit":
    case "worded":
      return bare ? { keys: [], counted: 1 } : { keys: [section], counted: 0 };
    case "joined":
      return bare ? { keys: [], counted: 2 } : null;
    case "ended":
      return { keys: [section], counted: 0 };
    default:
      next satisfies never;
      return null;
  }
};

/** What can stand after the number a dash leads to. */
const FOLLOWING = [
  ".",
  " (2018).",
  "; see also id.",
  ", and the court",
  ", as amended",
  " claims",
  " years later",
  " for damages",
  ")",
  ".2 The court",
] as const;

/** Two listed sections, the lower first, and the ways to print the higher. */
const rangeEnds = fc
  .record({
    listed: fc.constantFrom(
      ...LISTED.filter(({ sections }) => sections.length > 60),
    ),
    at: fc.nat(),
    step: fc.integer({ min: 1, max: 60 }),
  })
  .map(({ listed: { title, sections }, at, step }) => {
    const from = at % (sections.length - step);
    const [near = "", far = ""] = [sections[from], sections[from + step]];
    const printed = shortenings(near, far).filter(
      (tail) => !isListed(title, `${near}-${tail}`),
    );
    return { title, near, far, printed: [far, ...printed] };
  })
  // One digit and letters before a dash print an insertion: `1a-10`.
  .filter(
    ({ near, far }) => /^\d{2}/u.test(near) && leadOf(far) > leadOf(near),
  );

const leadOf = (section: string): number =>
  Number(/^\d+/u.exec(section)?.[0] ?? 0);

/** A regulation's section, with a dash only where the list has it. */
const cfrSection = fc.oneof(
  fc.record({
    title: fc.integer({ min: 1, max: 50 }),
    section: fc
      .tuple(
        fc.integer({ min: 1, max: 9999 }),
        fc.integer({ min: 1, max: 9999 }),
      )
      .map(([part, number]) => `${String(part)}.${String(number)}`),
  }),
  fc
    .constantFrom(...DASHED_REGULATIONS)
    .map(({ title, section }) => ({ title, section })),
);

const generated = fc.oneof(
  fc
    .record({
      title: fc.constantFrom(36, 54),
      spelling: fc.constantFrom(...USC_SPELLINGS),
      marker: fc.constantFrom(...MARKERS),
      section: fc.integer({ min: 100_000, max: 999_999 }).map(String),
      path,
    })
    .map((parts) => ({ ...parts, code: "U.S.C." })),
  fc
    .record({
      title: fc.integer({ min: 1, max: 54 }),
      spelling: fc.constantFrom(...USC_SPELLINGS),
      marker: fc.constantFrom(...MARKERS),
      section: uscSection,
      path,
    })
    .map((parts) => ({ ...parts, code: "U.S.C." })),
  fc
    .record({
      listed: fc.constantFrom(...DASHED_SECTIONS),
      spelling: fc.constantFrom(...USC_SPELLINGS),
      marker: fc.constantFrom(...MARKERS),
      path,
    })
    .map(({ listed: [title, section], ...parts }) => ({
      ...parts,
      title,
      section,
      code: "U.S.C.",
    })),
  fc
    .record({
      cited: cfrSection,
      spelling: fc.constantFrom(...CFR_SPELLINGS),
      marker: fc.constantFrom(...MARKERS),
      path,
    })
    .map(({ cited, ...parts }) => ({ ...parts, ...cited, code: "C.F.R." })),
);

const PROSE = [
  "The court held ",
  "Plaintiffs sued under ",
  "See also ",
  "(citing ",
  "",
] as const;
const AFTER = [
  ". The court",
  "; see also id.",
  ", and the court",
  " (2018).",
  "",
];

/** Text an adversary can build from the pieces of a citation. */
const hostileText = fc.oneof(
  fc.string({ maxLength: 400 }),
  fc
    .array(
      fc.constantFrom(
        "42",
        "1",
        " ",
        "\n",
        "\u00a0",
        "U.S.C.",
        "U. S. C.",
        "C.F.R.",
        "CFR",
        "Title ",
        "§",
        "§§",
        "sec.",
        "1983",
        "1026.18",
        "2000e",
        "-",
        "\u2013",
        "(a)",
        "(1)",
        "(k)",
        ",",
        " and ",
        " et seq.",
        "Treas. Reg.",
        "FAR",
        "*5",
        "app.",
        "pt.",
      ),
      { maxLength: 80 },
    )
    .map((parts) => parts.join("")),
  fc
    .tuple(
      fc.constantFrom("42 U.S.C. §§ 1, ", "(a)", "§ ", "1-", "12 CFR 1.1-"),
      fc.integer({ min: 1, max: 4000 }),
    )
    .map(([token, count]) => `42 U.S.C. § 1${token.repeat(count)}`),
);

const ECFR = "https://www.ecfr.gov/current";

const publisherSections = [
  "/us/usc/t28/s1915A",
  "/us/usc/t8/s1440–1",
  "/us/usc/t42/s300ff–101",
  "/us/usc/t16/s1a–10",
  "/us/usc/t16/s8–1",
  "/us/usc/t36/s100101",
  "/us/usc/t54/s100301",
  `${ECFR}/title-8/section-1.1`,
  `${ECFR}/title-26/section-1.61-2`,
  `${ECFR}/title-29/section-2584.8477(e)-1`,
  ...US_CODE_CONCURRENT_SECTIONS.flatMap((address) => [
    address,
    `${address}/other`,
  ]),
];

test(
  "every listed parenthesized regulation keeps its section through each paragraph shape",
  () => {
    const sections = DASHED_REGULATIONS.filter(({ section }) =>
      section.includes("("),
    );
    expect(sections.length).toBeGreaterThan(0);
    const shapes = [
      [],
      ...LABELS.map((label) => [label]),
      ["T"],
      ["a", "1"],
      ["a", "4", "iii"],
      ["a", "1", "A", "i", "I", "aa"],
    ];
    for (const { title, section } of sections) {
      const work = { code: "cfr", title, section } as const;
      for (const labels of shapes) {
        const suffix = labels.map((label) => `(${label})`).join("");
        const text = `${usCodeWorkIdentifier(work)}${suffix}`;
        const { citations } = readUsCodeCitations(text);
        const reference = usCodeReference({
          work,
          path: labels,
          openEnded: false,
        });
        if (reference === null) {
          throw new TypeError(`Missing reference for ${text}`);
        }
        expect(
          parseUsCodeReference(formatUsCodeReference(reference)),
          text,
        ).toEqual(reference);
        expect(parseUsCodeAnchor(usCodeAnchor(reference)), text).toEqual(
          reference,
        );
        expect([
          text,
          ...citations.map((citation) => [
            citation.work,
            citation.path,
            citation.end,
          ]),
        ]).toEqual([text, [work, labels, text.length]]);
      }
    }
  },
  propertyTestTimeout(30_000),
);

test("only concurrent pages share a printed section identity", () => {
  const seen = new Set<string>();
  const shared: string[] = [];
  for (const address of publisherSections) {
    const result = usSectionIdentity(address);
    expect(result.type).toBe(address.endsWith("/other") ? "shared" : "section");
    if (result.type === "section" || result.type === "shared") {
      const { eli, work } = result;
      if (seen.has(eli)) {
        shared.push(eli);
      }
      seen.add(eli);
      expect(usSectionIdentity(eli)).toEqual({ type: "section", eli, work });
      expect(isConcurrentUsCodeSection(work)).toBe(
        publisherSections.includes(`${eli}/other`),
      );
      expect(
        locateUsCodeCitations(usCodeWorkIdentifier(work)).map((c) => c.work),
      ).toEqual([work]);
    }
  }
  expect(shared).toEqual([...US_CODE_CONCURRENT_SECTIONS]);
});

test("non-section addresses never supply a section key", () => {
  expect(usSectionIdentity("/us/usc/t5/s4306...4308")).toEqual({
    type: "range",
  });
  for (const address of [
    "/us/usc/t18a/pl/96/456/s9A",
    `${ECFR}/title-12/part-14/appendix-Appendix%20A%20to%20Part%2014`,
  ]) {
    expect(usSectionIdentity(address)).toEqual({ type: "appendix" });
  }
  for (const address of [
    "/us/usc/t55/s1",
    "/us/usc/t5/s4306...",
    "/us/usc/t5/s1...2...3",
    "/us/usc/t5/s1/extra",
    "/us/usc/t5/s1 /us/usc/t5/s2",
    "/us/usc/t5/s1234567",
    "/us/usc/t15/s168111",
    "/us/usc/t42/s1981-1983",
    `${ECFR}/title-8/section-103.20-103.36`,
    `${ECFR}/title-12/section-1222.%2027`,
    `${ECFR}/title-51/section-1.1`,
  ]) {
    expect(usSectionIdentity(address)).toMatchObject({
      type: "refused",
      reason: expect.any(String),
    });
  }
});

test("publisher spelling and printed citations converge on one section", async () => {
  await assertProperty(
    "publisher spelling and printed citations converge on one section",
    fc.property(generated, ({ code, section, title }) => {
      const address =
        code === "U.S.C."
          ? `/us/usc/t${String(title)}/s${section.toUpperCase().replaceAll("-", "–")}`
          : `${ECFR}/title-${String(title)}/section-${section}`;
      const identity = usSectionIdentity(address);
      expect(identity.type).toBe("section");
      if (identity.type === "section") {
        expect(usSectionIdentity(identity.eli)).toEqual(identity);
        const [citation] = locateUsCodeCitations(
          usCodeWorkIdentifier(identity.work),
        );
        expect(citation?.work).toEqual(identity.work);
        expect(identity.work.section).toBe(section);
      }
    }),
  );
});

const targets = (text: string) =>
  locateUsCodeCitations(text).map(({ work }) => usCodeWorkIdentifier(work));

test("short runs retain ordinary wrapped sections and list entries", () => {
  for (const [text, expected] of [
    ["9 U.S.C. §\n4\n2020", ["9 U.S.C. 4"]],
    ["9 U.S.C. §\n4 28 U.S.C. § 1291", ["9 U.S.C. 4", "28 U.S.C. 1291"]],
    ["See 9 U.S.C. §\n4\n\nNext paragraph.", ["9 U.S.C. 4"]],
    ["9 U.S.C. §\n16\n28 U.S.C. § 1291", ["9 U.S.C. 16", "28 U.S.C. 1291"]],
    [
      "under 9 U.S.C. §\n4 of the FAA.\n5 U.S.C. § 706",
      ["9 U.S.C. 4", "5 U.S.C. 706"],
    ],
    ["1. See 9 U.S.C. §\n1.\n2 See also Smith.", ["9 U.S.C. 1"]],
    ["28 U.S.C. §§ 1331,\n19 1332", ["28 U.S.C. 1331"]],
    ["28 U.S.C. §§ 1331 and\n19 1332", ["28 U.S.C. 1331"]],
    ["28 U.S.C. §\n28 The court held\n1 Next page.", ["28 U.S.C. 28"]],
    ["28 U.S.C.\n2020", ["28 U.S.C. 2020"]],
    ["28 U.S.C.\n19 § 1391", ["28 U.S.C. 1391"]],
    ["section 1915A of title 28, United States Code", ["28 U.S.C. 1915a"]],
    ["15 U.S.C. § 168111", []],
  ] as const) {
    expect(targets(text)).toEqual([...expected]);
  }
});

test("numbered runs span gaps and page resets", () => {
  const paragraphs =
    "1\nFacts\n2\nAnalysis\n3\nRecord\n4\nOrder\n5\n6 U.S.C. § 101";
  expect(targets(paragraphs)).toEqual(["6 U.S.C. 101"]);
  const prefix = "24 Order\n25 Background\n\nHeading\n26 Facts\n27 ";
  expect(
    targets(`${prefix}28 U.S.C. §\n28 The court held\n1 Next page.`),
  ).toEqual([]);
  expect(targets(`${prefix}28 U.S.C. §\n28 The court held`)).toEqual([
    "28 U.S.C. 28",
  ]);
  for (const separator of [",", " and"]) {
    const text = `14 Order\n15 Facts\n16 Findings\n17 Discussion\n18 28 U.S.C. §§ 1331${separator}\n19 1332`;
    expect(targets(text)).toEqual(["28 U.S.C. 1331", "28 U.S.C. 1332"]);
    const last = locateUsCodeCitations(text).at(-1);
    expect(text.slice(last?.start, last?.end)).toBe("1332");
  }
});

test("an open section list keeps the small numbers its lines start with", async () => {
  await assertProperty(
    "an open section list keeps the small numbers its lines start with",
    fc.property(
      fc.integer({ min: 1, max: 80 }),
      fc.integer({ min: 2, max: 12 }),
      fc.array(fc.constantFrom(" and", ",", ";"), {
        minLength: 11,
        maxLength: 11,
      }),
      (first, count, separators) => {
        const numbers = Array.from({ length: count }, (_, i) => first + i);
        const items = numbers.map(
          (number, i) =>
            `${String(number)}${i === count - 1 ? "." : (separators.at(i) ?? "")}`,
        );
        const text = `9 U.S.C. §§\n${items.join("\n")}`;
        expect(targets(text)).toEqual(
          numbers.map((number) => `9 U.S.C. ${String(number)}`),
        );
      },
    ),
  );
  // The margin's own number is still no section.
  const numbered =
    "1 Order\n2 Facts\n3 Findings\n4 Analysis\n5 9 U.S.C. §§\n6 10 and\n7 11.";
  expect(targets(numbered)).toEqual(["9 U.S.C. 10", "9 U.S.C. 11"]);
  const page = "1 Order\n2 Facts\n3 Findings\n4 Analysis";
  expect(
    targets(`${page} §\n5 (a) Jurisdiction\n6 See 28 U.S.C. §§ 1331,\n7 1332.`),
  ).toEqual(["28 U.S.C. 1331", "28 U.S.C. 1332"]);
  expect(
    targets(`${page}\n5 9 U.S.C. §§\n6 and related provisions\n7 Findings`),
  ).toEqual([]);
});

test("line numbers change no citation around an open section list", async () => {
  await assertProperty(
    "line numbers change no citation around an open section list",
    fc.property(
      fc.array(fc.constantFrom("Order", "Facts", "See the record"), {
        maxLength: 9,
      }),
      fc.constantFrom(
        ["1331 and", "1332."],
        ["10 and", "11 and", "12."],
        ["(a) Jurisdiction"],
        ["and related provisions"],
        ["... and the rules under it"],
        ["1983 and Cal. Civ. Code §", "(a) plaintiff alleges"],
        ["Findings"],
      ),
      fc.array(fc.constantFrom("Findings", "The court held"), {
        minLength: 6,
        maxLength: 9,
      }),
      fc.integer({ min: 1, max: 28 }),
      (before, list, after, start) => {
        const lines = [...before, "9 U.S.C. §§", ...list, ...after];
        const numbered = lines.map(
          (line, i) => `${String(((start - 1 + i) % 28) + 1)} ${line}`,
        );
        expect(targets(numbered.join("\n"))).toEqual(targets(lines.join("\n")));
      },
    ),
  );
  expect(
    targets(
      "1 A\n2 B\n3 C\nD\nE\nF\nG\n9 U.S.C. §§\n1 and\n2 and\n3 and\n4 and\n5 and\n6.",
    ),
  ).toEqual([1, 2, 3, 4, 5, 6].map((n) => `9 U.S.C. ${String(n)}`));
  expect(
    targets(
      "23 Order\n24 Facts\n25 Findings\n26 Analysis\n27 Record\n28 9 U.S.C. §§\n1 (a) Jurisdiction\n2 Findings",
    ),
  ).toEqual([]);
  expect(
    targets("9 U.S.C. §§\n10 and\n11 and\n12 and\n13 and\n14 and\n15."),
  ).toEqual([10, 11, 12, 13, 14, 15].map((n) => `9 U.S.C. ${String(n)}`));
});

test("a code at the margin uses the preceding title only when it wraps", () => {
  const prefix = "23 Order\n24 Facts\n25 Background\n26 Analysis\n27 ";
  expect(targets(`${prefix}See\n28 U.S.C. § 2255`)).toEqual(["28 U.S.C. 2255"]);
  expect(targets(`${prefix}under 42\n28 U.S.C. § 1983`)).toEqual([
    "42 U.S.C. 1983",
  ]);
  expect(targets(`${prefix}under 51\n28 CFR § 1.1`)).toEqual(["28 C.F.R. 1.1"]);
});

test("titles at numbered line starts retain their section and span", async () => {
  await assertProperty(
    "titles at numbered line starts retain their section and span",
    fc.property(
      generated,
      fc.integer({ min: 1, max: 99 }),
      ({ title, spelling, section, code, path: labels }, number) => {
        const printed = `${String(title)} ${spelling} § ${section}${labels.map((label) => `(${label})`).join("")}`;
        for (const margin of [number, title, null]) {
          const line = margin ?? title;
          const previous = line === 1 ? 28 : line - 1;
          const prefix = `${String(previous)} Analysis\n${margin === null ? "" : `${String(margin)} `}`;
          const rest = Array.from(
            { length: 5 },
            (_, i) => `${String(line + i + 1)} Findings`,
          );
          const text = [`${prefix}${printed}`, ...rest].join("\n");
          expect(locateUsCodeCitations(text)).toEqual([
            {
              work: { code: code === "U.S.C." ? "usc" : "cfr", title, section },
              path: labels,
              openEnded: false,
              start: prefix.length,
              end: prefix.length + printed.length,
            },
          ]);
        }
      },
    ),
  );
});

test("a short run preserves the printed section and its span", async () => {
  await assertProperty(
    "a short run preserves the printed section and its span",
    fc.property(
      fc.integer({ min: 1, max: 99 }),
      fc.integer({ min: 0, max: 4 }),
      fc.constantFrom(" 2020", "\n2020", "\n\nNext paragraph.", " of the Act."),
      (number, count, after) => {
        const prefix = Array.from(
          { length: count },
          (_, i) => `${String(number + i)} Findings\n`,
        ).join("");
        const section = String(number + count);
        const printed = `9 U.S.C. §\n${section}`;
        expect(locateUsCodeCitations(`${prefix}${printed}${after}`)).toEqual([
          {
            work: { code: "usc", title: 9, section },
            start: prefix.length,
            end: prefix.length + printed.length,
            path: [],
            openEnded: false,
          },
        ]);
      },
    ),
  );
});

test("numbering every line preserves citation targets", async () => {
  await assertProperty(
    "numbering every line preserves citation targets",
    fc.property(
      fc.array(generated, { minLength: 3, maxLength: 10 }),
      fc.integer({ min: 1, max: 28 }),
      (items, first) => {
        const lines = items.flatMap(
          ({ title, spelling, section, path: labels }, index) => [
            `See ${String(title)} ${spelling}${index % 2 === 0 ? " §" : ""}`,
            `${section}${labels.map((label) => `(${label})`).join("")}.`,
          ],
        );
        lines.push("28 U.S.C. §§ 1331 and", "1332.");
        const expected = items.map(
          ({ code, title, section, path: labels }) => ({
            identifier: `${String(title)} ${code} ${section}`,
            path: labels,
            openEnded: false,
          }),
        );
        for (const section of ["1331", "1332"]) {
          expected.push({
            identifier: `28 U.S.C. ${section}`,
            path: [],
            openEnded: false,
          });
        }
        for (const page of [
          lines,
          lines.map(
            (line, i) => `${String(((first + i - 1) % 28) + 1)} ${line}`,
          ),
        ]) {
          expect(
            locateUsCodeCitations(page.join("\n")).map(
              ({ work, path: labels, openEnded }) => ({
                identifier: usCodeWorkIdentifier(work),
                path: labels,
                openEnded,
              }),
            ),
          ).toEqual(expected);
        }
      },
    ),
  );
});

test("range endpoints cannot form a single work", () => {
  const work = { code: "usc", title: 42, section: "1981-1983" } as const;
  expect(isUsCodeWork(work)).toBe(false);
  expect(parseUsCodeWorkIdentifier(usCodeWorkIdentifier(work))).toBeNull();
  expect(usSectionIdentity("/us/usc/t42/s1981-1983").type).toBe("refused");
});

describe("US code citation properties", () => {
  test(
    "a generated citation is read back whole, with its identity and path",
    async () => {
      await assertProperty(
        "a generated citation is read back whole, with its identity and path",
        fc.property(
          generated,
          fc.constantFrom(...PROSE),
          fc.constantFrom(...AFTER),
          (citation, before, after) => {
            const printed = `${String(citation.title)} ${citation.spelling}${citation.marker}${citation.section}${citation.path.map((label) => `(${label})`).join("")}`;
            const text = `${before}${printed}${after}`;
            const found = locateUsCodeCitations(text);
            expect(found).toHaveLength(1);
            const [only] = found;
            expect(
              only === undefined ? null : text.slice(only.start, only.end),
            ).toBe(printed);
            expect(
              only === undefined ? null : usCodeWorkIdentifier(only.work),
            ).toBe(
              `${String(citation.title)} ${citation.code} ${citation.section}`,
            );
            expect(only?.path).toEqual(citation.path);
          },
        ),
        { numRuns: 400, seed: propertySeed() },
      );
    },
    propertyTestTimeout(20_000),
  );

  test(
    "every listed section of a citation is read, in order",
    async () => {
      await assertProperty(
        "every listed section of a citation is read, in order",
        fc.property(
          fc.integer({ min: 1, max: 54 }),
          fc.uniqueArray(uscSection, { minLength: 2, maxLength: 6 }),
          fc.constantFrom(", ", ", and ", " and ", "; "),
          (title, sections, connector) => {
            const text = `${String(title)} U.S.C. §§ ${sections.join(connector)}.`;
            expect(
              locateUsCodeCitations(text).map(({ work }) => work.section),
            ).toEqual(sections);
          },
        ),
        { numRuns: 200, seed: propertySeed() },
      );
    },
    propertyTestTimeout(20_000),
  );

  test(
    "the two ends of a range are read alike, whatever separates them and however the far end is printed",
    async () => {
      await assertProperty(
        "the two ends of a range are read alike, whatever separates them and however the far end is printed",
        fc.property(
          rangeEnds,
          pathOf,
          pathOf,
          fc.constantFrom(" §§ ", " secs. "),
          fc.constantFrom("", ", § 1(a)"),
          ({ title, near, far, printed }, nearPath, farPath, marker, more) => {
            // `2000(e)-17` can misprint 2000e-17.
            const labels =
              nearPath !== "" &&
              ["a", "b"].some((label) =>
                DASHED_SECTIONS.some(([, section]) =>
                  section.startsWith(`${near}${label}-`),
                ),
              )
                ? ""
                : nearPath;
            for (const separator of SEPARATORS) {
              for (const end of printed) {
                const text = `${String(title)} U.S.C.${marker}${near}${labels}${separator}${end}${farPath}${more}.`;
                const { citations, ranges, unproven } =
                  readUsCodeCitations(text);
                expect([
                  text,
                  ranges,
                  unproven,
                  ...citations.map(
                    (citation) =>
                      `${citation.rangeFrom ?? ""}>${citation.work.section}${citation.path.map((label) => `(${label})`).join("")}`,
                  ),
                ]).toEqual([
                  text,
                  1,
                  0,
                  `>${near}${labels}`,
                  `${near}>${far}${farPath}`,
                  ...(more === "" ? [] : [">1(a)"]),
                ]);
              }
            }
          },
        ),
        { numRuns: 300, seed: propertySeed() },
      );
    },
    propertyTestTimeout(20_000),
  );

  test(
    "a dashed section is one section in every position of a list",
    async () => {
      await assertProperty(
        "a dashed section is one section in every position of a list",
        fc.property(
          fc.constantFrom(...DASHED_SECTIONS),
          fc.constantFrom("-", "\u2010", "\u2011", "\u2013", "\u2014"),
          fc.constantFrom(", ", " and ", "; ", ", and ", ", § ", ", §§ "),
          fc.integer({ min: 0, max: 3 }),
          ([title, section], dash, connector, position) => {
            const others = ["9001", "9003", "9005"];
            const sections = others.toSpliced(position, 0, section);
            for (const { printed, read } of [
              { printed: ` §§ ${sections.join(connector)}`, read: sections },
              { printed: ` §§ ${section}`, read: [section] },
              { printed: ` § ${section}`, read: [section] },
              { printed: ` ${section}`, read: [section] },
            ]) {
              const text = `${String(title)} U.S.C.${printed.replaceAll("-", () => dash)}.`;
              const { citations, ranges } = readUsCodeCitations(text);
              expect([
                text,
                ranges,
                ...citations.map(({ work }) => work.section),
              ]).toEqual([text, 0, ...read]);
            }
          },
        ),
        { numRuns: 500, seed: propertySeed() },
      );
    },
    propertyTestTimeout(20_000),
  );

  test(
    "two numbers and a dash give no section the list does not bear out",
    async () => {
      await assertProperty(
        "two numbers and a dash give no section the list does not bear out",
        fc.property(
          fc.constantFrom(...LISTED),
          fc.nat(),
          fc.boolean(),
          fc.constantFrom("", "a", "e", "aa"),
          fc.oneof(
            fc.integer({ min: 1, max: 9999 }).map(String),
            fc.integer({ min: 0, max: 9 }).map((digit) => `0${String(digit)}`),
          ),
          fc.constantFrom(" §§ ", " § "),
          fc.constantFrom("-", "\u2013", "\u2014"),
          ({ title, sections }, at, listed, letters, printed, marker, dash) => {
            const near =
              listed && sections.length > 0
                ? (sections[at % sections.length] ?? "1")
                : `${String(1000 + (at % 9000))}${letters}`;
            const text = `${String(title)} U.S.C.${marker}${near}${dash}${printed}.`;
            const { citations, unproven } = readUsCodeCitations(text);
            const read = citations.map(({ work }) => work.section);
            const one = `${near}-${printed}`;
            // Digits as long as the number before them are no part of it, two
            // after a plain number end a range, and a listed section stands.
            const nearAlone = read.length === 1 && read[0] === near;
            if (nearAlone) {
              expect([
                text,
                printed.length >= String(leadOf(near)).length ||
                  (/^\d+$/u.test(near) && printed.length > 1) ||
                  isListed(title, near),
              ]).toEqual([text, true]);
            } else if (read.length === 1) {
              // Number, dash and number is a section only by the list.
              expect([text, read]).toEqual([text, [one]]);
              expect([
                text,
                isListed(title, one) || !/^\d+(?:-|$)/u.test(near),
              ]).toEqual([text, true]);
            }
            if (read.length === 2) {
              const [from = "", to = ""] = read;
              expect([text, from]).toEqual([text, near]);
              expect([
                text,
                to === printed ||
                  (isListed(title, near) &&
                    isListed(title, to) &&
                    !isListed(title, one)),
              ]).toEqual([text, true]);
            }
            // The list names the dashed section, whatever range the print
            // could also name.
            if (isListed(title, one)) {
              expect([text, read]).toEqual([text, [one]]);
            }
            expect([text, read.length <= 2, unproven]).toEqual([
              text,
              true,
              read.length === 0 || nearAlone ? 1 : 0,
            ]);
          },
        ),
        { numRuns: 3000, seed: propertySeed() },
      );
    },
    propertyTestTimeout(30_000),
  );

  test(
    "a section before a dash stands or is counted, and so is the end",
    async () => {
      await assertProperty(
        "a section before a dash stands or is counted, and so is the end",
        fc.property(
          firstSection,
          fc.constantFrom(" § ", " §§ ", " sec. ", " "),
          pathOf,
          fc.constantFrom(...SEPARATORS),
          fc.oneof(
            fc.integer({ min: 1, max: 9999 }).map(String),
            fc.integer({ min: 0, max: 9 }).map((digit) => `0${String(digit)}`),
            fc.constantFrom("5a", "32-33", "12.5", "5(e)", "U"),
          ),
          fc.constantFrom(...FOLLOWING),
          (first, marker, labels, separator, tail, following) => {
            const { code, title, section } = first;
            const text = `${String(title)} ${code}${marker}${section}${labels}${separator}${tail}${following}`;
            const { citations, unproven, undecided, ranges } =
              readUsCodeCitations(text);
            const read = citations.map(({ work }) => work.section);
            const [opening] = read;
            const dashed = DASH_ONLY.test(separator.trim());
            // What the print could make one section of: the whole tight tail.
            const [whole = ""] = TIGHT_RUN.exec(`${tail}${following}`) ?? [];
            const listedWhole =
              labels === "" &&
              (code === "U.S.C."
                ? isListed(title, `${section}-${whole}`)
                : DASHED_IN_FORCE.has(`${String(title)}|${section}-${whole}`));
            if (opening === undefined) {
              // Two printed numbers where a space parts the dash, else one.
              const printed =
                separator.trim() === separator || /^\p{L}/u.test(tail) ? 1 : 2;
              expect([
                text,
                unproven,
                code === "C.F.R." ||
                  // A number without a sign that a connector and a number
                  // go on from where no range is read (`1 U.S.C. 1 through
                  // 00`), or a word (`1 U.S.C. 1 to 5 years later`).
                  (marker === " " && (!dashed || /^ \p{L}/u.test(following))) ||
                  (dashed && !listedWhole) ||
                  // `§ 1 through 32-33`: the far end is as open.
                  (/^\d+[\p{Pd}\u2212]\d/u.test(whole) &&
                    !isListed(title, whole)),
              ]).toEqual([text, printed, true]);
              return;
            }
            expect([
              text,
              opening === section || opening.startsWith(`${section}-`),
            ]).toEqual([text, true]);
            // A dash and a tail leave the number before them open: it stands
            // alone only as a regulation's range to a whole number.
            expect([
              text,
              !dashed ||
                !/^\d/u.test(tail) ||
                read.length > 1 ||
                opening !== section ||
                (code === "C.F.R." && /^\d+\.\d/u.test(whole)),
            ]).toEqual([text, true]);
            // An end that is no section of its own is counted.
            expect([
              text,
              read.length > 1 ||
                opening !== section ||
                unproven + undecided + ranges > 0 ||
                !/^\d/u.test(tail),
            ]).toEqual([text, true]);
          },
        ),
        { numRuns: 5000, seed: propertySeed() },
      );
    },
    propertyTestTimeout(30_000),
  );

  test(
    "a dash is inside a regulation's section only where the list has it",
    async () => {
      await assertProperty(
        "a dash is inside a regulation's section only where the list has it",
        fc.property(
          fc.oneof(
            fc.constantFrom(...DASHED_REGULATIONS).map(({ title, section }) => {
              const dash = section.lastIndexOf("-");
              return {
                title,
                near: section.slice(0, dash),
                tail: section.slice(dash + 1),
              };
            }),
            fc
              .tuple(
                fc.constantFrom(...REGULATION_PARTS),
                fc.integer({ min: 1, max: 9999 }),
                fc.constantFrom("", "", "a", "T"),
                fc.oneof(
                  fc.integer({ min: 1, max: 9999 }).map(String),
                  fc
                    .integer({ min: 0, max: 9 })
                    .map((digit) => `0${String(digit)}`),
                  fc.constantFrom("5a", "43T"),
                ),
              )
              .map(([{ title, part }, number, letters, tail]) => ({
                title,
                near: `${part}.${String(number)}${letters}`,
                tail,
              })),
          ),
          fc.constantFrom(" § ", " §§ ", " "),
          fc.constantFrom("-", "\u2013"),
          fc.constantFrom(
            ...FOLLOWING.filter((text) => text !== ".2 The court"),
          ),
          ({ title, near, tail }, marker, dash, following) => {
            // A bare number that reads on has a property of its own.
            fc.pre(marker !== " " || !/^ \p{L}/u.test(following));
            const text = `${String(title)} C.F.R.${marker}${near}${dash}${tail}${following}`;
            const likeRange = DASHED_IN_FORCE.get(
              `${String(title)}|${near}-${tail}`,
            );
            const inside =
              marker === " §§ " ? likeRange === false : likeRange !== undefined;
            const { citations, unproven } = readUsCodeCitations(text);
            expect([
              text,
              unproven,
              ...citations.map(({ work }) => work.section),
            ]).toEqual(inside ? [text, 0, `${near}-${tail}`] : [text, 1]);
          },
        ),
        { numRuns: 5000, seed: propertySeed() },
      );
    },
    propertyTestTimeout(30_000),
  );

  test(
    "a parenthesis or a letter beside a regulation's dash gives no section the list does not have",
    async () => {
      await assertProperty(
        "a parenthesis or a letter beside a regulation's dash gives no section the list does not have",
        fc.property(
          fc.constantFrom(...DASHED_REGULATIONS),
          fc.constantFrom("(a)", "(1)", "(iii)", "(k)(2)", "a", "T", "b2", ""),
          fc.constantFrom("", "a", "b", "T", "(a)"),
          fc.constantFrom(" § ", " §§ ", " sec. ", " "),
          fc.constantFrom("-", "\u2013", "\u2014", " - "),
          fc.constantFrom(...FOLLOWING),
          (
            { title, section },
            beforeDash,
            afterTail,
            marker,
            dash,
            following,
          ) => {
            fc.pre(beforeDash !== "" || /^[a-zA-Z]/u.test(afterTail));
            const at = section.lastIndexOf("-");
            const text = `${String(title)} C.F.R.${marker}${section.slice(0, at)}${beforeDash}${dash}${section.slice(at + 1)}${afterTail}${following}`;
            for (const { work } of readUsCodeCitations(text).citations) {
              expect([
                text,
                work.section,
                !work.section.includes("-") ||
                  DASHED_IN_FORCE.has(`${String(title)}|${work.section}`),
              ]).toEqual([text, work.section, true]);
            }
          },
        ),
        { numRuns: 5000, seed: propertySeed() },
      );
    },
    propertyTestTimeout(30_000),
  );

  test(
    "a bare number that reads on is no section, and is counted",
    async () => {
      await assertProperty(
        "a bare number that reads on is no section, and is counted",
        fc.property(
          firstSection,
          fc.oneof(
            // It reads on as a sentence, whatever the word is.
            fc
              .tuple(
                fc.constantFrom(" ", "\n", " (one hundred twenty) "),
                fc.oneof(
                  fc.constantFrom("months", "dollars", "percent", "counts"),
                  fc.constantFrom("calendar days", "million euros", "claims"),
                  fc.stringMatching(/^[a-z]{3,9}$/u),
                ),
              )
              .filter(([, word]) => !/^(?:and|through|thru)$/u.test(word))
              .map((parts) => parts.join("")),
            // Its print goes on as no section's does.
            fc.constantFrom(",000", ",250 dollars", "/12", "-dollar fine"),
            fc.constantFrom("%", " %", " \u20AC", " to 150 months", "-9 years"),
          ),
          fc.constantFrom("", ".", " § 1988", "\n §§ 841(a)(1)", "\n\n§ 12"),
          ({ code, title, section }, tail, after) => {
            const text = `${String(title)} ${code} ${section}${tail}${after}`;
            const { citations, unproven } = readUsCodeCitations(text);
            // Past an amount, a sign speaks of a section the title lists.
            const next = /\d+/u.exec(after)?.[0];
            for (const { work, start } of citations) {
              expect([
                text,
                work.section,
                start,
                isListed(title, work.section),
              ]).toEqual([text, next ?? "none", 0, true]);
            }
            expect([text, unproven > 0]).toEqual([text, true]);
          },
        ),
        { numRuns: 3000, seed: propertySeed() },
      );
    },
    propertyTestTimeout(30_000),
  );

  test(
    "a key the print could continue is read only as the whole listed form, and every other number is counted",
    async () => {
      await assertProperty(
        "a key the print could continue is read only as the whole listed form, and every other number is counted",
        fc.property(
          printedAfter,
          fc.constantFrom(" § ", " "),
          ([{ code, title, section }, next], marker) => {
            const truth = truthOf({ code, title, section, marker, next });
            fc.pre(truth !== null);
            const text = `See ${String(title)} ${code}${marker}${section}${next.print}`;
            const { citations, unproven, refused, undecided } =
              readUsCodeCitations(text);
            expect([
              text,
              citations.map(
                ({ work, path: labels }) =>
                  `${work.section}${labels.map((label) => `(${label})`).join("")}`,
              ),
              unproven + refused + undecided,
            ]).toEqual([text, truth.keys, truth.counted]);
          },
        ),
        { numRuns: 5000, seed: propertySeed() },
      );
    },
    propertyTestTimeout(30_000),
  );

  test(
    "a point and digits after a section are a note's mark or leave it open",
    async () => {
      await assertProperty(
        "a point and digits after a section are a note's mark or leave it open",
        fc.property(
          firstSection,
          fc.constantFrom(" § ", " "),
          fc.integer({ min: 0, max: 99 }).map(String),
          fc.constantFrom(" The", "\n\nSee", " \u201cA", " and", ".", " 5"),
          ({ code, title, section }, marker, mark, following) => {
            // `48.101-48.5` is a range, and so can `52.212-100.5` be.
            fc.pre(!/^(?<part>\d+)\..*-(?:\k<part>|\d{3,})$/u.test(section));
            const text = `${String(title)} ${code}${marker}${section}.${mark}${following}`;
            const { citations, unproven } = readUsCodeCitations(text);
            const marked =
              code === "U.S.C." &&
              // Without a sign nothing shows that the point ends a sentence.
              marker !== " " &&
              mark.length === 1 &&
              /^\s+[A-Z\u201c]/u.test(following) &&
              /^\d{3}/u.test(section) &&
              !REGULATION_PARTS.some(
                (part) => part.title === title && part.part === section,
              );
            expect([
              text,
              citations.map(({ work }) => work.section),
              unproven,
            ]).toEqual(marked ? [text, [section], 0] : [text, [], 1]);
          },
        ),
        { numRuns: 3000, seed: propertySeed() },
      );
    },
    propertyTestTimeout(30_000),
  );

  test(
    "a page links the provisions the index is keyed by",
    async () => {
      await assertProperty(
        "a page links the provisions the index is keyed by",
        fc.property(
          fc.array(
            fc
              .tuple(
                firstSection,
                fc.constantFrom(" § ", " §§ ", " sec. ", " "),
                pathOf,
                fc.constantFrom(...SEPARATORS, ", ", " and ", "."),
                fc.integer({ min: 1, max: 9999 }).map(String),
                fc.constantFrom(...FOLLOWING),
              )
              .map(
                ([
                  { code, title, section },
                  marker,
                  labels,
                  separator,
                  tail,
                  following,
                ]) =>
                  `${String(title)} ${code}${marker}${section}${labels}${separator}${tail}${following}`,
              ),
            { minLength: 1, maxLength: 4 },
          ),
          (cited) => {
            const text = cited.join(" ");
            const keyed = readUsCodeCitations(text).citations.flatMap(
              (citation) => {
                const reference = usCodeReference(citation);
                return reference === null
                  ? []
                  : [
                      [
                        usCodeWorkEli(citation.work),
                        usCodeAnchor(reference),
                        citation.start,
                        citation.end,
                      ],
                    ];
              },
            );
            expect([
              text,
              PROVISION_CITATION_GRAMMARS.USA.locateAbbreviatedProvisions(
                text,
              ).map(({ abbreviation, anchor, start, end }) => [
                abbreviation.eli,
                anchor,
                start,
                end,
              ]),
            ]).toEqual([text, keyed]);
          },
        ),
        { numRuns: 1000, seed: propertySeed() },
      );
    },
    propertyTestTimeout(30_000),
  );

  test(
    "a term or a count after a citation is no section, and the sections before it stay",
    async () => {
      await assertProperty(
        "a term or a count after a citation is no section, and the sections before it stay",
        fc.property(
          fc.constantFrom(" §§ 2 and ", " §§ 2, 3, and ", " § "),
          fc.constantFrom(
            ["111", "(a)"],
            ["924", "(c)(1)"],
            ["1343", "(a)"],
            ["1956", "(h)"],
          ),
          fc.boolean(),
          fc.oneof(
            fc.tuple(
              fc.constantFrom(...SEPARATORS, ", ", " and ", " or "),
              fc.constantFrom(" months", " years", " year", "-month", "-year"),
            ),
            fc.tuple(
              fc.constant(" to "),
              fc.constantFrom(" days", " people", " consecutive months"),
            ),
          ),
          fc.integer({ min: 1, max: 9999 }),
          (marker, [section, sectionPath], bare, [separator, unit], count) => {
            const labels = bare && marker === " § " ? "" : sectionPath;
            for (const number of [
              String(count),
              // As a far end shortened from the section would be.
              String(Number(section) + 1).slice(-2),
            ]) {
              const text = `18 U.S.C.${marker}${section}${labels}${separator}${number}${unit} in prison.`;
              const { citations } = readUsCodeCitations(text);
              expect([
                text,
                ...citations.map(
                  (citation) =>
                    `${citation.work.section}${citation.path.map((label) => `(${label})`).join("")}`,
                ),
              ]).toEqual([
                text,
                ...(marker.match(/\d/gu) ?? []),
                // A dash and a number leave the section before them open.
                ...(DASH_ONLY.test(separator.trim())
                  ? []
                  : [`${section}${labels}`]),
              ]);
            }
          },
        ),
        { numRuns: 1000, seed: propertySeed() },
      );
    },
    propertyTestTimeout(30_000),
  );

  test(
    "a connector against a number ends it, and no other word is read into it",
    async () => {
      await assertProperty(
        "a connector against a number ends it, and no other word is read into it",
        fc.property(
          rangeEnds,
          fc.constantFrom("through", "thru", "to", "and", "or"),
          fc.constantFrom("", " "),
          fc.constantFrom("", " "),
          fc.constantFrom("provides", "ab", "thro", "toe", "abc", "ands"),
          ({ title, near, far }, word, before, after, other) => {
            const sectionsOf = (text: string) =>
              readUsCodeCitations(text).citations.map(
                ({ work }) => work.section,
              );
            const joined = `${String(title)} U.S.C. §§ ${near}${before}${word}${after}${far}.`;
            expect([joined, ...sectionsOf(joined)]).toEqual([
              joined,
              near,
              far,
            ]);
            const digits = String(leadOf(near));
            const partial = `${String(title)} U.S.C. §§ ${digits}${other} ${far}.`;
            expect([partial, ...sectionsOf(partial)]).toEqual([partial]);
          },
        ),
        { numRuns: 500, seed: propertySeed() },
      );
    },
    propertyTestTimeout(20_000),
  );

  test(
    "any text yields only ordered, in-bounds citations of real sections",
    async () => {
      await assertProperty(
        "any text yields only ordered, in-bounds citations of real sections",
        fc.property(hostileText, (text) => {
          const found = locateUsCodeCitations(text);
          let previousStart = 0;
          for (const citation of found) {
            expect(citation.start).toBeGreaterThanOrEqual(previousStart);
            expect(citation.end).toBeGreaterThan(citation.start);
            expect(citation.end).toBeLessThanOrEqual(text.length);
            expect(isUsCodeWork(citation.work)).toBe(true);
            const identifier = usCodeWorkIdentifier(citation.work);
            expect(parseUsCodeWorkIdentifier(identifier)).toEqual(
              citation.work,
            );
            const reference = usCodeReference(citation);
            expect(reference).not.toBeNull();
            if (reference !== null) {
              expect(normalizeUsCodeReference(reference)).toEqual(reference);
              expect(parseUsCodeAnchor(usCodeAnchor(reference))).toEqual({
                ...reference,
                openEnded: false,
              });
            }
            previousStart = citation.start;
          }
          // Reading is a function of the text alone.
          expect(locateUsCodeCitations(text)).toEqual(found);
        }),
        { numRuns: 300, seed: propertySeed() },
      );
    },
    propertyTestTimeout(30_000),
  );

  test(
    "text before a citation moves it and changes nothing else",
    async () => {
      await assertProperty(
        "text before a citation moves it and changes nothing else",
        fc.property(
          generated,
          fc.string({ maxLength: 60 }),
          (citation, noise) => {
            const printed = `${String(citation.title)} ${citation.spelling}${citation.marker}${citation.section}`;
            const prefix = `${noise.replaceAll(/[\p{N}§.()]/gu, () => "x")} `;
            const alone = locateUsCodeCitations(printed);
            const moved = locateUsCodeCitations(`${prefix}${printed}`);
            expect(
              moved.map(({ work, path: labels }) => ({ work, labels })),
            ).toEqual(
              alone.map(({ work, path: labels }) => ({ work, labels })),
            );
            expect(moved.map(({ start }) => start - prefix.length)).toEqual(
              alone.map(({ start }) => start),
            );
          },
        ),
        { numRuns: 200, seed: propertySeed() },
      );
    },
    propertyTestTimeout(20_000),
  );
});

test("a list of paths stays linear: no entry nests deeper than a code does", async () => {
  const label = fc.constantFrom(...LABELS);
  await assertProperty(
    "a list of paths stays linear: no entry nests deeper than a code does",
    fc.property(
      fc.array(label, { minLength: 1, maxLength: 12 }),
      fc.array(fc.array(label, { minLength: 1, maxLength: 3 }), {
        maxLength: 60,
      }),
      (printed, listed) => {
        const paths = [printed, ...listed].map((labels) =>
          labels.map((value) => `(${value})`).join(""),
        );
        const [first, ...rest] = locateUsCodeCitations(
          `42 U.S.C. § 1983${paths.join(", ")}`,
        );
        // The path a citation prints is kept whole, however deep, unless the
        // list after it reads so many ways that none is followed.
        expect([printed, []]).toContainEqual([...(first?.path ?? ["none"])]);
        for (const { path: built } of rest) {
          expect(built.length).toBeLessThanOrEqual(8);
        }
      },
    ),
  );
});

const letters = (from: string): string[] =>
  Array.from({ length: 26 }, (_, index) =>
    String.fromCodePoint((from.codePointAt(0) ?? 0) + index),
  );
const LOWER = letters("a");
const DIGITS = Array.from({ length: 20 }, (_, index) => String(index + 1));
const NUMERALS =
  "i ii iii iv v vi vii viii ix x xi xii xiii xiv xv xvi xvii xviii xix xx".split(
    " ",
  );
const UPPER_NUMERALS = NUMERALS.map((numeral) => numeral.toUpperCase());

/** What the two codes print at each level, outermost first, in order. */
const CODE_LEVELS = {
  "42 U.S.C. § 1983": [LOWER, DIGITS, letters("A"), NUMERALS, UPPER_NUMERALS],
  "20 C.F.R. § 404.1520": [
    LOWER,
    DIGITS,
    NUMERALS,
    letters("A"),
    DIGITS,
    NUMERALS,
  ],
} as const;

type PathPlaces = readonly number[];

const markersOf = (
  levels: readonly (readonly string[])[],
  places: PathPlaces,
): string[] =>
  places.map((place, level) => {
    const series = levels[level] ?? [];
    return series[place % series.length] ?? "none";
  });

/**
 * Whether a marker printed for an outer level comes right after a deeper one
 * of the entry before: `(v)` for the subsection after `(a)(1)(A)(iv)`. The
 * reader takes it for the next clause, as a person would, so a list that
 * means the subsection does not print it that way.
 */
const runsOnDeeper = (
  levels: readonly (readonly string[])[],
  previous: readonly string[],
  next: readonly string[],
  from: number,
): boolean => {
  const head = next[from];
  return previous.some((marker, level) => {
    const series = levels[level] ?? [];
    const at = series.indexOf(marker);
    return level > from && at !== -1 && head === series[at + 1];
  });
};

/**
 * The first level an entry prints: where it parts from the entry before, or
 * further out. It replaces a marker of that entry: `(a), (a)(1)`, never
 * `(a), (1)`.
 */
const printedFrom = (
  previous: readonly string[],
  next: readonly string[],
  earlier: number,
): number => {
  const last = Math.min(previous.length, next.length) - 1;
  const parts = next.findIndex((marker, level) => previous[level] !== marker);
  return Math.max(0, Math.min(parts === -1 ? last : parts, last) - earlier);
};

const printedPath = (markers: readonly string[]): string =>
  markers.map((marker) => `(${marker})`).join("");

test("a printed list of paths reads back as those paths or is counted undecided", async () => {
  let placed = 0;
  let undecided = 0;
  await assertProperty(
    "a printed list of paths reads back as those paths or is counted undecided",
    fc.property(
      fc.constantFrom("42 U.S.C. § 1983", "20 C.F.R. § 404.1520"),
      fc.array(
        fc.record({
          places: fc.array(fc.nat({ max: 25 }), { minLength: 1, maxLength: 6 }),
          shared: fc.nat({ max: 5 }),
          earlier: fc.constantFrom(0, 0, 0, 1, 5),
          joiner: fc.constantFrom(", ", ", and ", " and ", " or ", " & "),
        }),
        { minLength: 2, maxLength: 8 },
      ),
      (cited, entries) => {
        const levels = CODE_LEVELS[cited];
        const printed: { markers: string[]; at: number }[] = [];
        let text: string = cited;
        for (const { places, shared, earlier, joiner } of entries) {
          const previous = printed.at(-1)?.markers ?? [];
          const own = markersOf(levels, places.slice(0, levels.length));
          const kept = previous.slice(0, Math.min(shared, own.length - 1));
          const markers = [...kept, ...own.slice(kept.length)];
          const from =
            previous.length === 0 ? 0 : printedFrom(previous, markers, earlier);
          if (runsOnDeeper(levels, previous, markers, from)) {
            continue;
          }
          text += previous.length === 0 ? "" : joiner;
          printed.push({ markers, at: text.length });
          text += printedPath(markers.slice(from));
        }
        const read = readUsCodeCitations(text);
        const [first, ...listed] = read.citations;
        expect(first?.path).toEqual(printed[0]?.markers ?? []);
        for (const { path: found, start } of listed) {
          expect({ text, found }).toEqual({
            text,
            found: printed.find(({ at }) => at === start)?.markers ?? [],
          });
        }
        expect({
          text,
          entries: read.citations.length + read.undecided,
          refused: read.refused,
          unproven: read.unproven,
        }).toEqual({ text, entries: printed.length, refused: 0, unproven: 0 });
        placed += listed.length;
        undecided += read.undecided;
      },
    ),
    { numRuns: 400, seed: propertySeed() },
  );
  // Counting every entry undecided would pass the property above.
  expect(placed).toBeGreaterThan(undecided * 4);
});

test("a scanned 1 reads as 1 at a numeral level and as a letter at a letter level", async () => {
  let scannedOnes = 0;
  await assertProperty(
    "a scanned 1 reads as 1 at a numeral level and as a letter at a letter level",
    fc.property(
      fc.constantFrom("42 U.S.C. § 1983", "20 C.F.R. § 404.1520"),
      fc.array(
        fc.array(fc.oneof(fc.constant(0), fc.nat({ max: 25 })), {
          minLength: 2,
          maxLength: 6,
        }),
        { minLength: 1, maxLength: 5 },
      ),
      fc.constantFrom(", ", ", and ", " and ", " or "),
      (cited, entries, joiner) => {
        const levels = CODE_LEVELS[cited];
        const paths = entries.map((places) =>
          markersOf(levels, places.slice(0, levels.length)),
        );
        const scanned = paths.map((markers) =>
          // `(l)(l)` leaves open which of the two is the digit.
          markers[0] === "l"
            ? markers
            : markers.map((marker) => (marker === "1" ? "l" : marker)),
        );
        const read = (list: readonly (readonly string[])[]) => {
          const { citations, undecided, refused } = readUsCodeCitations(
            `${cited}${list.map(printedPath).join(joiner)}`,
          );
          return {
            paths: citations.map(({ path: labels }) => labels),
            undecided,
            refused,
          };
        };
        expect({ scanned, read: read(scanned) }).toEqual({
          scanned,
          read: read(paths),
        });
        scannedOnes += scanned.flatMap((markers) =>
          markers.slice(1).filter((marker) => marker === "l"),
        ).length;

        const letter = ["l", ...(paths[0] ?? []).slice(1)];
        expect(read([letter]).paths).toEqual([letter]);
        expect(read([["k"], ["l"], ["m"]]).paths).toEqual([
          ["k"],
          ["l"],
          ["m"],
        ]);
      },
    ),
    { numRuns: 400, seed: propertySeed() },
  );
  expect(scannedOnes).toBeGreaterThan(100);
});

test("a citation followed by another form yields only its own section", async () => {
  const year = fc.integer({ min: 1900, max: 2030 }).map(String);
  const volume = fc.integer({ min: 1, max: 999 }).map(String);
  const page = fc.integer({ min: 1, max: 9999 }).map(String);
  const form = (
    template: (volume: string, page: string, year: string) => string,
  ) => fc.tuple(volume, page, year).map((parts) => template(...parts));
  const other = fc.oneof(
    form((v, p) => `${v} F.3d ${p}`),
    form((v, p) => `${v} U.S. ${p}`),
    form((v, p) => `${v} So. 2d ${p}`),
    form((v, p) => `${v} Stat. ${p}`),
    form((v, p) => `${v} Fed. Reg. ${p}`),
    form((v, p, y) => `${y} WL ${v}${p}`),
    form((_, p, y) => `${y} U.S. Dist. LEXIS ${p}`),
    form((v, p) => `${v} Harv. L. Rev. ${p}`),
    form((v, _, y) => `${v}th Cir. ${y}`),
    fc
      .tuple(
        fc.integer({ min: 10, max: 99 }),
        fc.integer({ min: 100, max: 99_999 }),
        fc.constantFrom("", "No. ", "Nos. "),
      )
      .map(([short, serial, label]) => `${label}${short}-${serial}`),
    form((v, p) => `${v}-cv-${p}`),
    form((_, __, y) => y),
    form((_, __, y) => `(${y})`),
    form((_, __, y) => `${y} ed.`),
    form((v) => `${v}. Background`),
    form((v) => `${v}) the claim`),
    form((v) => `${v} Background`),
    form((_, __, y) => `June 12, ${y}`),
    form((_, __, y) => `12 June ${y}`),
    form((_, __, y) => `6/12/${y}`),
    form((_, __, y) => `${y}-06-12`),
  );
  await assertProperty(
    "a citation followed by another form yields only its own section",
    fc.property(
      generated,
      path,
      fc.constantFrom(" § ", " sec. ", " Section "),
      fc.array(
        fc.tuple(
          fc.constantFrom(", ", "; ", " ", ". ", " and ", ", and ", " & "),
          other,
        ),
        {
          minLength: 1,
          maxLength: 3,
        },
      ),
      ({ title, spelling, section }, labels, sign, others) => {
        const alone = `${String(title)} ${spelling}${sign}${section}${printedPath(labels)}`;
        const text = `${alone}${others.map((parts) => parts.join("")).join("")}`;
        const own = locateUsCodeCitations(alone);
        expect({ text, read: locateUsCodeCitations(text) }).toEqual({
          text,
          read: own,
        });
      },
    ),
    { numRuns: 400, seed: propertySeed() },
  );
});
