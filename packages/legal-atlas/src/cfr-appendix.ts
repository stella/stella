/**
 * Appendices of the Code of Federal Regulations: the content the eCFR files
 * beside a regulation's sections, an appendix proper and every kind of its
 * kin (a table, a supplement, an exhibit, a figure, a schedule, an annex, an
 * enclosure, an attachment, a form, a Special Federal Aviation Regulation).
 *
 * A citation names an appendix by what holds it (`12 C.F.R. pt. 1026,
 * Supp. I`, `31 C.F.R. ch. V, app. A`); the eCFR lists it under an
 * identifier (`Supplement I to Part 1026`, `Appendix A to Chapter V`) and
 * the corpus stores it at an address built from that identifier and the part
 * the eCFR files it under. This module is the one owner of both: a target
 * composes the identifier (`cfrAppendixIdentifier`) and the address
 * (`cfrAppendixEli`), and a listed identifier reads back to its target
 * (`parseCfrAppendixIdentifier`).
 *
 * Most identifiers follow one grammar and compose back byte for byte. Those
 * the publisher spells otherwise (a heading after the designation, a part
 * left out, a typo) are in `CFR_APPENDIX_ALIASES`, each with its reason; the
 * corpus test holds every listed identifier to one or the other.
 */

import { panic, Result } from "better-result";
import * as v from "valibot";

import { CFR_APPENDIX_ALIASES } from "./cfr-appendix-aliases";
import { keyPartSchema } from "./provision-key-part";

/** The kinds of appendix the eCFR lists, by the words it files them under. */
const LABELS = [
  { label: "appendix", one: "Appendix", many: "Appendixes" },
  { label: "table", one: "Table", many: "Tables" },
  { label: "exhibit", one: "Exhibit", many: "Exhibits" },
  { label: "figure", one: "Figure", many: "Figures" },
  { label: "supplement", one: "Supplement", many: "Supplements" },
  { label: "schedule", one: "Schedule", many: "Schedules" },
  { label: "annex", one: "Annex", many: "Annexes" },
  { label: "enclosure", one: "Enclosure", many: "Enclosures" },
  { label: "attachment", one: "Attachment", many: "Attachments" },
  { label: "form", one: "Form", many: "Forms" },
] as const;

export type CfrAppendixLabel = (typeof LABELS)[number]["label"];

/** What holds an appendix, as its identifier names it. */
export type CfrAppendixParent =
  | { level: "part"; part: string }
  | { level: "subpart"; subpart: string; part: string }
  | { level: "chapter"; chapter: string }
  | { level: "subchapter"; subchapter: string; chapter: string | null }
  | { level: "subtitle"; subtitle: string };

/** One appendix a citation names. */
export type CfrAppendixTarget =
  | {
      kind: "labelled";
      title: number;
      label: CfrAppendixLabel;
      /** `Appendixes A-C`: one heading over several. */
      plural: boolean;
      /** As printed: `A`, `I`, `1a`, `A-4`, `No. 1`, `1 (North)`; null for `Appendix to Part 1`. */
      designation: string | null;
      parent: CfrAppendixParent;
    }
  | {
      /** `Special Federal Aviation Regulation No. 118`, filed under each part it amends. */
      kind: "sfar";
      title: number;
      number: string;
      part: string;
    };

/** A designation of a level of the code: `1026`, `V`, `UUU`, `101-21`, `60.1`. */
export const CFR_LEVEL = String.raw`[0-9A-Za-z][0-9A-Za-z.\-]{0,31}`;
const LEVEL_ID = new RegExp(`^${CFR_LEVEL}$`, "u");
/**
 * An appendix's own designation: `A`, `I`, `1a`, `A-4`, `A(1)`, `No. 1`,
 * `Nos. 1-3`, `1 and 2`, `I through VIII`, `1 (North)`.
 */
export const CFR_DESIGNATION_ITEM = String.raw`[0-9A-Z][0-9A-Za-z().\-]{0,15}`;
export const CFR_DESIGNATION = String.raw`(?:Nos?\. )?${CFR_DESIGNATION_ITEM}(?:(?:, | and | through )${CFR_DESIGNATION_ITEM}){0,4}(?: \([A-Z][a-z]{1,15}\))?`;
const DESIGNATION_ID = new RegExp(`^${CFR_DESIGNATION}$`, "u");

const LABEL_WORD = LABELS.flatMap(({ one, many }) => [many, one]).join("|");

const IDENTIFIER = new RegExp(
  String.raw`^(?<word>${LABEL_WORD})(?: (?<designation>${CFR_DESIGNATION}))? to (?:Part (?<part>${CFR_LEVEL})|Subpart (?<subpart>${CFR_LEVEL}) of Part (?<subpartOf>${CFR_LEVEL})|Chapter (?<chapter>${CFR_LEVEL})|Subchapter (?<subchapter>${CFR_LEVEL})(?: of Chapter (?<subchapterOf>${CFR_LEVEL}))?|Subtitle (?<subtitle>${CFR_LEVEL}))$`,
  "u",
);

const SFAR =
  /^Special Federal Aviation Regulation No\. (?<number>\d{1,3}(?:-\d{1,2})?)$/u;

const parentText = (parent: CfrAppendixParent): string => {
  switch (parent.level) {
    case "part": {
      return `Part ${parent.part}`;
    }
    case "subpart": {
      return `Subpart ${parent.subpart} of Part ${parent.part}`;
    }
    case "chapter": {
      return `Chapter ${parent.chapter}`;
    }
    case "subchapter": {
      return parent.chapter === null
        ? `Subchapter ${parent.subchapter}`
        : `Subchapter ${parent.subchapter} of Chapter ${parent.chapter}`;
    }
    case "subtitle": {
      return `Subtitle ${parent.subtitle}`;
    }
    default: {
      parent satisfies never;
      return panic("Unhandled CFR appendix parent");
    }
  }
};

/** The part the target names: its parent's, or the one an SFAR is filed under; null above every part. */
const namedPart = (target: CfrAppendixTarget): string | null => {
  if (target.kind === "sfar") {
    return target.part;
  }
  const { parent } = target;
  return parent.level === "part" || parent.level === "subpart"
    ? parent.part
    : null;
};

/** The identifier in the one grammar every regular identifier follows. */
export const canonicalCfrAppendixIdentifier = (
  target: CfrAppendixTarget,
): string => {
  if (target.kind === "sfar") {
    return `Special Federal Aviation Regulation No. ${target.number}`;
  }
  const words =
    LABELS.find(({ label }) => label === target.label) ??
    panic(`Unknown CFR appendix label ${target.label}`);
  const word = target.plural ? words.many : words.one;
  const designation =
    target.designation === null ? "" : ` ${target.designation}`;
  return `${word}${designation} to ${parentText(target.parent)}`;
};

const keyOf = (title: number, part: string | null, canonical: string) =>
  `${String(title)}|${part ?? "-"}|${canonical}`;

/** Where a listed appendix is: the identifier it is listed under and the part it is filed under. */
type Listed = { identifier: string; part: string | null };

let aliasByKey: ReadonlyMap<string, Listed> | undefined;

/**
 * The citable aliases by the key a citation of them composes: title, the
 * part the target names (none above every part), canonical identifier. The
 * corpus test holds each key to one alias and to no listing in the grammar.
 */
const aliasesByKey = (): ReadonlyMap<string, Listed> => {
  if (aliasByKey !== undefined) {
    return aliasByKey;
  }
  const byKey = new Map<string, Listed>();
  for (const { title, part, identifier, canonical } of CFR_APPENDIX_ALIASES) {
    const target =
      canonical === null ? null : parseCanonical(title, part, canonical);
    if (target !== null && canonical !== null) {
      byKey.set(keyOf(title, namedPart(target), canonical), {
        identifier,
        part,
      });
    }
  }
  aliasByKey = byKey;
  return byKey;
};

/** Where the eCFR lists the target: its alias, or its canonical identifier under the part it names. */
export const cfrAppendixListing = (target: CfrAppendixTarget): Listed => {
  const canonical = canonicalCfrAppendixIdentifier(target);
  const part = namedPart(target);
  return (
    aliasesByKey().get(keyOf(target.title, part, canonical)) ?? {
      identifier: canonical,
      part,
    }
  );
};

/** The identifier the eCFR lists the target under. */
export const cfrAppendixIdentifier = (target: CfrAppendixTarget): string =>
  cfrAppendixListing(target).identifier;

/**
 * The address the corpus stores the appendix at: the eCFR's reader address
 * of its current text, by the part it is filed under where it has one and by
 * its title alone above every part.
 */
export const cfrAppendixEli = (target: CfrAppendixTarget): string => {
  const { identifier, part } = cfrAppendixListing(target);
  const title = `https://www.ecfr.gov/current/title-${String(target.title)}`;
  const tail = `appendix-${encodeURIComponent(identifier)}`;
  return part === null
    ? `${title}/${tail}`
    : `${title}/part-${encodeURIComponent(part)}/${tail}`;
};

const parentLevels = (parent: CfrAppendixParent): (string | null)[] => {
  switch (parent.level) {
    case "part": {
      return [parent.part];
    }
    case "subpart": {
      return [parent.subpart, parent.part];
    }
    case "chapter": {
      return [parent.chapter];
    }
    case "subchapter": {
      return [parent.subchapter, parent.chapter];
    }
    case "subtitle": {
      return [parent.subtitle];
    }
    default: {
      parent satisfies never;
      return panic("Unhandled CFR appendix parent");
    }
  }
};

/** Whether a target names a real title and well-formed designations. */
export const isCfrAppendixTarget = (target: CfrAppendixTarget): boolean => {
  if (
    !Number.isSafeInteger(target.title) ||
    target.title < 1 ||
    target.title > 50
  ) {
    return false;
  }
  if (target.kind === "sfar") {
    return (
      LEVEL_ID.test(target.part) &&
      SFAR.test(canonicalCfrAppendixIdentifier(target))
    );
  }
  return (
    parentLevels(target.parent).every(
      (level) => level === null || LEVEL_ID.test(level),
    ) &&
    (target.designation === null || DESIGNATION_ID.test(target.designation))
  );
};

const parentOf = (
  groups: Partial<Record<string, string>>,
): CfrAppendixParent | null => {
  const {
    part,
    subpart,
    subpartOf,
    chapter,
    subchapter,
    subchapterOf,
    subtitle,
  } = groups;
  if (part !== undefined) {
    return { level: "part", part };
  }
  if (subpart !== undefined && subpartOf !== undefined) {
    return { level: "subpart", subpart, part: subpartOf };
  }
  if (chapter !== undefined) {
    return { level: "chapter", chapter };
  }
  if (subchapter !== undefined) {
    return { level: "subchapter", subchapter, chapter: subchapterOf ?? null };
  }
  return subtitle === undefined ? null : { level: "subtitle", subtitle };
};

/** The target an identifier in the grammar names, or null. */
export const parseCanonical = (
  title: number,
  filedPart: string | null,
  text: string,
): CfrAppendixTarget | null => {
  const sfar = SFAR.exec(text)?.groups?.["number"];
  if (sfar !== undefined) {
    return filedPart === null
      ? null
      : { kind: "sfar", title, number: sfar, part: filedPart };
  }
  const groups = IDENTIFIER.exec(text)?.groups;
  const words = LABELS.find(
    ({ one, many }) => one === groups?.["word"] || many === groups?.["word"],
  );
  const parent = groups === undefined ? null : parentOf(groups);
  if (words === undefined || parent === null) {
    return null;
  }
  const target: CfrAppendixTarget = {
    kind: "labelled",
    title,
    label: words.label,
    plural: words.many === groups?.["word"],
    designation: groups?.["designation"] ?? null,
    parent,
  };
  return isCfrAppendixTarget(target) ? target : null;
};

/**
 * The target a listed identifier names, given the title and the part the
 * eCFR files it under (null above every part), or null where it is neither
 * in the grammar nor an alias with a citable form. A target is returned only
 * where it composes back to this very listing.
 */
export const parseCfrAppendixIdentifier = (
  title: number,
  filedPart: string | null,
  identifier: string,
): CfrAppendixTarget | null => {
  const alias = CFR_APPENDIX_ALIASES.find(
    (entry) =>
      entry.title === title &&
      entry.part === filedPart &&
      entry.identifier === identifier,
  );
  const canonical = alias === undefined ? identifier : alias.canonical;
  const target =
    canonical === null ? null : parseCanonical(title, filedPart, canonical);
  if (target === null) {
    return null;
  }
  const listing = cfrAppendixListing(target);
  return listing.identifier === identifier && listing.part === filedPart
    ? target
    : null;
};

/** A listed spelling can recur under several parts of one title. */
export const cfrAppendixWorkIdentifier = (
  target: CfrAppendixTarget,
): string => {
  const { part, identifier } = cfrAppendixListing(target);
  return JSON.stringify([target.title, part, identifier]);
};

const listingTuple = v.strictTuple([
  v.number(),
  v.nullable(keyPartSchema),
  keyPartSchema,
]);

export const parseCfrAppendixWorkIdentifier = (raw: string) => {
  const parsed = Result.try(() => v.safeParse(listingTuple, JSON.parse(raw)));
  if (parsed.isErr() || !parsed.value.success) {
    return null;
  }
  const [title, part, identifier] = parsed.value.output;
  const target = parseCfrAppendixIdentifier(title, part, identifier);
  return target !== null &&
    isCfrAppendixTarget(target) &&
    cfrAppendixWorkIdentifier(target) === raw
    ? {
        type: "whole-work" as const,
        identifier: raw,
        eli: cfrAppendixEli(target),
      }
    : null;
};

/** Exclude editorial reasons from the index contract. */
export const cfrAppendixAliasIdentities = () =>
  CFR_APPENDIX_ALIASES.map(({ title, part, identifier, canonical }) => [
    title,
    part,
    identifier,
    canonical,
  ]);
