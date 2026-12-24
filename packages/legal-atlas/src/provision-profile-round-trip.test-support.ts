import {
  levelValueOf,
  type ReadableProfile,
  type SectionUnit,
  type SubdivisionLevel,
  subdivisionOrderOf,
} from "./provision-citation-profile";
/**
 * The round-trip self-check a provision profile must pass to be shipped:
 * for a bounded, systematic set of paths over the profile's own units,
 * designator shapes, levels and value shapes, the citation the profile
 * prints reads back to the same anchor, bare, in parentheses and at the end
 * of a sentence. It is the guarantee for a concrete profile; the generated
 * declarations in the position tests only search for reader faults.
 */
import type { ProvisionPath } from "./provision-citation-resolve";
import {
  checkProvisionPathWithProfile,
  readAnchorCitation,
  renderProvisionAnchor,
  resolveProvisionCitationWithProfile,
} from "./provision-citation-resolve-tools";

type RoundTripFailure = {
  /** The text read back. */
  text: string;
  /** The anchor printed. */
  printed: string;
  /** What reading the text gave: an anchor or a refusal. */
  read: string;
};

export type RoundTripReport = {
  /** Paths the profile's check passed and that were printed and read. */
  checked: number;
  /** Units read back with an act name of the profile's own. */
  units: readonly SectionUnit[];
  /**
   * What the check could not cover: units the profile has terms for but no
   * act name reads a plain citation of, and enumerated paths the profile's
   * own check refused (a level its anchors do not nest that way, a value
   * outside its shape).
   */
  skipped: {
    units: readonly SectionUnit[];
    /** Each refused path, as JSON, with the check's reason. */
    refusedPaths: readonly { path: string; reason: string }[];
  };
  failures: readonly RoundTripFailure[];
};

/** Section numbers at the edges a reader treats differently. */
const SECTION_NUMBERS = [1, 9, 10, 316, 9999, 99_999];

/** Values that cover a level's shape: short, long, suffixed, `ch`, numeric. */
const VALUES = {
  digits: ["1", "12", "1234"],
  "digits-suffix": ["2", "2a", "123"],
  "digits-raised-letter-run": ["2", "1hba", "5ł", "2¹"],
  letters: ["a", "z", "ch"],
  "letters-or-digits": ["a", "ch", "26"],
  "digits-or-words": ["2"],
} as const;

/** The section's other designator parts the profile's shapes allow. */
const designators = (profile: ReadableProfile) => {
  const shapes = new Set(profile.sectionNumberShapes);
  const sectionSuffix = shapes.has("slash-capital") ? "A" : "a";
  return [
    {},
    { sectionSuffix },
    ...(shapes.has("letter-run") ? [{ sectionSuffix: "zfma" }] : []),
    ...(shapes.has("book-colon") ? [{ book: "6" }] : []),
    ...(shapes.has("superscript")
      ? [
          { sectionSuperscript: "1" },
          { sectionSuffix, sectionSuperscript: "1" },
        ]
      : []),
  ];
};

/**
 * For each anchored level the profile reads by a term after the unit, the
 * values it is enumerated with, absent first.
 */
const levelChoices = (profile: ReadableProfile, unit: SectionUnit) =>
  subdivisionOrderOf(profile)
    .filter(
      (level): level is Exclude<SubdivisionLevel, "sentence"> =>
        level !== "sentence",
    )
    .filter((level) =>
      profile.subdivisionTerms.some(
        (term) =>
          term.level === level &&
          (term.after === undefined || term.after.includes(unit)),
      ),
    )
    .map((level) => ({
      level,
      values: [null, ...VALUES[levelValueOf(profile, level).shape]],
    }));

/** Every combination of the levels' choices. */
const combinations = (
  choices: readonly { level: string; values: readonly (string | null)[] }[],
): Record<string, string | null>[] => {
  let combined: Record<string, string | null>[] = [{}];
  for (const { level, values } of choices) {
    combined = combined.flatMap((partial) =>
      values.map((value) => ({ ...partial, [level]: value })),
    );
  }
  return combined;
};

/** The anchor a text resolves to, or the refusal it gets. */
const readOf = (profile: ReadableProfile, text: string, citedOn: string) => {
  const resolution = resolveProvisionCitationWithProfile({
    text,
    profile,
    citedOn,
    context: "typed-citation",
  });
  return resolution.status === "resolved"
    ? resolution.anchor
    : resolution.status;
};

/**
 * An alias or a title of the profile's own that a plain citation of this unit
 * resolves with on `citedOn`, or null.
 */
const actNameFor = (
  profile: ReadableProfile,
  unit: SectionUnit,
  citedOn: string,
): string | null => {
  const probe = checkProvisionPathWithProfile(profile, {
    unit,
    section: 5,
    sectionSuffix: null,
    subsection: null,
    letter: null,
    point: null,
  });
  if (probe.isErr()) {
    return null;
  }
  const anchor = renderProvisionAnchor(profile, probe.value).unwrap(
    "the profile checked this path",
  );
  // A regulation is often named by its title alone.
  for (const entry of [...profile.aliases, ...profile.titles]) {
    if ((entry.unit ?? "section") !== unit) {
      continue;
    }
    for (const spelling of entry.spellings) {
      const printed = readAnchorCitation(profile, {
        anchor,
        workIdentifier: spelling,
      });
      if (printed !== null && readOf(profile, printed, citedOn) === anchor) {
        return spelling;
      }
    }
  }
  return null;
};

/** Runs the self-check over one profile. */
export const roundTripReport = (
  profile: ReadableProfile,
  citedOn: string,
): RoundTripReport => {
  const failures: RoundTripFailure[] = [];
  const units: SectionUnit[] = [];
  const skippedUnits: SectionUnit[] = [];
  let checked = 0;
  const refusedPaths: { path: string; reason: string }[] = [];
  for (const unit of ["section", "article"] as const) {
    if (!profile.sectionTerms.some((term) => term.unit === unit)) {
      continue;
    }
    const actName = actNameFor(profile, unit, citedOn);
    if (actName === null) {
      skippedUnits.push(unit);
      continue;
    }
    units.push(unit);
    for (const section of SECTION_NUMBERS) {
      for (const designator of designators(profile)) {
        for (const levels of combinations(levelChoices(profile, unit))) {
          const path: ProvisionPath = {
            unit,
            section,
            sectionSuffix: null,
            subsection: levels["subsection"] ?? null,
            letter: levels["letter"] ?? null,
            point: levels["point"] ?? null,
            ...(levels["paragraph"] === undefined ||
            levels["paragraph"] === null
              ? {}
              : { paragraph: levels["paragraph"] }),
            ...designator,
          };
          const checkedPath = checkProvisionPathWithProfile(profile, path);
          if (checkedPath.isErr()) {
            refusedPaths.push({
              path: JSON.stringify(path),
              reason: checkedPath.error.reason,
            });
            continue;
          }
          checked += 1;
          const anchor = renderProvisionAnchor(
            profile,
            checkedPath.value,
          ).unwrap("the profile checked this path");
          const printed =
            readAnchorCitation(profile, { anchor, workIdentifier: actName }) ??
            "";
          for (const text of [printed, `(${printed})`, `${printed}.`]) {
            const read = readOf(profile, text, citedOn);
            if (read !== anchor) {
              failures.push({ text, printed: anchor, read });
            }
          }
        }
      }
    }
  }
  return {
    checked,
    units,
    skipped: { units: skippedUnits, refusedPaths },
    failures,
  };
};
