import { panic } from "better-result";
import { and, count, eq, inArray, isNull, max, ne, or, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { PUBLIC_LEGISLATION_COUNTRIES } from "@stll/api-contract/legislation-publication";
import { legalDayTimeZone } from "@stll/api-contract/public-country-legal-day";
import { statuteGazetteEliCollection } from "@stll/api-contract/statute-gazette";
import { readStatuteQueryScope } from "@stll/api-contract/statute-query-capability";
import type { StatuteQueryCountry } from "@stll/api-contract/statute-query-capability";
import {
  parseStatuteQuery,
  readStatuteQueryReferences,
  type StatuteQueryReference,
} from "@stll/api-contract/statute-query-intent";
import {
  splitStatuteTitleCitation,
  statesStatuteCitation,
  statuteTitleCitationMentionRegex,
} from "@stll/api-contract/statute-route";
import { nameBeforeAmendingClause } from "@stll/legal-atlas/act-titles";
import { provisionCitationProfileFor } from "@stll/legal-atlas/provision-citation-profiles";
import {
  nominativeTitle,
  resolveActCitation,
} from "@stll/legal-atlas/provision-citation-resolve";
import { normalizeUnicode } from "@stll/text-normalize";
import { todayFor } from "@stll/time";

// parser-output-unchanged: list operations retain element order, numeric bounds and predicate ordering.
// parser-output-unchanged: names derive from stored titles and kinds; no parse reads them
import { allOf, anyOf } from "@/api/db/predicates";
import {
  LEGISLATION_WORK_NAME_KEY_MAX_CHARS,
  legislationDocuments,
  legislationWorkNames,
} from "@/api/db/schema";
import type { LegislationWorkNameDerivation } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { readBounded } from "@/api/lib/db/read-bounded";
import { actNumberCondition } from "@/api/lib/legal-search/legislation-act-number";
import {
  publishedLegislationCountryFor,
  redistributableLegislationVersionFor,
} from "@/api/lib/legal-search/legislation-redistribution";
import type { LegislationReadTransaction } from "@/api/lib/legislation-public-read-db";

/**
 * The names a stored legislation title states, and how a query is matched
 * against them.
 *
 * Everything here is read off stored titles: the publisher's title itself,
 * the parts of it that are the act's own name, and the names other stored
 * titles give an act where they cite it. No list of names, abbreviations or
 * word forms is kept anywhere, so a jurisdiction is covered by the titles it
 * stores and nothing else.
 *
 * What a title does not state is not matched: an abbreviation, a long
 * official name shortened in speech. Inflection is read from the
 * jurisdiction's citation profile at query time: the head a short title
 * opens with (`zákona o …` for `zákon o …`), and a query that is wholly one
 * of the profile's declined short titles (`občanského zákoníku`), which
 * names that act by identity. A later deriver can
 * add such names as rows of its own `derivation` (with its provenance), and
 * the lookup below reads them unchanged; this module derives only what the
 * text itself says.
 */

/** Word tokens: letters, marks and digits, anything else separates. */
const WORD_TOKEN = /[\p{L}\p{M}\p{N}]+/gu;
const DIGITS_ONLY = /^\p{N}+$/u;
const LETTERS_ONLY = /^\p{L}[\p{L}\p{M}]*$/u;
const PARENTHETICAL = /\(([^()]+)\)/gu;
const FIRST_CLAUSE_END = /[,;]/u;
const CLOSING_PARENTHETICAL = /\(([^()]+)\)\s*$/u;
/** A title that states its subject and leaves the kind of act unsaid. */
const TITLE_COMPLEMENT = /^o\s/iu;

/**
 * How a name and a query are compared: case-folded word tokens, joined by one
 * space. Diacritics are kept (they tell words apart), punctuation is not.
 * Null for text with no word, for a bare number (a year or a paragraph is not
 * an act's name), and for a key too long to index.
 */
export const legislationNameMatchKey = (text: string): string | null => {
  const tokens = Array.from(
    normalizeUnicode(text, "NFC").toLowerCase().matchAll(WORD_TOKEN),
    (match) => match[0],
  );
  // A bare number, or no word at all, names no act.
  if (tokens.every((token) => DIGITS_ONLY.test(token))) {
    return null;
  }
  const key = tokens.join(" ");
  return key.length > LEGISLATION_WORK_NAME_KEY_MAX_CHARS ? null : key;
};

/** One row of `legislation_work_names`, before it is stored. */
export type LegislationWorkNameForm =
  | {
      origin: "official";
      officialTitle: string;
      matchKey: string | null;
    }
  | {
      origin: "derived";
      derivation: Exclude<
        LegislationWorkNameDerivation,
        "derived_from_citation"
      >;
      derivedName: string;
      matchKey: string;
    }
  | {
      origin: "derived";
      derivation: "derived_from_citation";
      derivedName: string;
      matchKey: string;
      citedKey: string;
    };

const parentheticalsOf = (text: string): string[] =>
  [...text.matchAll(PARENTHETICAL)].flatMap((match) => {
    const inner = match[1]?.trim();
    return inner === undefined || inner === "" ? [] : [inner];
  });

/**
 * The parentheses a title's own name holds. One that follows or states a
 * citation belongs to the cited act (`kterým se mění zákon č. 90/2012 Sb.
 * (zákon o obchodních korporacích)`).
 */
const ownParentheticalsOf = (text: string): string[] =>
  [...text.matchAll(PARENTHETICAL)].flatMap((match) => {
    const inner = match[1]?.trim();
    const through = text.slice(0, match.index + match[0].length);
    return inner === undefined || inner === "" || statesStatuteCitation(through)
      ? []
      : [inner];
  });

/**
 * The word a citing title writes right before a citation (`zákona č.
 * 89/2012 Sb.` → `zákona`), skipping abbreviations that end in a full stop.
 * Null when that word is not plain letters.
 */
const headWordBefore = (text: string): string | null => {
  const words = text.trim().split(/\s+/u);
  for (let index = words.length - 1; index >= 0; index -= 1) {
    const word = words[index];
    if (word === undefined || word === "") {
      return null;
    }
    if (word.endsWith(".")) {
      continue;
    }
    return LETTERS_ONLY.test(word) ? word : null;
  }
  return null;
};

const formIdentity = (form: LegislationWorkNameForm): string =>
  JSON.stringify([
    form.origin === "official" ? null : form.derivation,
    form.origin === "derived" && form.derivation === "derived_from_citation"
      ? form.citedKey
      : null,
    form.matchKey,
  ]);

/** What a title's names are read against besides the title itself. */
export type LegislationWorkNaming = {
  country: string;
  /** The kind the publisher states (`zákon`), which a bare `o …` title omits. */
  documentType: string | null;
};

/**
 * Every name one stored title states, the official title first.
 *
 * - the title as stored, as the `official` form;
 * - its own name: the rest after the citation it opens with, up to the first
 *   comma or semicolon (a later clause is typically another act's name), and
 *   every parenthesis in it;
 * - that name before a clause that only amends other acts, as courts print it;
 * - each of those opening `o …` with the kind the publisher states in front of
 *   it, the form a citing sentence declines (`zákon o advokacii`), in the
 *   profile's vocabulary of heads;
 * - the short title closing a title that cites no other act, even past a comma
 *   (`o soudech, soudcích … (zákon o soudech a soudcích)`);
 * - the citation it opens with, which is how other titles refer to it;
 * - for every citation of another act the title makes, the name written after
 *   it, that name with the word before the citation, and every parenthesis
 *   in it, each keyed to the cited citation rather than to a work.
 */
type OwnNameOptions = LegislationWorkNaming & {
  rest: string;
  ownName: string;
};

/**
 * The names a title states for itself beyond its name as written: that name
 * before an amending clause, and either of them with the kind the publisher
 * states in front. A name cut at a comma is the start of a longer one (`o
 * soudech, soudcích …`), and with a head it would read as a short title.
 */
const statedOwnNames = ({
  rest,
  ownName,
  country,
  documentType,
}: OwnNameOptions): string[] => {
  const profile = provisionCitationProfileFor(country.toUpperCase());
  if (profile === null) {
    return [];
  }
  const shortened = nameBeforeAmendingClause(ownName, profile.amendingClause);
  const stated = documentType?.trim().toLowerCase() ?? "";
  const kind = profile.titleHeads.find(
    ({ nominative }) => nominative === stated,
  )?.nominative;
  // An amending clause ends the name, so a comma past it cuts nothing short.
  const wholeName = !FIRST_CLAUSE_END.test(rest.replace(PARENTHETICAL, ""));
  const headed =
    kind === undefined
      ? []
      : [wholeName ? ownName : null, shortened].flatMap((name) =>
          name !== null && TITLE_COMPLEMENT.test(name)
            ? [`${kind} ${name}`]
            : [],
        );
  return [...(shortened === null ? [] : [shortened]), ...headed];
};

export const legislationWorkNameForms = (
  title: string,
  naming: LegislationWorkNaming,
): LegislationWorkNameForm[] => {
  const forms: LegislationWorkNameForm[] = [
    {
      origin: "official",
      officialTitle: title,
      matchKey: legislationNameMatchKey(title),
    },
  ];
  const derive = (
    derivation: Exclude<LegislationWorkNameDerivation, "derived_from_citation">,
    name: string,
  ) => {
    const matchKey = legislationNameMatchKey(name);
    if (matchKey !== null) {
      forms.push({
        origin: "derived",
        derivation,
        derivedName: name,
        matchKey,
      });
    }
  };
  const deriveFromCitation = (name: string, citedKey: string) => {
    const matchKey = legislationNameMatchKey(name);
    if (matchKey !== null) {
      forms.push({
        origin: "derived",
        derivation: "derived_from_citation",
        derivedName: name,
        matchKey,
        citedKey,
      });
    }
  };

  const { citation, rest } = splitStatuteTitleCitation(title);
  const ownName = rest.split(FIRST_CLAUSE_END, 1)[0]?.trim() ?? "";
  if (ownName !== "") {
    derive("derived_title_segment", ownName);
    for (const inner of ownParentheticalsOf(ownName)) {
      derive("derived_parenthetical", inner);
    }
    for (const name of statedOwnNames({ ...naming, rest, ownName })) {
      derive("derived_title_segment", name);
    }
  }
  const ownCitationKey =
    citation === null ? null : legislationNameMatchKey(citation);
  const closing = CLOSING_PARENTHETICAL.exec(rest)?.[1]?.trim();
  if (closing !== undefined && !statesStatuteCitation(rest)) {
    derive("derived_parenthetical", closing);
  }
  if (citation !== null) {
    derive("derived_title_citation", citation);
  }

  for (const mention of title.matchAll(statuteTitleCitationMentionRegex())) {
    const citedKey = legislationNameMatchKey(mention[1] ?? "");
    const name = mention[2]?.trim() ?? "";
    // The citation a title opens with is its own, not a citation of another act.
    if (citedKey === null || citedKey === ownCitationKey || name === "") {
      continue;
    }
    deriveFromCitation(name, citedKey);
    const head = headWordBefore(title.slice(0, mention.index));
    if (head !== null) {
      deriveFromCitation(`${head} ${name}`, citedKey);
    }
    for (const inner of parentheticalsOf(name)) {
      deriveFromCitation(inner, citedKey);
    }
  }

  const officialKey = legislationNameMatchKey(title);
  const seen = new Set<string>();
  return forms.filter((form) => {
    const identity = formIdentity(form);
    // A title that is its own name adds no derived form beside the official one.
    const repeatsOfficial =
      form.origin === "derived" &&
      form.derivation === "derived_title_segment" &&
      form.matchKey === officialKey;
    if (seen.has(identity) || repeatsOfficial) {
      return false;
    }
    seen.add(identity);
    return true;
  });
};

/** A stored version whose title the names are read from. */
export type LegislationWorkNameSubject = {
  id: SafeId<"legislationDocument">;
  country: string;
  title: string;
  documentType: string | null;
};

type StoredWorkNameRow = {
  id: SafeId<"legislationWorkName">;
  documentId: SafeId<"legislationDocument">;
  country: string;
  officialTitle: string | null;
  derivedName: string | null;
  derivation: LegislationWorkNameDerivation | null;
  citedKey: string | null;
  matchKey: string | null;
};

type WorkNameInsert = typeof legislationWorkNames.$inferInsert;

const rowOfForm = (
  subject: LegislationWorkNameSubject,
  form: LegislationWorkNameForm,
): WorkNameInsert =>
  form.origin === "official"
    ? {
        documentId: subject.id,
        country: subject.country,
        officialTitle: form.officialTitle,
        derivedName: null,
        derivation: null,
        citedKey: null,
        matchKey: form.matchKey,
      }
    : {
        documentId: subject.id,
        country: subject.country,
        officialTitle: null,
        derivedName: form.derivedName,
        derivation: form.derivation,
        citedKey:
          form.derivation === "derived_from_citation" ? form.citedKey : null,
        matchKey: form.matchKey,
      };

const rowIdentity = (row: {
  documentId: string;
  country: string;
  officialTitle?: string | null | undefined;
  derivedName?: string | null | undefined;
  derivation?: string | null | undefined;
  citedKey?: string | null | undefined;
  matchKey?: string | null | undefined;
}): string =>
  JSON.stringify([
    row.documentId,
    row.country,
    row.officialTitle ?? null,
    row.derivedName ?? null,
    row.derivation ?? null,
    row.citedKey ?? null,
    row.matchKey ?? null,
  ]);

/** What bringing some versions' names up to their titles would change. */
export type LegislationWorkNamePlan = {
  inserts: WorkNameInsert[];
  deleteIds: SafeId<"legislationWorkName">[];
  /** Versions whose stored names differ from what their titles state. */
  changedDocumentIds: SafeId<"legislationDocument">[];
};

/**
 * The difference between the names stored for `subjects` and the names their
 * titles state. Pure: a dry run reports it, a write applies it, and applying
 * it twice changes nothing the second time.
 */
export const planLegislationWorkNames = (
  subjects: readonly LegislationWorkNameSubject[],
  stored: readonly StoredWorkNameRow[],
): LegislationWorkNamePlan => {
  const storedByIdentity = new Map(
    stored.map((row) => [rowIdentity(row), row]),
  );
  const desired = subjects.flatMap((subject) =>
    legislationWorkNameForms(subject.title, subject).map((form) =>
      rowOfForm(subject, form),
    ),
  );
  const desiredIdentities = new Set(desired.map((row) => rowIdentity(row)));
  const inserts = desired.filter(
    (row) => !storedByIdentity.has(rowIdentity(row)),
  );
  const deletes = stored.filter(
    (row) => !desiredIdentities.has(rowIdentity(row)),
  );
  const changed = new Set<SafeId<"legislationDocument">>([
    ...inserts.map((row) => row.documentId),
    ...deletes.map((row) => row.documentId),
  ]);
  return {
    inserts,
    deleteIds: deletes.map((row) => row.id),
    changedDocumentIds: [...changed],
  };
};

type WorkNameReadTransaction = Pick<Transaction, "select">;
type WorkNameWriteTransaction = Pick<
  Transaction,
  "select" | "insert" | "delete"
>;

/** The names stored for these versions, by the form key's leading column. */
export const readStoredLegislationWorkNames = async (
  tx: WorkNameReadTransaction,
  documentIds: readonly SafeId<"legislationDocument">[],
): Promise<StoredWorkNameRow[]> =>
  documentIds.length === 0
    ? []
    : await tx
        .select({
          id: legislationWorkNames.id,
          documentId: legislationWorkNames.documentId,
          country: legislationWorkNames.country,
          officialTitle: legislationWorkNames.officialTitle,
          derivedName: legislationWorkNames.derivedName,
          derivation: legislationWorkNames.derivation,
          citedKey: legislationWorkNames.citedKey,
          matchKey: legislationWorkNames.matchKey,
        })
        .from(legislationWorkNames)
        .where(inArray(legislationWorkNames.documentId, [...documentIds]));

/**
 * Bring the stored names of `subjects` up to what their titles state, inside
 * the caller's transaction: rows no title states any more are removed, new
 * ones inserted, unchanged ones left alone. The version rows themselves are
 * only read.
 */
export const syncLegislationWorkNamesTx = async (
  tx: WorkNameWriteTransaction,
  subjects: readonly LegislationWorkNameSubject[],
): Promise<LegislationWorkNamePlan> => {
  const stored = await readStoredLegislationWorkNames(
    tx,
    subjects.map((subject) => subject.id),
  );
  const plan = planLegislationWorkNames(subjects, stored);
  // Derived from the stored titles alone and rewritten with them, so the
  // version write these rows follow is the one a trail would record.
  if (plan.deleteIds.length > 0) {
    await tx
      .delete(legislationWorkNames)
      .where(inArray(legislationWorkNames.id, plan.deleteIds));
  }
  if (plan.inserts.length > 0) {
    await tx
      .insert(legislationWorkNames)
      .values(plan.inserts)
      .onConflictDoNothing();
  }
  return plan;
};

/** A Work as the corpus keys it: `(source, eli, language)`. */
export type LegislationWorkRef = {
  sourceId: SafeId<"legislationSource">;
  eli: string;
  language: string;
};

/**
 * Of the Works a name fits, the ones it can mean: a name a citation elsewhere
 * attaches to a Work corroborates it, and when any is corroborated only those
 * remain, because an amending act's own title can carry the amended act's name
 * without being that act. Every reader of a name decides here.
 */
export const chooseNamedWorks = <Work extends { fromCitation: boolean }>(
  named: readonly Work[],
): readonly Work[] => {
  const corroborated = named.filter((work) => work.fromCitation);
  return corroborated.length > 0 ? corroborated : named;
};

export const legislationWorkRefKey = (work: LegislationWorkRef): string =>
  JSON.stringify([work.sourceId, work.eli, work.language]);

/** A Work a query names, and whether a citation elsewhere backs the name. */
export type NamedLegislationWork = LegislationWorkRef & {
  fromCitation: boolean;
  /** The day after the Work's last version ends; null while one is open. */
  validUntil: string | null;
};

/** Versions whose own title states a name, read per lookup at most. */
const NAMED_VERSION_LIMIT = 500;
/** Distinct citations a name is written beside, read per lookup at most. */
export const CITED_KEY_LIMIT = 50;

type NameLookup = {
  matchKeys: readonly string[];
  country?: string | undefined;
};

/**
 * Names of versions a search may show. Every read of names asks for that
 * before it cuts: a closed act's name would take an open one's place in the
 * limit, and a citation only a closed title writes would outrank it.
 */
const nameOfServedVersion = () => sql`(
  ${publishedLegislationCountryFor(legislationWorkNames.country, "search")}
  AND EXISTS (
    SELECT 1 FROM ${legislationDocuments}
     WHERE ${legislationDocuments.id} = ${legislationWorkNames.documentId}
       AND ${redistributableLegislationVersionFor("search")}
  )
)`;

const matchedNameWhere = ({ matchKeys, country }: NameLookup): SQL[] => [
  inArray(legislationWorkNames.matchKey, [...matchKeys]),
  publishedLegislationCountryFor(legislationWorkNames.country, "search"),
  ...(country === undefined ? [] : [eq(legislationWorkNames.country, country)]),
];

const nameLookupWhere = (lookup: NameLookup): SQL[] => [
  ...matchedNameWhere(lookup),
  nameOfServedVersion(),
];

/** The one derivation that carries a cited key; the name index leads to it. */
const FROM_CITATION =
  "derived_from_citation" satisfies LegislationWorkNameDerivation;
const citing = alias(legislationWorkNames, "citing");

/**
 * Whether a version a search may show writes the grouped citation. Asked once
 * per citation, not per row: thousands of titles write a common name beside
 * one. Before the limit, so citations only closed titles write take no place.
 */
const citedByServedVersion = ({ matchKeys }: NameLookup) => sql`(
  SELECT TRUE FROM ${legislationWorkNames} AS ${citing}
    JOIN ${legislationDocuments}
      ON ${legislationDocuments.id} = ${citing.documentId}
   WHERE ${inArray(citing.matchKey, [...matchKeys])}
     AND ${citing.country} = ${legislationWorkNames.country}
     AND ${citing.derivation} = ${FROM_CITATION}
     AND ${citing.citedKey} = ${legislationWorkNames.citedKey}
     AND ${redistributableLegislationVersionFor("search")}
   LIMIT 1
)`;

/**
 * The keys a query is compared with: its own, and, where it opens with a
 * declined head of its jurisdiction's short titles, the key of the same name
 * in the nominative a stored title states (`zákona o obětech trestných činů`
 * matches `zákon o obětech trestných činů`). The declension is the citation
 * profile's grammar, not a list of names.
 */
export const legislationNameQueryKeys = (
  query: string,
  country: string | undefined,
): string[] => {
  const keys = new Set<string>();
  const own = legislationNameMatchKey(query);
  if (own !== null) {
    keys.add(own);
  }
  const profile =
    country === undefined
      ? null
      : provisionCitationProfileFor(country.toUpperCase());
  const nominative = profile === null ? null : nominativeTitle(query, profile);
  const declined =
    nominative === null ? null : legislationNameMatchKey(nominative);
  if (declined !== null) {
    keys.add(declined);
  }
  return [...keys];
};

/**
 * Versions whose own title states the name, by the match-key index. Exported
 * so the plan test EXPLAINs the statement search runs.
 */
export const ownNameVersionsQuery = (
  tx: LegislationReadTransaction,
  lookup: NameLookup,
) =>
  tx
    .select({ documentId: legislationWorkNames.documentId })
    .from(legislationWorkNames)
    .where(
      allOf([
        ...nameLookupWhere(lookup),
        isNull(legislationWorkNames.citedKey),
        or(
          isNull(legislationWorkNames.derivation),
          ne(legislationWorkNames.derivation, "derived_title_citation"),
        ),
      ]),
    )
    .groupBy(legislationWorkNames.documentId)
    .limit(NAMED_VERSION_LIMIT);

/** Citations other titles write the name beside, by the same index. */
export const citedKeysQuery = (
  tx: LegislationReadTransaction,
  lookup: NameLookup,
) =>
  tx
    .select({
      country: legislationWorkNames.country,
      citedKey: legislationWorkNames.citedKey,
    })
    .from(legislationWorkNames)
    .where(
      allOf([
        ...matchedNameWhere(lookup),
        eq(legislationWorkNames.derivation, FROM_CITATION),
      ]),
    )
    .groupBy(legislationWorkNames.country, legislationWorkNames.citedKey)
    .having(citedByServedVersion(lookup))
    .orderBy(legislationWorkNames.country, legislationWorkNames.citedKey)
    .limit(CITED_KEY_LIMIT);

const foldedTitle = (text: string) =>
  normalizeUnicode(text, "NFC").replace(/\s+/gu, " ").trim().toLowerCase();

/**
 * The act a query names when the whole query is one of the jurisdiction's
 * short titles in any declined form (`občanského zákoníku`, `Trestného
 * zákona`), read by the citation profile for `citedOn` so a recodified title
 * names the act in force that day. Null for anything else: a title inside
 * longer prose stays a text match.
 */
export const declinedTitleReference = (
  query: string,
  country: StatuteQueryCountry,
  citedOn: string,
): StatuteQueryReference | null => {
  const profile = provisionCitationProfileFor(country.toUpperCase());
  if (profile === null) {
    return null;
  }
  const folded = foldedTitle(query);
  const isTitle = profile.titles.some(({ spellings }) =>
    spellings.some((spelling) => foldedTitle(spelling) === folded),
  );
  if (!isTitle) {
    return null;
  }
  const read = resolveActCitation({ text: query, profile, citedOn });
  if (read.status !== "resolved") {
    return null;
  }
  const collection = statuteGazetteEliCollection(read.work.collection);
  if (collection === null) {
    return null;
  }
  return {
    country,
    collection,
    number: String(read.work.number),
    year: String(read.work.year),
    label: null,
  };
};

/**
 * Act identities the query names in its jurisdiction. An unscoped act number
 * addresses every admitted jurisdiction whose grammar accepts its collection;
 * aliases and prose still need a jurisdiction to give them meaning.
 */
const statuteQueryReferences = (
  query: string,
  country: string | undefined,
): StatuteQueryReference[] => {
  if (country === undefined) {
    return PUBLIC_LEGISLATION_COUNTRIES.flatMap((candidate) => {
      const scope = readStatuteQueryScope(candidate.toLowerCase());
      switch (scope.type) {
        case "supported": {
          const intent = parseStatuteQuery(scope.country, query);
          return intent.type === "act" && intent.label === null
            ? readStatuteQueryReferences(scope.country, query)
            : [];
        }
        case "unsupported":
          return [];
        default:
          scope satisfies never;
          return panic("Unhandled statute query scope");
      }
    });
  }
  const scope = readStatuteQueryScope(country.toLowerCase());
  switch (scope.type) {
    case "supported": {
      const references = readStatuteQueryReferences(scope.country, query);
      if (references.length > 0) {
        return references;
      }
      const declined = declinedTitleReference(
        query,
        scope.country,
        todayFor(legalDayTimeZone(scope.country)).toString(),
      );
      return declined === null ? [] : [declined];
    }
    case "unsupported":
      return [];
    default: {
      scope satisfies never;
      return panic(`Unhandled statute query scope: ${String(scope)}`);
    }
  }
};

/**
 * When each act stops being in force: the end of its last version under any
 * title, since a court can keep using a name after the act took another. An
 * act with an open version has no end. A version whose source states no end
 * day counts as one without an end: null is the safe answer here, since an
 * unknown end must not rule the act out for a citation.
 * Null when there are too many to read.
 */
const validityEndsOf = async (
  tx: LegislationReadTransaction,
  works: readonly NamedLegislationWork[],
): Promise<ReadonlyMap<string, string | null> | null> => {
  if (works.length === 0) {
    return new Map();
  }
  const read = await readBounded(
    tx
      .select({
        sourceId: legislationDocuments.sourceId,
        eli: legislationDocuments.eli,
        language: legislationDocuments.language,
        versions: count(),
        endedVersions: count(legislationDocuments.versionValidTo),
        lastEnd: max(legislationDocuments.versionValidTo),
      })
      .from(legislationDocuments)
      .where(
        and(
          redistributableLegislationVersionFor("search"),
          inArray(legislationDocuments.eli, [
            ...new Set(works.map(({ eli }) => eli)),
          ]),
        ),
      )
      .groupBy(
        legislationDocuments.sourceId,
        legislationDocuments.eli,
        legislationDocuments.language,
      ),
    NAMED_VERSION_LIMIT,
  );
  if (read.type === "overflow") {
    return null;
  }
  return new Map(
    read.rows.map((act) => [
      legislationWorkRefKey(act),
      act.endedVersions === act.versions ? act.lastEnd : null,
    ]),
  );
};

type ReadNamedLegislationWorksOptions = {
  query: string;
  /** Narrows the lookup to one jurisdiction's names. */
  country?: string | undefined;
};

/**
 * Explicit citations and aliases address Works by act identity. Otherwise
 * the whole query is compared with names stored titles state. A name a
 * citation elsewhere attaches to a Work corroborates it: when any named Work is corroborated, only the
 * corroborated ones are returned, because an amending act's own title can
 * carry the amended act's name without being that act.
 *
 * Identity lookups use the ELI trigram index; title lookups use the match-key
 * index. Every read is bounded.
 */
export const readNamedLegislationWorks = async (
  tx: LegislationReadTransaction,
  { query, country }: ReadNamedLegislationWorksOptions,
): Promise<NamedLegislationWork[]> => {
  // Explicit act identities outrank titles of amendments that mention them.
  const references = statuteQueryReferences(query, country);
  if (references.length > 0) {
    const versions = await tx
      .select({
        sourceId: legislationDocuments.sourceId,
        eli: legislationDocuments.eli,
        language: legislationDocuments.language,
      })
      .from(legislationDocuments)
      .where(
        and(
          redistributableLegislationVersionFor("search"),
          anyOf(
            references.map((reference) => {
              const actCondition = actNumberCondition({
                number: `${reference.number}/${reference.year}`,
                collection: reference.collection ?? undefined,
                country: reference.country,
              });
              if (actCondition === null) {
                return panic(
                  "Parsed statute reference has no act-number condition",
                );
              }
              return and(
                eq(
                  legislationDocuments.country,
                  reference.country.toUpperCase(),
                ),
                actCondition,
              );
            }),
          ),
        ),
      )
      .groupBy(
        legislationDocuments.sourceId,
        legislationDocuments.eli,
        legislationDocuments.language,
      )
      .orderBy(
        legislationDocuments.sourceId,
        legislationDocuments.eli,
        legislationDocuments.language,
      )
      .limit(NAMED_VERSION_LIMIT);
    if (versions.length > 0) {
      // A number names its act outright, so no citing date decides between
      // these and none needs the end of their validity.
      return versions.map(({ sourceId, eli, language }) => ({
        sourceId,
        eli,
        language,
        fromCitation: true,
        validUntil: null,
      }));
    }
  }
  const matchKeys = legislationNameQueryKeys(query, country);
  if (matchKeys.length === 0) {
    return [];
  }
  const ownNames = await ownNameVersionsQuery(tx, { matchKeys, country });
  const citedKeys = await citedKeysQuery(tx, { matchKeys, country });

  const citations = citedKeys.flatMap(({ country: citedCountry, citedKey }) =>
    citedKey === null ? [] : [{ country: citedCountry, citedKey }],
  );
  const citedVersions =
    citations.length === 0
      ? []
      : await tx
          .select({ documentId: legislationWorkNames.documentId })
          .from(legislationWorkNames)
          .where(
            and(
              eq(legislationWorkNames.derivation, "derived_title_citation"),
              nameOfServedVersion(),
              anyOf(
                citations.map((citation) =>
                  and(
                    eq(legislationWorkNames.matchKey, citation.citedKey),
                    eq(legislationWorkNames.country, citation.country),
                  ),
                ),
              ),
            ),
          )
          .limit(NAMED_VERSION_LIMIT);

  const fromCitationIds = new Set(citedVersions.map((row) => row.documentId));
  const versionIds = [
    ...new Set([...ownNames.map((row) => row.documentId), ...fromCitationIds]),
  ];
  if (versionIds.length === 0) {
    return [];
  }

  const versions = await tx
    .select({
      id: legislationDocuments.id,
      sourceId: legislationDocuments.sourceId,
      eli: legislationDocuments.eli,
      language: legislationDocuments.language,
    })
    .from(legislationDocuments)
    .where(
      and(
        redistributableLegislationVersionFor("search"),
        inArray(legislationDocuments.id, versionIds),
      ),
    );

  const works = new Map<string, NamedLegislationWork>();
  for (const version of versions) {
    const work: NamedLegislationWork = {
      sourceId: version.sourceId,
      eli: version.eli,
      language: version.language,
      fromCitation: fromCitationIds.has(version.id),
      validUntil: null,
    };
    const key = legislationWorkRefKey(work);
    const known = works.get(key);
    works.set(key, {
      ...work,
      fromCitation: work.fromCitation || (known?.fromCitation ?? false),
    });
  }
  const chosen = chooseNamedWorks([...works.values()]);
  const ends = await validityEndsOf(tx, chosen);
  // A name fitting more acts than can be read names none of them.
  if (ends === null) {
    return [];
  }
  // Ordered by key rather than by language: the order only has to be stable.
  const byKey = new Map(
    chosen.map((work) => {
      const key = legislationWorkRefKey(work);
      return [key, { ...work, validUntil: ends.get(key) ?? null }];
    }),
  );
  const ordered: NamedLegislationWork[] = [];
  for (const key of [...byKey.keys()].toSorted()) {
    const work = byKey.get(key);
    if (work !== undefined) {
      ordered.push(work);
    }
  }
  return ordered;
};
