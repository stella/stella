// parser-output-unchanged: [case-law-citations] list traversal preserves citation order and numeric bounds.
import { panic } from "better-result";

// parser-output-unchanged: list operations retain element order, numeric bounds and predicate ordering.
// parser-output-unchanged: [case-law-citations] only publisher record references are kept out of exact matching; no existing decision carries one.
// parser-output-unchanged: the USA docket prefix is stripped during exact read-side matching only.
// parser-output-unchanged: [case-law-citations] a file is narrowed by kind only for hits that carry one or a citation that states one, and the ingestion read passes neither.
// parser-output-unchanged: [case-law-citations] a kind outside the named ones leaves a hit open only while a citation is matched to decisions found; the ingestion read passes no kind.
import { minOf } from "@stll/collections";
import { normalizeUsDocketKeys } from "@stll/legal-ast/decision-docket-list";
import {
  DECISION_IDENTIFIER_TYPES,
  isCitableDecisionIdentifier,
} from "@stll/legal-ast/decision-identifier";
import { normalizeUnicode } from "@stll/text-normalize";

import { namedDecisionTypeKind } from "./case-law-decision-types";
import type { DecisionTypeKind } from "./case-law-decision-types";
import {
  caseNumberKeysMatch,
  caseNumberMatchKey,
} from "./case-number-match-key";
import {
  canonicalDecisionIdentifierKey,
  DECISION_DOCKET_GRAMMARS,
  decisionDocketLeavesCourtOpen,
  equivalentDecisionDocketFamilies,
  foldDecisionIdentifierInput,
  isPlUokikDecisionNumber,
} from "./decision-docket-grammar";
import type {
  DecisionDocketGrammar,
  DecisionDocketJurisdiction,
} from "./decision-docket-grammar";
import {
  DECISION_DOCKETS_STORED_WITH_SHEETS,
  DECISION_KINDS_CITED_BY_NAME,
  formatDecisionDocketReference,
  readDecisionDocketReference,
  trimDecisionReferenceEdges,
} from "./decision-docket-reference";
import type {
  DecisionDocketReference,
  DecisionDocketSelector,
} from "./decision-docket-reference";
import type { StatedDecisionKind } from "./decision-stated-kind";
import { US_REPORTER_JURISDICTION } from "./us-reporter-citation";

/**
 * Where an identifier sat in the entry. Absent when the entry was the
 * reference alone (a citation prefix and surrounding punctuation included);
 * otherwise the entry as typed, whose other words still describe a text
 * search should the reference name nothing.
 */
type EmbeddedIn = { embeddedIn?: string };

/**
 * A decision named by its identifier. A docket carries the jurisdiction whose
 * grammar read it, because only that grammar keys its spellings alike: the
 * Czech and Slovak grammars both read `II. ÚS 55/98` and key it differently,
 * and only the Slovak one reads `II.ÚS55/98`.
 *
 * A docket names a case file (`family`), which can hold several decisions,
 * and the `selector` is what the reference printed to single one of them
 * out. `value` spells both and reads back as the same intent.
 */
export type DecisionIdentifierIntent =
  | ({
      type: "identifier";
      kind: "docket";
      jurisdiction: DecisionDocketJurisdiction;
      value: string;
      /** The US spelling a legacy key was derived from, when formatting changes it. */
      printedValue?: string;
      family: string;
      selector: DecisionDocketSelector;
    } & EmbeddedIn)
  | ({ type: "identifier"; kind: "ecli"; value: string } & EmbeddedIn)
  | { type: "identifier"; kind: "reporter" | "neutral"; value: string }
  | { type: "identifier"; kind: "reference"; value: string };

/**
 * A jurisdiction's reporter citation grammar, supplied by the caller the way
 * a docket grammar is. Injected rather than imported: its edition table is
 * data only the jurisdictions that cite reporters need, so a reader of any
 * other corpus never loads it.
 */
export type DecisionReporterGrammar = {
  /**
   * The canonical identity a whole entry names as a reporter citation, or null
   * when it is not one or does not settle on one reporter.
   */
  readonly canonicalCitation: (text: string) => string | null;
};

/**
 * The kinds of reference that name a decision outright. A neutral citation is
 * never inferred from free text: no grammar declares one, and a catch-all
 * pattern would claim ordinary words, so it only arrives typed explicitly.
 */
export type DecisionIdentifierKind =
  "docket" | "ecli" | "reporter" | "neutral" | "reference";

/**
 * An entry read as a decision's own stored reference, exactly as a result
 * displays it, for the references no grammar claims: an authority's decision
 * number (`ÚOHS-S0236/2016/KD`), a docket in a form no court grammar reads.
 * A free-text box must keep words as words, so `parseDecisionQuery` produces
 * it only for a whole entry of a number's own shape (the Polish competition
 * authority's decision number); a caller that is handed an identifier by
 * contract (resolve) reads any unclaimed one this way, so every reference a
 * result shows names its decision back.
 */
export const storedDecisionReferenceIntent = (
  value: string,
): Extract<DecisionIdentifierIntent, { kind: "reference" }> => ({
  type: "identifier",
  kind: "reference",
  value: value.trim(),
});

/**
 * What a case-law box entry asks for: a decision by its identifier (a docket
 * number in one of the grammars the corpus's courts use, an ECLI, or a
 * reporter citation), or words to search the text by. Anything the grammars
 * do not claim is text, verbatim.
 */
export type DecisionQueryIntent =
  { type: "empty" } | DecisionIdentifierIntent | { type: "text"; text: string };

const ECLI_RE = /^ecli:[a-z]{2}:[a-z0-9]{1,12}:\d{4}:[a-z0-9.]{1,64}$/iu;

/**
 * The Court of Justice's own spelling of its ECLIs, which its judgments print
 * without the scheme's literal: "EU:C:2013:791" is "ECLI:EU:C:2013:791".
 */
const CJEU_SHORT_ECLI_RE = /^eu:[ctf]:\d{4}:\d{1,6}$/iu;

/** The same spelling of the European Court of Human Rights' ECLIs. */
const ECHR_SHORT_ECLI_RE = /^ce:echr:\d{4}:[a-z0-9.]{1,64}$/iu;

type ParseDecisionQueryOptions = {
  readonly grammar?: DecisionDocketGrammar | null | undefined;
  /**
   * The reporter grammar of the jurisdiction the entry is read in. Without
   * one, an entry reads as it always did: no reporter citation is claimed.
   */
  readonly reporters?: DecisionReporterGrammar | null | undefined;
};

const docketIntentOf = (
  reference: DecisionDocketReference,
  printedValue: string,
): Extract<DecisionIdentifierIntent, { kind: "docket" }> => {
  const value = formatDecisionDocketReference(reference);
  return {
    type: "identifier",
    kind: "docket",
    jurisdiction: reference.family.jurisdiction,
    value,
    ...(reference.family.jurisdiction === US_REPORTER_JURISDICTION &&
    printedValue !== value
      ? { printedValue }
      : {}),
    family: reference.family.formatted,
    selector: reference.selector,
  };
};

const ecliIntentOf = (
  text: string,
): Extract<DecisionIdentifierIntent, { kind: "ecli" }> | null => {
  // A sentence's full stop is not part of an ECLI, which never ends on one.
  const folded = trimDecisionReferenceEdges(
    foldDecisionIdentifierInput(text),
    ".",
  );
  if (ECLI_RE.test(folded)) {
    return { type: "identifier", kind: "ecli", value: folded };
  }
  return CJEU_SHORT_ECLI_RE.test(folded) || ECHR_SHORT_ECLI_RE.test(folded)
    ? { type: "identifier", kind: "ecli", value: `ECLI:${folded}` }
    : null;
};

/**
 * Words an entry may carry around one reference and still be read for it.
 * Past that the entry is prose, whatever docket it quotes.
 */
const EMBEDDED_ENTRY_MAX_TOKENS = 32;

/**
 * The longest reference a window of words is read as: a two-word prefix, a
 * docket spaced into five words, and a spaced tail.
 */
const EMBEDDED_WINDOW_MAX_TOKENS = 12;

type WindowIntent = Extract<
  DecisionIdentifierIntent,
  { kind: "docket" | "ecli" }
>;

type WindowReading = {
  readonly start: number;
  readonly end: number;
  /** What two readings share when they name the same case file or ECLI. */
  readonly familyKey: string;
  readonly selector: DecisionDocketSelector;
  readonly intent: WindowIntent;
};

/**
 * Whether a part numeral a window ends on is the reference's own, given the
 * word after the window. A window stops at a word boundary, so the word that
 * follows never reaches the tail grammar: `30 Cdo 1/2020 – v němž` reads as
 * part V and `… - i když` as part I. Inside running text a part is therefore
 * read only when the numeral closes on its dot and no lower-case word runs
 * on from it, or when it is the entry's last word.
 */
const partStandsAlone = (
  lastWord: string | undefined,
  nextWord: string | undefined,
): boolean =>
  nextWord === undefined ||
  (lastWord?.endsWith(".") === true && !/^\p{Ll}/u.test(nextWord));

type WindowOptions = {
  /** The entry's words; the window is `tokens[start, end)`. */
  readonly tokens: readonly string[];
  readonly start: number;
  readonly end: number;
  readonly grammar: DecisionDocketGrammar | null | undefined;
};

const readingOfWindow = ({
  end,
  grammar,
  start,
  tokens,
}: WindowOptions): WindowReading | null => {
  const window = tokens.slice(start, end).join(" ");
  const ecli = end - start === 1 ? ecliIntentOf(window) : null;
  if (ecli !== null) {
    return {
      start,
      end,
      familyKey: JSON.stringify(["ecli", ecli.value.toUpperCase()]),
      selector: { kind: "none" },
      intent: ecli,
    };
  }
  const read = readDecisionDocketReference(window, { grammar });
  if (read === null) {
    return null;
  }
  const docket =
    read.selector.kind === "part" &&
    !partStandsAlone(tokens[end - 1], tokens[end])
      ? { ...read, selector: { kind: "none" } as const }
      : read;
  return {
    start,
    end,
    familyKey: JSON.stringify([
      "docket",
      docket.family.jurisdiction,
      docket.family.canonical,
    ]),
    selector: docket.selector,
    intent: docketIntentOf(docket, window),
  };
};

/**
 * What a run of overlapping readings says: they are one stretch of the entry
 * read several ways, so they must name one file, and at most one selector
 * (`sp. zn. 6 Tdo 1/2021 - II` is read with and without its part, depending
 * on where a window stops). Null when they disagree.
 */
const readingOfRun = (run: readonly WindowReading[]): WindowReading | null => {
  const [first] = run;
  if (
    first === undefined ||
    run.some((reading) => reading.familyKey !== first.familyKey)
  ) {
    return null;
  }
  const selected = run.filter((reading) => reading.selector.kind !== "none");
  const selectors = new Set(
    selected.map((reading) => JSON.stringify(reading.selector)),
  );
  if (selectors.size > 1) {
    return null;
  }
  return selected.at(0) ?? first;
};

/**
 * The one reference an entry carries among other words, or null when it
 * carries none or several. Every window of consecutive words is read as a
 * whole entry. A reading inside a longer one is the longer one's own part (a
 * registry mark and number inside a senate's docket); readings that overlap
 * are one stretch of the entry, which names one reference only if they agree;
 * and the entry names a decision only when every stretch names the same one.
 * Choosing among two would search one of them silently.
 */
const identifierWithin = (
  text: string,
  grammar: DecisionDocketGrammar | null | undefined,
): WindowIntent | null => embeddedReadingOf(text, grammar)?.intent ?? null;

/** The entry's words before and after the stretch read as the reference. */
export type DecisionReferenceContext = {
  readonly before: string;
  readonly after: string;
};

type EmbeddedReading = {
  readonly intent: WindowIntent;
  readonly context: DecisionReferenceContext;
};

const embeddedReadingOf = (
  text: string,
  grammar: DecisionDocketGrammar | null | undefined,
): EmbeddedReading | null => {
  const tokens = foldDecisionIdentifierInput(text).split(" ");
  if (tokens.length < 2 || tokens.length > EMBEDDED_ENTRY_MAX_TOKENS) {
    return null;
  }
  const readings: WindowReading[] = [];
  for (let start = 0; start < tokens.length; start += 1) {
    const longest = Math.min(tokens.length, start + EMBEDDED_WINDOW_MAX_TOKENS);
    for (let end = start + 1; end <= longest; end += 1) {
      const window = tokens.slice(start, end).join(" ");
      // Try windows carrying a digit (CNJ and superior-court numbers write no
      // slash), a slash, or an ECLI prefix.
      if (
        !/\p{Nd}/u.test(window) &&
        !window.includes("/") &&
        !/ecli:|^eu:[ctf]:/iu.test(window)
      ) {
        continue;
      }
      const reading = readingOfWindow({ end, grammar, start, tokens });
      if (reading !== null) {
        readings.push(reading);
      }
    }
  }
  const outermost = readings
    .filter(
      (reading) =>
        !readings.some(
          (other) =>
            other !== reading &&
            other.start <= reading.start &&
            other.end >= reading.end &&
            other.end - other.start > reading.end - reading.start,
        ),
    )
    .toSorted((a, b) => a.start - b.start || a.end - b.end);
  const runs: WindowReading[][] = [];
  let runEnd = 0;
  for (const reading of outermost) {
    const run = runs.at(-1);
    if (run !== undefined && reading.start < runEnd) {
      run.push(reading);
    } else {
      runs.push([reading]);
    }
    runEnd = Math.max(runEnd, reading.end);
  }
  const stretches: WindowReading[] = [];
  for (const run of runs) {
    const stretch = readingOfRun(run);
    if (stretch === null) {
      return null;
    }
    stretches.push(stretch);
  }
  const distinct = new Set(
    stretches.map(({ familyKey, selector }) =>
      JSON.stringify([familyKey, selector]),
    ),
  );
  const [only] = stretches;
  if (distinct.size !== 1 || only === undefined) {
    return null;
  }
  const first = minOf(outermost.map(({ start }) => start));
  const outside = (index: number): boolean =>
    !outermost.some(({ start, end }) => start <= index && index < end);
  return {
    intent: only.intent,
    context: {
      before: tokens.slice(0, first).join(" "),
      after: tokens
        .filter((_, index) => index >= first && outside(index))
        .join(" "),
    },
  };
};

/**
 * The words an entry carries around the one reference it names: the court,
 * the kind of decision, the date. Empty when the entry was the reference
 * alone, and null when the entry names no reference or several. Words between
 * two readings of the one reference are read as coming after it. These words
 * are the citation's other constraints, so a reader of the reference must
 * read them too rather than drop them.
 */
export const decisionReferenceContext = (
  raw: string,
  { grammar, reporters }: ParseDecisionQueryOptions = {},
): DecisionReferenceContext | null => {
  const intent = parseDecisionQuery(raw, { grammar, reporters });
  if (intent.type !== "identifier") {
    return null;
  }
  if (isWholeEntryIdentifier(intent)) {
    return { before: "", after: "" };
  }
  return embeddedReadingOf(raw.trim(), grammar)?.context ?? null;
};

export const parseDecisionQuery = (
  raw: string,
  { grammar, reporters }: ParseDecisionQueryOptions = {},
): DecisionQueryIntent => {
  const text = raw.trim();
  if (text.length === 0) {
    return { type: "empty" };
  }
  const ecli = ecliIntentOf(text);
  if (ecli !== null) {
    return ecli;
  }
  // Before the docket fallback: only a whole entry the reporter grammar
  // settles on one reporter is claimed.
  const reporter =
    reporters?.canonicalCitation(foldDecisionIdentifierInput(text)) ?? null;
  if (reporter !== null) {
    return { type: "identifier", kind: "reporter", value: reporter };
  }
  const docket = readDecisionDocketReference(text, { grammar });
  if (docket !== null) {
    return docketIntentOf(docket, text);
  }
  const embedded = identifierWithin(text, grammar);
  if (embedded !== null) {
    if (
      embedded.kind === "docket" &&
      embedded.jurisdiction === US_REPORTER_JURISDICTION
    ) {
      const [printedKey, ...otherKeys] = normalizeUsDocketKeys(text);
      if (
        otherKeys.length === 0 &&
        printedKey !== undefined &&
        printedKey === normalizeUsDocketKeys(embedded.value, "reference").at(0)
      ) {
        return { ...embedded, printedValue: text, embeddedIn: text };
      }
    }
    return { ...embedded, embeddedIn: text };
  }
  // A whole entry that is a competition authority's decision number, which
  // no docket grammar reads, names that decision.
  if (
    (grammar === undefined || grammar?.jurisdiction === "POL") &&
    isPlUokikDecisionNumber(text)
  ) {
    return storedDecisionReferenceIntent(text);
  }
  return { type: "text", text };
};

/**
 * Whether the entry was a reference and nothing else, so it is matched as
 * written. An identifier found among other words leaves those words a text
 * search, read like any other.
 */
export const isWholeEntryIdentifier = (
  intent: DecisionQueryIntent,
): boolean => {
  if (intent.type !== "identifier") {
    return false;
  }
  switch (intent.kind) {
    case "docket":
    case "ecli":
      return intent.embeddedIn === undefined;
    case "neutral":
    case "reporter":
    case "reference":
      return true;
    default: {
      intent satisfies never;
      return panic(`Unhandled decision identifier: ${String(intent)}`);
    }
  }
};

/**
 * The text a search sends for an entry: the reference in its canonical
 * spelling when the entry was one, otherwise the entry as typed, so words
 * around an embedded reference still reach the text search.
 */
export const searchTextOfDecisionQuery = (
  intent: DecisionQueryIntent,
): string | undefined => {
  switch (intent.type) {
    case "empty":
      return undefined;
    case "text":
      return intent.text;
    case "identifier":
      return (
        ("embeddedIn" in intent ? intent.embeddedIn : undefined) ?? intent.value
      );
    default: {
      intent satisfies never;
      return panic(`Unhandled decision query intent: ${String(intent)}`);
    }
  }
};

/**
 * The case file a docket or ECLI spelling names, as publishers vary it: case,
 * spacing and dash style are theirs, not the docket's, and neither a sheet
 * number nor a part numeral changes the file. A docket is read by the grammar
 * that read the entry, so the entry and every stored spelling of it key
 * alike.
 */
const decisionIdentifierComparisonKey = (
  value: string,
  grammar: DecisionDocketGrammar | undefined,
): string =>
  readDecisionDocketReference(value, { grammar })?.family.canonical ??
  canonicalDecisionIdentifierKey(value);

/**
 * Every key a requested docket's file may be stored under: its own, then each
 * its grammar names as the same case or, where the reference leaves the court
 * open, as a case it can name (`equivalentDecisionDocketFamilies`), the keys
 * the lookup read its rows by.
 */
const decisionIdentifierComparisonKeys = (
  value: string,
  grammar: DecisionDocketGrammar | undefined,
): ReadonlySet<string> => {
  const family = readDecisionDocketReference(value, { grammar })?.family;
  return new Set(
    family === undefined || grammar === undefined
      ? [decisionIdentifierComparisonKey(value, grammar)]
      : equivalentDecisionDocketFamilies(family, grammar, "every_case").map(
          ({ canonical }) => canonical,
        ),
  );
};

/**
 * The identity of a structured citation: case, spacing and punctuation are
 * typography. The same folding the identifier column is written with.
 */
const structuredCitationKey = (value: string): string =>
  normalizeUnicode(value, "NFKC")
    .toLocaleLowerCase("und")
    .replace(/[\p{P}\p{Z}\s]+/gu, "");

/**
 * A stored reference as the exact filter compares it: its trailing year read
 * in either printed form (`caseNumberMatchKey`), as the lookup read its rows,
 * before punctuation is folded away with the slash the year follows.
 */
const storedReferenceMatchKey = (value: string): string =>
  structuredCitationKey(
    caseNumberMatchKey(
      normalizeUnicode(value, "NFKC")
        .toLocaleLowerCase("und")
        .replace(/[\p{Z}\s]+/gu, ""),
    ),
  );

type TypedReferenceKind = Extract<
  DecisionIdentifierKind,
  "neutral" | "reporter"
>;

type TypedReferenceComparison = {
  identifierType: string;
  key: (value: string) => string | null;
};

/**
 * How a typed reference is compared: only against identifiers stored under its
 * own type, each read by that type's canonicaliser. A reporter citation is
 * read through the jurisdiction's reporter grammar first, so a variant
 * abbreviation or a pin does not change it.
 */
const typedReferenceComparison = (
  kind: TypedReferenceKind,
  reporters: DecisionReporterGrammar | null | undefined,
): TypedReferenceComparison => {
  switch (kind) {
    case "neutral":
      return { identifierType: "neutral-citation", key: structuredCitationKey };
    case "reporter":
      return {
        identifierType: "reporter-citation",
        key: (value) =>
          reporters
            ? reporters.canonicalCitation(value)
            : structuredCitationKey(value),
      };
    default: {
      kind satisfies never;
      return panic(`Unhandled typed reference kind: ${String(kind)}`);
    }
  }
};

type ExactDecisionMatchesOptions = {
  /** The reporter grammar the entry was read under, as `parseDecisionQuery` took it. */
  readonly reporters?: DecisionReporterGrammar | null | undefined;
};

type DecisionHitIdentity = {
  caseNumber: string;
  caseNumberType?: string | undefined;
  country?: string | undefined;
  ecli: string | null;
  /** Every identifier the publisher supplied, parallel case numbers included. */
  identifiers?: readonly { type: string; value: string }[] | undefined;
  /** The reference as the court published it, sheet included, if recorded. */
  publishedCaseNumber?: string | null | undefined;
  /** The sheet the court published the decision on, if recorded. */
  sheetNumber?: string | null | undefined;
  /** The decision's kind, as its stated type reads; null for a type no kind is
   *  mapped for. */
  decisionTypeKind?: DecisionTypeKind | null | undefined;
  /**
   * The identity of each copy an alias retired into this decision, as the
   * copy stored it. A copy is this decision, so a reference it answers to
   * names this decision (`answeringIdentitiesOf`).
   */
  retiredCopies?: readonly DecisionCopyIdentity[] | undefined;
};

/**
 * What a retired copy answers to, as far as the reader holds it: a published
 * copy's columns (docket, ECLI, sheet) and identifier rows, or an unpublished
 * copy's identifier rows alone.
 */
export type DecisionCopyIdentity =
  | ({ readonly held: "published" } & Pick<
      DecisionHitIdentity,
      | "caseNumber"
      | "caseNumberType"
      | "ecli"
      | "identifiers"
      | "publishedCaseNumber"
      | "sheetNumber"
    >)
  | ({ readonly held: "identifier-rows" } & Pick<
      DecisionHitIdentity,
      "identifiers"
    >);

// parser-output-unchanged: [case-law-citations] Citation extraction reads only this module's sheet constants; retired-copy identities change hit matching, which it never calls.
/** A retired copy seen as the decision it was retired into. */
const asDecision = (
  hit: DecisionHitIdentity,
  copy: DecisionCopyIdentity,
): DecisionHitIdentity => {
  switch (copy.held) {
    case "published":
      return {
        ...hit,
        caseNumber: copy.caseNumber,
        caseNumberType: copy.caseNumberType,
        ecli: copy.ecli,
        identifiers: copy.identifiers,
        publishedCaseNumber: copy.publishedCaseNumber,
        sheetNumber: copy.sheetNumber,
        retiredCopies: undefined,
      };
    case "identifier-rows":
      // No column of the copy is held: its identifier rows stand beside the
      // decision's own columns, which add nothing the decision lacks.
      return {
        ...hit,
        identifiers: copy.identifiers,
        retiredCopies: undefined,
      };
    default: {
      copy satisfies never;
      return panic(`Unhandled copy identity: ${JSON.stringify(copy)}`);
    }
  }
};

/**
 * Every identity a decision answers to, each seen as the decision: its own,
 * then each retired copy's. The one place a copy's references and sheet
 * stand for the decision it was retired into: the match, the sheets a hit
 * carries and its stored docket all read them from here.
 */
const answeringIdentitiesOf = (
  hit: DecisionHitIdentity,
): DecisionHitIdentity[] => [
  hit,
  ...(hit.retiredCopies ?? []).map((copy) => asDecision(hit, copy)),
];

const hasCitablePrimary = (hit: DecisionHitIdentity) =>
  hit.caseNumberType === undefined
    ? !hit.identifiers?.some(
        ({ type, value }) =>
          value === hit.caseNumber && !isCitableDecisionIdentifier(type),
      )
    : isCitableDecisionIdentifier(hit.caseNumberType);

/**
 * The hits that answer to the reference: for a docket, every decision of its
 * case file (siblings, sheets and parts alike); for an ECLI, the decision
 * carrying it; for a stored reference, the decisions showing it. A docket, an
 * ECLI or a stored reference matches by case number, ECLI, or any other
 * identifier the publisher supplied (a second docket, a reporter citation). A
 * reporter or neutral citation matches only an identifier of its own type.
 *
 * Membership, not identity: several hits are a file's siblings or the same
 * reference at several courts, which `resolveDecisionIdentity` tells apart
 * from one decision. The caller never picks one of them.
 */
export const exactDecisionMatches = <THit extends DecisionHitIdentity>(
  identifier: DecisionIdentifierIntent,
  hits: readonly THit[],
  options: ExactDecisionMatchesOptions = {},
): THit[] => {
  const matches = identityMatcherOf(identifier, options);
  return hits.filter((hit) => answeringIdentitiesOf(hit).some(matches));
};

/** Whether one identity answers to the reference, built once per reference. */
const identityMatcherOf = (
  identifier: DecisionIdentifierIntent,
  { reporters }: ExactDecisionMatchesOptions,
): ((hit: DecisionHitIdentity) => boolean) => {
  switch (identifier.kind) {
    case "docket":
    case "ecli":
    case "reference": {
      // A docket is keyed by the grammar that read it, its year in either
      // printed form (`caseNumberMatchKey`), as the lookup read its rows; an
      // ECLI belongs to no docket grammar, so it is compared unscoped. A
      // stored reference is compared with its year read the same way and
      // case, spacing and punctuation folded, at least as loosely as every per-type key its lookup read
      // rows by, so a row the lookup found for an equivalent spelling is
      // never dropped here.
      const grammar =
        identifier.kind === "docket"
          ? DECISION_DOCKET_GRAMMARS[identifier.jurisdiction]
          : undefined;
      const keyOf = (value: string): string =>
        identifier.kind === "reference"
          ? storedReferenceMatchKey(value)
          : caseNumberMatchKey(decisionIdentifierComparisonKey(value, grammar));
      const wanted = new Set([keyOf(identifier.value)]);
      // The other spellings the docket's grammar names are that
      // jurisdiction's keys: another jurisdiction's row under one of them is
      // a different case.
      const equivalents =
        identifier.kind === "docket"
          ? {
              keys: new Set(
                [
                  ...decisionIdentifierComparisonKeys(
                    identifier.value,
                    grammar,
                  ),
                ].map(caseNumberMatchKey),
              ),
              country: identifier.jurisdiction,
            }
          : null;
      const wantedUs = new Set(
        normalizeUsDocketKeys(
          identifier.kind === "docket" ? identifier.family : identifier.value,
        ).map(storedReferenceMatchKey),
      );
      return (hit) => {
        const matchesUsDocket = (value: string) =>
          normalizeUsDocketKeys(value).some((key) =>
            wantedUs.has(storedReferenceMatchKey(key)),
          );
        const matches = (value: string) =>
          wanted.has(keyOf(value)) ||
          (equivalents !== null &&
            (hit.country === undefined ||
              hit.country === equivalents.country) &&
            equivalents.keys.has(keyOf(value))) ||
          (hit.country === US_REPORTER_JURISDICTION &&
            (identifier.kind === "reference" || identifier.kind === "docket") &&
            matchesUsDocket(value));
        return (
          (hasCitablePrimary(hit) && matches(hit.caseNumber)) ||
          (hit.ecli !== null && matches(hit.ecli)) ||
          hit.identifiers?.some(
            ({ type, value }) =>
              isCitableDecisionIdentifier(type) && matches(value),
          ) === true
        );
      };
    }
    case "neutral":
    case "reporter": {
      const { identifierType, key } = typedReferenceComparison(
        identifier.kind,
        reporters,
      );
      const wanted = key(identifier.value);
      return (hit) =>
        hit.identifiers?.some(
          ({ type, value }) =>
            wanted !== null && type === identifierType && key(value) === wanted,
        ) === true;
    }
    default: {
      identifier satisfies never;
      return panic(
        `Unhandled decision identifier: ${JSON.stringify(identifier)}`,
      );
    }
  }
};

/**
 * What a reference resolves to among the hits that answer to it.
 *
 * - `unique`: one decision is the one named. `basis` says by what: an
 *   identifier that names a decision outright (an ECLI, a reporter
 *   citation), the sheet or part the reference printed and exactly one
 *   candidate is known to carry, or a bare docket whose file the read holds
 *   whole and finds one decision in.
 * - `ambiguous`: the reference cannot tell its candidates apart. `several`
 *   is siblings in one file, or one number at several courts;
 *   `selector_unmatched` is a sheet or part that no candidate is known to
 *   carry, so the file's decisions come back rather than one of them, even
 *   when the file shows one; for a sheet, only those whose sheet is unknown,
 *   since one known under another sheet is not the decision named;
 *   `court_unnamed` is a number that leaves its court open (an EU number from
 *   1989 without its letter), whose candidates come back even when one is
 *   held, since it may be another court's case than the one meant.
 * - `incomplete_identifier`: a bare docket finding exactly one decision
 *   where stored dockets can still carry their sheet
 *   (`DECISION_DOCKETS_STORED_WITH_SHEETS`), so the file may hold members the
 *   read did not reach. It carries that one decision: several are
 *   `ambiguous`, never a bare request for a sheet.
 * - `none`: nothing answers to it, which includes a sheet where every
 *   candidate is known under another sheet.
 * - `other_kind_held`: the number is held, but only as a document the
 *   citation does not name: every decision held is of a kind cited only by
 *   name (`DECISION_KINDS_CITED_BY_NAME`: an Advocate General's opinion held
 *   without the judgment), or the citation names such a kind and none is
 *   held. It carries what is held, so a reader can say so and the caller can
 *   choose it by name; it is never the answer itself.
 *
 * Before any of this, a docket's file is narrowed to the kind it names. A
 * citation that states a kind (`StatedDecisionKind`) names the decisions of
 * that kind, or the court's own when the file holds none of it; one that
 * states none names the court's own decisions, never a kind cited only by
 * name. An ECLI names one document, so it is not narrowed.
 *
 * A docket, a court and a date together are still not a decision: two
 * decisions of one file can be issued on one day, so nothing here ever
 * prefers a candidate by its date or its court.
 */
// parser-output-unchanged: [case-law-citations] Citation extraction reads only this module's sheet constants; identity resolution and family-read basis changes are never called by extraction.
export const DECISION_IDENTITY_READ = {
  COMPLETE: "complete",
  TRUNCATED: "truncated",
  /** Every holder of the exact key was read; the rest of the file was cut. */
  FILE_TRUNCATED: "file_truncated",
} as const;
export type DecisionIdentityRead =
  (typeof DECISION_IDENTITY_READ)[keyof typeof DECISION_IDENTITY_READ];

export type DecisionIdentityResolution<THit> =
  | { readonly status: "none" }
  | {
      readonly status: "unique";
      readonly decision: THit;
      /** `kind`: the only one of the kind named, in a file holding others. */
      readonly basis: "identifier" | "selector" | "docket" | "kind";
    }
  | {
      readonly status: "ambiguous";
      readonly candidates: readonly THit[];
      readonly reason:
        "several" | "selector_unmatched" | "candidate_limit" | "court_unnamed";
    }
  | {
      readonly status: "incomplete_identifier";
      readonly decision: THit;
      readonly missing: readonly ["sheet"];
      /** `kind`: the only one of the kind named, in a file holding others. */
      readonly basis: "docket" | "kind";
    }
  | { readonly status: "other_kind_held"; readonly held: readonly THit[] };

/** A digit run as a number would read it, so `05` and `5` compare equal. */
const numeral = (digits: string): string => digits.replace(/^0+(?=\d)/u, "");

/**
 * What the segment after a file's numbers means in a court's ECLI scheme, for
 * the schemes where it is the sheet the document sits on in its file
 * (`ECLI:CZ:NSS:2010:3.AFS.41.2008.98` is sheet 98 of `3 Afs 41/2008`). Keyed
 * by the ECLI's own country and court codes. A scheme absent here appends
 * something else there (a decision's sequence number in its file, as the
 * general and constitutional courts do), which no printed sheet answers to.
 */
export const DECISION_ECLI_SHEET_SCHEMES: Readonly<Record<string, "sheet">> = {
  "CZ:NSS": "sheet",
};

/**
 * The sheet an ECLI names after the file's own numbers, or null. Read only
 * in a scheme declared to carry it (`DECISION_ECLI_SHEET_SCHEMES`), and only
 * where the ordinal's numbers end in the file's numbers followed by exactly
 * one more: an ECLI whose last number is the docket's own year carries no
 * sheet, and one of another file carries none of this one.
 */
export const ecliSheetOf = (
  ecli: string,
  familyCanonical: string,
): string | null => {
  const [, country, court] = ecli.toUpperCase().split(":");
  if (
    country === undefined ||
    court === undefined ||
    !Object.hasOwn(DECISION_ECLI_SHEET_SCHEMES, `${country}:${court}`)
  ) {
    return null;
  }
  const ordinal = ecli.split(":").slice(4).join(":");
  const segments = ordinal.split(".");
  const last = segments.at(-1);
  if (last === undefined || !/^\d+$/u.test(last)) {
    return null;
  }
  const familyNumbers = (familyCanonical.match(/\d+/gu) ?? []).map(numeral);
  const leadingNumbers = segments
    .slice(0, -1)
    .filter((segment) => /^\d+$/u.test(segment))
    .map(numeral);
  if (
    familyNumbers.length === 0 ||
    leadingNumbers.length < familyNumbers.length
  ) {
    return null;
  }
  const offset = leadingNumbers.length - familyNumbers.length;
  return familyNumbers.every(
    (number, index) => leadingNumbers[offset + index] === number,
  )
    ? numeral(last)
    : null;
};

const CASE_NUMBER_IDENTIFIER = "case-number";
const ECLI_IDENTIFIER = "ecli";

/**
 * How a sheet source's values are read: as a docket spelling of the file
 * (whose tail may be a sheet or a part), as an ECLI (whose scheme may end on
 * the sheet), or as a sheet the source stated beside a docket.
 */
export type DecisionSheetReading = "docket" | "ecli" | "stated";

/**
 * Every place a decision's sheet can be known from, and how each is read.
 * Which of these carries the sheet never changes which decision a lookup
 * (`resolveDecisionIdentity`) says a reference names. The citation
 * resolver's SQL maps this one list with a total map of its own, declaring
 * per source whether it reads it, so a source added here without a decision
 * on either side fails typecheck.
 *
 * - `case-number`: the stored docket, which keeps a sheet the row was
 *   written with (`DECISION_DOCKETS_STORED_WITH_SHEETS`).
 * - `published-case-number`: the reference as the court published it.
 * - `case-number-identifier`: a full file number a publisher supplied.
 * - `recorded-sheet`: the sheet the source's adapter split off and recorded
 *   in the decision's metadata, a sheet of the file it was split from only.
 * - `ecli`, `ecli-identifier`: an ECLI whose scheme ends on the sheet
 *   (`DECISION_ECLI_SHEET_SCHEMES`).
 */
export const DECISION_SHEET_SOURCES = [
  { source: "case-number", reading: "docket" },
  { source: "published-case-number", reading: "docket" },
  { source: "case-number-identifier", reading: "docket" },
  { source: "recorded-sheet", reading: "stated" },
  { source: "ecli", reading: "ecli" },
  { source: "ecli-identifier", reading: "ecli" },
] as const satisfies readonly {
  source: string;
  reading: DecisionSheetReading;
}[];

export type DecisionSheetSource =
  (typeof DECISION_SHEET_SOURCES)[number]["source"];

/** The longest sheet a source states on its own that is read as one. */
export const DECISION_STATED_SHEET_MAX_DIGITS = 8;

const identifierValuesOf = (hit: DecisionHitIdentity, type: string): string[] =>
  (hit.identifiers ?? [])
    .filter((identifier) => identifier.type === type)
    .map(({ value }) => value);

const HIT_SHEET_SOURCE_VALUES = {
  "case-number": (hit) => (hasCitablePrimary(hit) ? [hit.caseNumber] : []),
  "published-case-number": (hit) =>
    hit.publishedCaseNumber ? [hit.publishedCaseNumber] : [],
  "case-number-identifier": (hit) =>
    identifierValuesOf(hit, CASE_NUMBER_IDENTIFIER),
  "recorded-sheet": (hit) => (hit.sheetNumber ? [hit.sheetNumber] : []),
  ecli: (hit) => (hit.ecli === null ? [] : [hit.ecli]),
  "ecli-identifier": (hit) => identifierValuesOf(hit, ECLI_IDENTIFIER),
} as const satisfies Record<
  DecisionSheetSource,
  (hit: DecisionHitIdentity) => readonly string[]
>;

const STATED_SHEET_RE = new RegExp(
  String.raw`^\d{1,${String(DECISION_STATED_SHEET_MAX_DIGITS)}}$`,
  "u",
);

type SheetReadingContext = {
  familyCanonical: string;
  grammar: DecisionDocketGrammar;
};

/** A docket spelling as a reference within the file, or null for another. */
const fileReferenceOf = (
  docket: string,
  { familyCanonical, grammar }: SheetReadingContext,
): DecisionDocketReference | null => {
  const reference = readDecisionDocketReference(docket, { grammar });
  return reference !== null &&
    caseNumberKeysMatch(reference.family.canonical, familyCanonical)
    ? reference
    : null;
};

const SHEET_READINGS = {
  docket: (value, context) =>
    fileReferenceOf(value, context)?.selector ?? { kind: "none" },
  ecli: (value, { familyCanonical }) => {
    const sheet = ecliSheetOf(value, familyCanonical);
    return sheet === null ? { kind: "none" } : { kind: "sheet", value: sheet };
  },
  // Ingestion splits the recorded sheet off the reference as the court
  // published it and stores the docket that remains (`splitCaseReference`),
  // so it is a sheet of the stored docket's file only: a hit reached through
  // a parallel file number does not carry it here. The remainder is read
  // rather than the published reference, whose sheet the grammar may not
  // take (more than four digits) though the split did.
  stated: (value, context, { caseNumber }) => {
    const stated = value.trim();
    return STATED_SHEET_RE.test(stated) &&
      fileReferenceOf(caseNumber, context) !== null
      ? { kind: "sheet", value: numeral(stated) }
      : { kind: "none" };
  },
} as const satisfies Record<
  DecisionSheetReading,
  (
    value: string,
    context: SheetReadingContext,
    hit: DecisionHitIdentity,
  ) => DecisionDocketSelector
>;

type CarriedSelectors = { sheets: Set<string>; parts: Set<string> };

/**
 * Every selector a hit is known to carry within the file, read from each of
 * `DECISION_SHEET_SOURCES` in `sources` (all of them when absent). A docket
 * spelling of another file carries none of this one's.
 */
const selectorsOfHit = (
  hit: DecisionHitIdentity,
  context: SheetReadingContext,
  sources: ReadonlySet<DecisionSheetSource> | undefined,
): CarriedSelectors => {
  const sheets = new Set<string>();
  const parts = new Set<string>();
  for (const { source, reading } of DECISION_SHEET_SOURCES) {
    if (sources !== undefined && !sources.has(source)) {
      continue;
    }
    for (const identity of answeringIdentitiesOf(hit)) {
      for (const value of HIT_SHEET_SOURCE_VALUES[source](identity)) {
        const selector = SHEET_READINGS[reading](value, context, identity);
        switch (selector.kind) {
          case "none":
            break;
          case "sheet":
            sheets.add(selector.value);
            break;
          case "part":
            parts.add(selector.value);
            break;
          default: {
            selector satisfies never;
            return panic(`Unhandled docket selector: ${String(selector)}`);
          }
        }
      }
    }
  }
  return { sheets, parts };
};

const resolvedAmong = <THit>(
  matches: readonly THit[],
  basis: "identifier" | "selector" | "docket" | "kind",
): DecisionIdentityResolution<THit> => {
  const [only, ...rest] = matches;
  if (only === undefined) {
    return { status: "none" };
  }
  return rest.length === 0
    ? { status: "unique", decision: only, basis }
    : { status: "ambiguous", candidates: matches, reason: "several" };
};

/**
 * Resolve a reference to the decision it names among the hits, or to the
 * candidates the reader has to choose between. A bare docket names its whole
 * file; a sheet or part narrows it to the decision known to carry that
 * selector, and to nothing arbitrary when none is.
 */
type ResolveDecisionIdentityOptions = ExactDecisionMatchesOptions & {
  /** Whether the lookup reached every holder of the exact stored identifier key. */
  readonly exactIdentityRead?: DecisionIdentityRead | undefined;
  /**
   * The sheet sources a selector is read from; every one when absent. A
   * reader that adjudicates sheets from only some of them (the citation
   * resolver's SQL) is held to the answer a lookup gives over the same ones.
   */
  readonly sheetSources?: ReadonlySet<DecisionSheetSource> | undefined;
  /** The kind the citation states, read by `statedDecisionKindBefore`. */
  readonly statedKind?: StatedDecisionKind | null | undefined;
};

/**
 * A docket's file narrowed to the kind its citation names: the stated kind,
 * or, with none stated, the court's own decisions (every kind but those
 * cited only by name); a decision of unrecorded kind is kept either way.
 *
 * A stated kind the file does not hold falls back to the court's own
 * decisions. A court numbers its decisions by case, so a judgment cited
 * under a number that holds only an order is as often the author's word for
 * that order as another decision of the case; the stated date, not the kind
 * word, tells the two apart. A kind cited only by name is never such a slip:
 * citing it, or citing the court's decision where only it is held, names a
 * document the file does not hold. `held` is the file then.
 */
const familyOfNamedKind = <THit extends DecisionHitIdentity>(
  identifier: DecisionIdentifierIntent,
  family: readonly THit[],
  statedKind: StatedDecisionKind | null | undefined,
): { family: readonly THit[] } | { held: readonly THit[] } => {
  if (identifier.kind !== "docket" || family.length === 0) {
    return { family };
  }
  const citedByName: readonly DecisionTypeKind[] =
    DECISION_KINDS_CITED_BY_NAME[identifier.jurisdiction];
  // A decision of unrecorded kind may be of any kind, so neither a stated
  // kind nor a kind cited only by name rules it out.
  const ofKind = (keep: (kind: DecisionTypeKind) => boolean) =>
    family.filter(({ decisionTypeKind }) => {
      const named = namedDecisionTypeKind(decisionTypeKind);
      return named === null || keep(named);
    });
  const courtOwn = ofKind((kind) => !citedByName.includes(kind));
  const named =
    statedKind === null || statedKind === undefined
      ? courtOwn
      : ofKind((kind) => kind === statedKind);
  if (named.length > 0) {
    return { family: named };
  }
  return statedKind === null ||
    statedKind === undefined ||
    citedByName.includes(statedKind) ||
    courtOwn.length === 0
    ? { held: family }
    : { family: courtOwn };
};

export const resolveDecisionIdentity = <THit extends DecisionHitIdentity>(
  identifier: DecisionIdentifierIntent,
  hits: readonly THit[],
  options: ResolveDecisionIdentityOptions = {},
): DecisionIdentityResolution<THit> => {
  const read = exactDecisionMatches(identifier, hits, options);
  const narrowed = familyOfNamedKind(identifier, read, options.statedKind);
  // A bare docket names its whole file, so a file read cut past the exact
  // holders is as cut for it as a cut exact read.
  const fileCut =
    options.exactIdentityRead === DECISION_IDENTITY_READ.FILE_TRUNCATED &&
    identifier.kind === "docket" &&
    identifier.selector.kind === "none";
  if (
    options.exactIdentityRead === DECISION_IDENTITY_READ.TRUNCATED ||
    fileCut
  ) {
    // A cut read cannot tell what else the file holds, so it offers what it
    // read of the kind named, or all of it when none was that kind.
    return {
      status: "ambiguous",
      candidates: "family" in narrowed ? narrowed.family : read,
      reason: "candidate_limit",
    };
  }
  if ("held" in narrowed) {
    return { status: "other_kind_held", held: narrowed.held };
  }
  const { family } = narrowed;
  if (identifier.kind !== "docket") {
    return resolvedAmong(family, "identifier");
  }
  const { selector } = identifier;
  if (family.length === 0) {
    return { status: "none" };
  }
  // The kind named set other decisions of the file aside: the one left is
  // the only one of that kind, not the only one held.
  const fileBasis = family.length < read.length ? "kind" : undefined;
  if (selector.kind === "none") {
    // A number that leaves its court open names a case at each court: the
    // one held may be another court's case than the one meant, so even a
    // lone candidate is offered, never chosen.
    const familyGrammar = DECISION_DOCKET_GRAMMARS[identifier.jurisdiction];
    const requested = readDecisionDocketReference(identifier.family, {
      grammar: familyGrammar,
    });
    if (
      requested !== null &&
      decisionDocketLeavesCourtOpen(requested.family, familyGrammar)
    ) {
      return {
        status: "ambiguous",
        candidates: family,
        reason: "court_unnamed",
      };
    }
    const [only, ...rest] = family;
    if (
      only !== undefined &&
      rest.length === 0 &&
      options.exactIdentityRead === DECISION_IDENTITY_READ.COMPLETE &&
      answeringIdentitiesOf(only).some(
        ({ identifiers }) =>
          identifiers?.some(({ type, value }) => {
            if (type !== DECISION_IDENTIFIER_TYPES.CASE_NUMBER) {
              return false;
            }
            const stored = readDecisionDocketReference(value, {
              grammar: DECISION_DOCKET_GRAMMARS[identifier.jurisdiction],
            });
            return (
              stored?.selector.kind === "none" &&
              decisionIdentifierComparisonKeys(
                identifier.family,
                DECISION_DOCKET_GRAMMARS[identifier.jurisdiction],
              ).has(stored.family.canonical)
            );
          }) === true,
      )
    ) {
      return {
        status: "unique",
        decision: only,
        basis: fileBasis ?? "identifier",
      };
    }
    // Where a sibling can be stored under its sheet, the read may not have
    // reached it: one decision found is not one decision in the file.
    if (
      only !== undefined &&
      rest.length === 0 &&
      DECISION_DOCKETS_STORED_WITH_SHEETS[identifier.jurisdiction]
    ) {
      return {
        status: "incomplete_identifier",
        decision: only,
        missing: ["sheet"],
        basis: fileBasis ?? "docket",
      };
    }
    return resolvedAmong(family, fileBasis ?? "docket");
  }
  const grammar = DECISION_DOCKET_GRAMMARS[identifier.jurisdiction];
  const familyCanonical = decisionIdentifierComparisonKey(
    identifier.family,
    grammar,
  );
  const known = family.map((hit) => {
    const { parts, sheets } = selectorsOfHit(
      hit,
      { familyCanonical, grammar },
      options.sheetSources,
    );
    return { hit, carried: selector.kind === "sheet" ? sheets : parts };
  });
  const selected = known
    .filter(({ carried }) => carried.has(selector.value))
    .map(({ hit }) => hit);
  if (selected.length > 0) {
    return resolvedAmong(selected, "selector");
  }
  // Nothing known to carry what the reference printed: the file comes back,
  // even when it shows one decision, which may be a sibling of the one named.
  // A sibling known under another sheet is not it, whichever source states
  // that sheet; the read never reaches a row stored under another sheet, so
  // counting the others in would let storage decide the answer. Where every
  // candidate is known under another sheet nothing answers (`none`), as when
  // the read reaches no row at all. A part selector keeps the whole file.
  const open =
    selector.kind === "sheet"
      ? known.filter(({ carried }) => carried.size === 0).map(({ hit }) => hit)
      : family;
  if (open.length === 0) {
    return { status: "none" };
  }
  return {
    status: "ambiguous",
    candidates: open,
    reason: "selector_unmatched",
  };
};

// parser-output-unchanged: [case-law-citations] only the resolver and the citation check call decisionIdentityAnswer; extraction reads neither it nor the match list.
/**
 * How far an identifier settles the one decision it was answered with.
 * `exact`: it names that decision. `only_held`: it names a case, and this is
 * the one decision of it stored here. `only_of_kind`: it names a case holding
 * others, and this is the one of the kind named. `sheet_unchecked`: the sheet
 * it prints is not recorded for the decision.
 */
export const DECISION_IDENTITY_MATCHES = [
  "exact",
  "only_held",
  "only_of_kind",
  "sheet_unchecked",
] as const;
export type DecisionIdentityMatch = (typeof DECISION_IDENTITY_MATCHES)[number];

/**
 * What a reader is answered from a resolution: the decision, the candidates
 * to choose between, or nothing. Every surface that answers one reference
 * (the resolver, the citation check) reads its resolution through this, so
 * none of them guesses where another offers a choice.
 */
export type DecisionIdentityAnswer<THit> =
  | {
      readonly type: "decision";
      readonly decision: THit;
      readonly match: DecisionIdentityMatch;
    }
  | {
      readonly type: "candidates";
      readonly candidates: readonly THit[];
      readonly reason: Extract<
        DecisionIdentityResolution<THit>,
        { status: "ambiguous" }
      >["reason"];
    }
  /** `read`: a truncated lookup stopped before it read every holder. */
  | { readonly type: "none"; readonly read: DecisionIdentityRead }
  | { readonly type: "other_kind"; readonly held: readonly THit[] };

/**
 * The answer a resolution gives a reader.
 *
 * - One decision (`unique`) is it. So is the one decision a bare docket's
 *   file was found to hold (`incomplete_identifier`): asking for a sheet the
 *   reader does not have only hides it.
 * - An ambiguous answer admits its lone candidate in two cases. A printed
 *   sheet no stored decision is known to carry: one decision in the file is
 *   the one asked for (a part leaves the file open, so a lone candidate may
 *   be a sibling under another part). A number that leaves its court open,
 *   read with the court the reader named: the court is no longer open.
 * - A printed sheet or part no stored decision carries, with no lone
 *   candidate admitted, is answered by nothing.
 * - Every other ambiguity, a number that leaves its court open among them,
 *   offers its candidates, even one, and never picks among them.
 * - A number held only as another kind than the one named answers with what
 *   is held (`other_kind`), never as the decision: an Advocate General's
 *   opinion is not the judgment a bare number cites.
 */
export const decisionIdentityAnswer = <THit>(
  resolution: DecisionIdentityResolution<THit>,
  {
    constrained,
    identifier,
  }: {
    /** Whether the reader named the court the number leaves open. */
    constrained: boolean;
    identifier: DecisionIdentifierIntent;
  },
): DecisionIdentityAnswer<THit> => {
  const selector =
    identifier.kind === "docket" ? identifier.selector.kind : undefined;
  // A docket without a sheet or part numbers a case, not one decision.
  const match = selector === "none" ? "only_held" : "exact";
  switch (resolution.status) {
    case "none":
      return { type: "none", read: DECISION_IDENTITY_READ.COMPLETE };
    case "other_kind_held":
      return { type: "other_kind", held: resolution.held };
    case "unique":
    case "incomplete_identifier":
      return {
        type: "decision",
        decision: resolution.decision,
        match: resolution.basis === "kind" ? "only_of_kind" : match,
      };
    case "ambiguous": {
      const [only, ...rest] = resolution.candidates;
      // A read cut before any of it matched offers nothing to choose.
      if (only === undefined) {
        return {
          type: "none",
          read:
            resolution.reason === "candidate_limit"
              ? DECISION_IDENTITY_READ.TRUNCATED
              : DECISION_IDENTITY_READ.COMPLETE,
        };
      }
      if (rest.length === 0) {
        if (
          resolution.reason === "selector_unmatched" &&
          selector === "sheet"
        ) {
          return { type: "decision", decision: only, match: "sheet_unchecked" };
        }
        if (resolution.reason === "court_unnamed" && constrained) {
          return { type: "decision", decision: only, match };
        }
      }
      return resolution.reason === "selector_unmatched"
        ? { type: "none", read: DECISION_IDENTITY_READ.COMPLETE }
        : {
            type: "candidates",
            candidates: resolution.candidates,
            reason: resolution.reason,
          };
    }
    default:
      resolution satisfies never;
      return panic("Unhandled decision identity resolution");
  }
};

/**
 * What a hit's own records say about the selector a docket printed: it
 * carries it, records nothing for the file, or records only other sheets or
 * parts (a contradiction). A reference without a selector, or one that is not
 * a docket, constrains nothing here.
 */
export const docketSelectorAgreement = (
  identifier: DecisionIdentifierIntent,
  hit: DecisionHitIdentity,
): "agrees" | "unrecorded" | "contradicts" => {
  if (identifier.kind !== "docket" || identifier.selector.kind === "none") {
    return "agrees";
  }
  const { selector } = identifier;
  const grammar = DECISION_DOCKET_GRAMMARS[identifier.jurisdiction];
  const familyCanonical = decisionIdentifierComparisonKey(
    identifier.family,
    grammar,
  );
  const { sheets, parts } = selectorsOfHit(
    hit,
    { familyCanonical, grammar },
    undefined,
  );
  const carried = selector.kind === "sheet" ? sheets : parts;
  if (carried.has(selector.value)) {
    return "agrees";
  }
  return carried.size === 0 ? "unrecorded" : "contradicts";
};

/**
 * The hits an entry names, for a list that shows them first: the decision it
 * resolves to, or every candidate it leaves open. Nothing for an entry that
 * is not an identifier.
 */
export const namedDecisionsOf = <THit extends DecisionHitIdentity>(
  intent: DecisionQueryIntent,
  hits: readonly THit[],
  options: ExactDecisionMatchesOptions = {},
): readonly THit[] => {
  if (intent.type !== "identifier") {
    return [];
  }
  const resolution = resolveDecisionIdentity(intent, hits, options);
  switch (resolution.status) {
    // A decision of another kind is held, not named: it stays among the
    // hits without being listed first.
    case "none":
    case "other_kind_held":
      return [];
    case "unique":
    case "incomplete_identifier":
      return [resolution.decision];
    case "ambiguous":
      return resolution.candidates;
    default: {
      resolution satisfies never;
      return panic(`Unhandled identity resolution: ${String(resolution)}`);
    }
  }
};
