import { panic, TaggedError } from "better-result";

import { normalizeCountry } from "@stll/agent-input";
import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import type {
  LegalAnswerBasis,
  LegalResolveResponse,
} from "@stll/api-contract/legal-resolve";
import { statedUntilFields } from "@stll/api-contract/legislation-expression";
import {
  type HungarianActDesignation,
  hungarianDesignationWorkEli,
  readHungarianActCitations,
  readHungarianLawParts,
  readHungarianProvision,
} from "@stll/api-contract/magyar-kozlony-designation";
import type { ProvisionWordingOnDay } from "@stll/api-contract/provision-wording-on-day";
import {
  isPublicCountry,
  PUBLIC_COUNTRY_CAPABILITIES,
  type PublicCountry,
} from "@stll/api-contract/public-country-capability";
import { legalDayTimeZone } from "@stll/api-contract/public-country-legal-day";
import { STATUTE_ANCHOR_SCHEMES } from "@stll/api-contract/statute-anchor-schemes";
import {
  statuteGazetteAbbreviation,
  statuteGazetteEliCollection,
} from "@stll/api-contract/statute-gazette";
import {
  STATUTE_QUERY_CAPABILITIES,
  type StatuteGazetteCountry,
} from "@stll/api-contract/statute-query-capability";
import { readStatuteQueryReferences } from "@stll/api-contract/statute-query-intent";
import { hasReadableAst } from "@stll/legal-ast/document-ast";
import { provisionAbsence } from "@stll/legal-ast/provision-preview";
import type { ProvisionAbsence } from "@stll/legal-ast/provision-preview";
import {
  anchorEndsWithPath,
  statuteAnchorKindPrefix,
  type StatuteAnchorScheme,
} from "@stll/legal-ast/statute-anchor-scheme";
import { gapFields } from "@stll/legal-ast/text-gap";
import { actIssuedFrom, pickNamedAct } from "@stll/legal-atlas/act-titles";
import {
  locateGazetteCitations,
  PROVISION_CITATION_GRAMMARS,
} from "@stll/legal-atlas/provision-citation-grammars";
import {
  type AdmittedProvisionJurisdiction,
  SECTION_UNITS,
  type SectionTermSpec,
  type SectionUnit,
  type WorkIdentifier,
} from "@stll/legal-atlas/provision-citation-profile";
import {
  ADMITTED_PROVISION_PROFILES,
  type AdmittedProfile,
  assertAdmittedProfile,
} from "@stll/legal-atlas/provision-citation-profiles";
import {
  checkProvisionPath,
  nominativeTitle,
  provisionSectionOffsets,
  readSectionSubdivisions,
  renderProvisionAnchor,
  renderSubdivisionCitation,
  resolveActCitation,
  resolveProvisionCitation,
} from "@stll/legal-atlas/provision-citation-resolve";
import type { UsCodeWorkAddresses } from "@stll/legal-atlas/us-code-citations";
import { todayFor } from "@stll/time";

import type { LawReadAdmission } from "@/api/handlers/legal-resolve/admission";
import {
  readUsLawCitation,
  usProvisionFiledUnder,
} from "@/api/handlers/legal-resolve/us-law-citation";
import {
  resolveStatuteExpression,
  statuteRefusal,
} from "@/api/handlers/legislation/by-eli";
import { readPublicLegislationHandler } from "@/api/handlers/legislation/get";
import {
  readDocumentRootPreviewHandler,
  readProvisionPreviewHandler,
} from "@/api/handlers/legislation/provision-preview";
import {
  PROVISION_NOT_SETTLED,
  provisionAbsenceAnswer,
  undeterminedWordingMessage,
  undeterminedWordingMiss,
  wordingBasis,
} from "@/api/lib/legal-search/legal-answer-basis";
import { inlineScriptWarning } from "@/api/lib/legal-search/legislation-inline-script";
import type { InlineScriptReading } from "@/api/lib/legal-search/legislation-inline-script";
import { versionStandingOn } from "@/api/lib/legal-search/legislation-validity-window";
import { readNamedLegislationWorks } from "@/api/lib/legal-search/legislation-work-names";
import {
  powerOnLine,
  provisionsHolding,
} from "@/api/lib/legal-search/statute-figure-note";
import { servedText } from "@/api/lib/legal-search/statute-text-gaps";
import {
  legislationPublicReadDb,
  type LegislationReadDb,
} from "@/api/lib/legislation-public-read-db";
import { failureSink } from "@/api/lib/observability/failure";
import { observeFailure } from "@/api/lib/observability/observe-failure";

type LawProfile = {
  /** Only an admitted profile: this resolver serves request paths. */
  citation: AdmittedProfile;
  queryCountry: StatuteGazetteCountry;
  gazette: (typeof PROVISION_CITATION_GRAMMARS)[AdmittedProvisionJurisdiction]["gazette"];
};

const LAW_PROFILE_ENTRIES = {
  CZE: {
    citation: ADMITTED_PROVISION_PROFILES.CZE,
    queryCountry: "cze",
    gazette: PROVISION_CITATION_GRAMMARS.CZE.gazette,
  },
  SVK: {
    citation: ADMITTED_PROVISION_PROFILES.SVK,
    queryCountry: "svk",
    gazette: PROVISION_CITATION_GRAMMARS.SVK.gazette,
  },
} as const satisfies Record<AdmittedProvisionJurisdiction, LawProfile>;

for (const profile of Object.values(LAW_PROFILE_ENTRIES)) {
  Object.freeze(profile);
}

/**
 * The law resolvers' profiles, frozen with each entry: each reads with the
 * admitted registry's own profile object, checked once below, and nothing
 * can swap one afterwards.
 */
export const LAW_PROFILES = Object.freeze(LAW_PROFILE_ENTRIES);

// The law resolvers read with the admitted registry's own profile objects.
for (const { citation } of Object.values(LAW_PROFILES)) {
  assertAdmittedProfile(citation);
}

type LawResolveInput = {
  citation?: string | undefined;
  collection?: string | undefined;
  year?: string | undefined;
  number?: string | undefined;
  section?: string | undefined;
  asOf?: string | undefined;
};

type LawResolver = (input: LawResolveInput) => Promise<LegalResolveResponse>;

/** Works the corpus's stored titles name, for an act the profile does not list. */
type ReadNamedWorks = (
  name: string,
) => Promise<readonly { eli: string; validUntil: string | null }[]>;

class UnresolvedActCitationError extends TaggedError(
  "UnresolvedActCitationError",
)<{
  message: string;
}> {}

const UNRESOLVED_ACT_CITATION = failureSink({
  event: "legal_resolve.law.unresolved_act",
  expected: [],
});

/**
 * A citation that names its act in words and still names no act: either
 * the profile and the corpus's titles both miss a name courts write, or the
 * corpus lacks the act. Both are data to fix, so the miss is reported.
 * The name stays out of telemetry, which carries no free text a request
 * supplied; the count per jurisdiction is the signal.
 */
const reportUnresolvedActCitation = (country: string) => {
  observeFailure(
    new UnresolvedActCitationError({
      message: "An act citation named no act",
    }),
    {
      sink: UNRESOLVED_ACT_CITATION,
      ctx: { feature: "legal-resolve", jurisdiction: country },
    },
  );
};

type LawDependencies = {
  legislationDb?: LegislationReadDb;
  resolveExpression?: typeof resolveStatuteExpression;
  readDocument?: typeof readPublicLegislationHandler;
  readPreview?: typeof readProvisionPreviewHandler;
  readRootPreview?: typeof readDocumentRootPreviewHandler;
  readNamedWorks?: ReadNamedWorks;
  reportUnresolvedAct?: (actName: string) => void;
  today?: () => string;
};

type CitedActRead =
  | { type: "work"; eli: string }
  /**
   * A Work the citation names whole, with no provision inside it (a CFR
   * appendix): `section` is how the answer names it.
   */
  | { type: "whole_work"; eli: string; section: string }
  /** Every Work the number is printed on: two where the publisher repeats it. */
  | { type: "works"; elis: UsCodeWorkAddresses }
  | { type: "incomplete"; missing: string[] }
  | { type: "unknown"; hint?: string }
  | { type: "unresolved"; actName: string };

// A `number/year` reference. When the gazette grammar declines one, it named
// a bare act number, a case-law reporter or the treaty collection. Only
// the shared query grammar may admit a number without its gazette suffix.
const NUMBERED_REFERENCE = /\d\s*\/\s*\d{4}/u;

type ReadCitedActOptions = {
  citation: string;
  citedOn: string;
  readNamedWorks: ReadNamedWorks;
  profile: LawProfile;
};

/**
 * The act a written citation names: a gazette number outright; else an
 * alias or title the citation profile reads for the citing date, so a
 * recodified title names the act then in force; else a name the corpus's
 * stored titles state. Names that fit several acts name none.
 */
const readCitedAct = async ({
  citation,
  citedOn,
  readNamedWorks,
  profile,
}: ReadCitedActOptions): Promise<CitedActRead> => {
  const gazette = locateGazetteCitations(citation).find(
    ({ jurisdiction }) => jurisdiction === profile.citation.jurisdiction,
  );
  if (gazette !== undefined) {
    const read = resolveActCitation({
      text: citation.slice(gazette.start, gazette.end),
      profile: profile.citation,
      citedOn,
    });
    if (read.status === "resolved") {
      return readWork(read.work, profile);
    }
    return { type: "unknown" };
  }
  if (NUMBERED_REFERENCE.test(citation)) {
    const references = readStatuteQueryReferences(
      profile.queryCountry,
      citation,
    );
    if (references.length !== 1) {
      return { type: "unknown" };
    }
    const read = resolveActCitation({
      text: citation,
      profile: profile.citation,
      citedOn,
    });
    return read.status === "resolved"
      ? readWork(read.work, profile)
      : { type: "unknown" };
  }
  const read = resolveActCitation({
    text: citation,
    profile: profile.citation,
    citedOn,
  });
  switch (read.status) {
    case "resolved":
      return readWork(read.work, profile);
    case "ambiguous_act":
      return { type: "unknown" };
    case "no_act":
      break;
    default:
      read satisfies never;
      return panic("Unknown act citation outcome");
  }
  if (read.actName === "") {
    return { type: "unknown" };
  }
  const named = await readNamedWorks(read.actName);
  if (named.length > 0) {
    const picked = pickNamedAct({
      candidates: named.map(({ eli, validUntil }) => ({
        act: eli,
        citedFrom: actIssuedFrom(eli),
        citedUntil: validUntil,
      })),
      date: citedOn,
      sameAct: (left, right) => left === right,
    });
    return picked.type === "resolved"
      ? { type: "work", eli: picked.act }
      : { type: "unknown" };
  }
  // Only a name shaped like a short title (`zákona o …`) is a miss worth
  // reporting; free text that names nothing is the caller's.
  return nominativeTitle(read.actName, profile.citation) === null
    ? { type: "unknown" }
    : { type: "unresolved", actName: read.actName };
};

type CitedProvision = {
  /** The section or article the preview is read under. */
  anchor: string;
  /** The subdivision cited inside it (`par_52-pism_g`), if any. */
  citedAnchor: string | undefined;
  section: string;
};

/**
 * The provisions a cited number may name, most likely first. The words that
 * introduce a number (`§`, `čl.`, `článok`) are the profile's own; an act
 * numbers its provisions by section or by article, never both, so a bare
 * number names a section, else the article of that number. Subdivisions
 * written after the number (`odst. 2 písm. g)`) are read by the citation
 * profile's own grammar and name the cited unit inside the provision; any
 * other text after the number names nothing.
 */
const citedProvisions = (
  section: string,
  profile: AdmittedProfile,
): readonly CitedProvision[] => {
  const written = section.trim();
  const folded = written.toLocaleLowerCase(profile.language);
  let term: SectionTermSpec | undefined;
  for (const candidate of profile.sectionTerms) {
    if (
      folded.startsWith(candidate.text.toLocaleLowerCase(profile.language)) &&
      (term === undefined || candidate.text.length > term.text.length)
    ) {
      term = candidate;
    }
  }
  const cited = written.slice(term?.text.length ?? 0).trim();
  // The designator alone; what follows it is the subdivision path.
  const match = /^(\d+)(?:\s?([a-z])(?!\p{L}))?/iu.exec(cited);
  const number = match?.at(1);
  const subdivisions =
    match === null
      ? null
      : readSectionSubdivisions(cited.slice(match[0].length), profile);
  const sectionNumber = parseIntegerToken(number, { sign: "unsigned" });
  if (number === undefined || subdivisions === null || sectionNumber.isErr()) {
    return [];
  }
  const suffix = match?.at(2)?.toLowerCase() ?? null;
  const designator = `${number}${suffix ?? ""}`;
  const { subsection, letter, point } = subdivisions.value;
  const subdivided = subsection !== null || letter !== null || point !== null;
  const spelledSubdivisions = renderSubdivisionCitation(profile, subdivisions);
  if (spelledSubdivisions.isErr()) {
    return [];
  }
  const units: readonly SectionUnit[] =
    term === undefined ? SECTION_UNITS : [term.unit];
  return units.flatMap((unit): CitedProvision[] => {
    const named =
      unit === "section"
        ? designator
        : `${profile.citationTerms.article} ${designator}`;
    const anchor = `${statuteAnchorKindPrefix(profile.anchor, unit)}${designator}`;
    if (!subdivided) {
      return [{ anchor, citedAnchor: undefined, section: named }];
    }
    // A cited subdivision is read only through a path the profile's check
    // passed. One it cannot spell (`§ 100000 odst. 1`) names no provision
    // here: the candidate is dropped, never answered with its whole section.
    const citedAnchor = checkProvisionPath(profile, {
      unit,
      section: sectionNumber.value,
      sectionSuffix: suffix,
      ...subdivisions.value,
    }).andThen((checkedPath) => renderProvisionAnchor(profile, checkedPath));
    return citedAnchor.isOk()
      ? [
          {
            anchor,
            citedAnchor: citedAnchor.value,
            section: `${named} ${spelledSubdivisions.value}`,
          },
        ]
      : [];
  });
};

const collectionKey = (collection: string) =>
  collection.replace(/[.\s]/gu, "").toLowerCase();

const readWork = (work: WorkIdentifier, profile: LawProfile): CitedActRead => {
  if (
    !Number.isSafeInteger(work.number) ||
    work.number < 1 ||
    work.number > 99_999 ||
    !Number.isSafeInteger(work.year) ||
    work.year < profile.citation.earliestYear ||
    work.year > 9999
  ) {
    return { type: "unknown" };
  }
  const collection = statuteGazetteEliCollection(work.collection);
  if (
    collection !==
    STATUTE_QUERY_CAPABILITIES[profile.queryCountry].defaultCollection
  ) {
    return { type: "unknown" };
  }
  const expected = statuteGazetteAbbreviation(collection, work.year);
  if (expected !== work.collection) {
    return {
      type: "unknown",
      hint: `Use ${expected ?? panic("Statute collection has no spelling")} for an act published in ${String(work.year)}.`,
    };
  }
  return {
    type: "work",
    eli: profile.gazette.eli({
      number: String(work.number),
      year: String(work.year),
      collection: work.collection,
    }),
  };
};

/** A skill has no jurisdiction of its own. Never break ties by registry order. */
export const locateLawCitations = (
  line: string,
  legalDay = (country: AdmittedProvisionJurisdiction) =>
    todayFor(legalDayTimeZone(country)).toString(),
) => {
  // A new clause may put the work before the section. Keep its leading
  // identifier out of the preceding resolution and retain line coordinates.
  let offset = 0;
  return line.split(";").flatMap((clause) => {
    const base = offset;
    offset += clause.length + 1;
    return locateClauseCitations(clause, legalDay).map(({ start, target }) => ({
      start: base + start,
      target,
    }));
  });
};

const locateClauseCitations = (
  line: string,
  legalDay: (country: AdmittedProvisionJurisdiction) => string,
) => {
  const profiles = Object.values(LAW_PROFILES);
  const offsets = Array.from(
    new Set(
      profiles.flatMap(({ citation }) =>
        provisionSectionOffsets(line, citation),
      ),
    ),
  ).toSorted((a, b) => a - b);
  return offsets.map((start, index) => {
    const end = offsets.at(index + 1) ?? line.length;
    const matches = profiles.flatMap((profile) => {
      const country = profile.citation.jurisdiction;
      const asOf = legalDay(country);
      const citation = resolveProvisionCitation({
        text: line.slice(index === 0 ? 0 : start, end),
        profile: profile.citation,
        citedOn: asOf,
      });
      if (citation.status !== "resolved") {
        return [];
      }
      const work = readWork(citation.work, profile);
      return work.type === "work"
        ? [
            {
              country,
              asOf,
              eli: work.eli,
              anchor: citation.anchor,
              provision: citation.citation,
            },
          ]
        : [];
    });
    return { start, target: matches.length === 1 ? matches.at(0) : undefined };
  });
};

const readStructuredAct = (
  { collection, year, number }: LawResolveInput,
  profile: LawProfile,
): CitedActRead => {
  if (collection === undefined || year === undefined || number === undefined) {
    return {
      type: "incomplete",
      missing: Object.entries({ collection, year, number }).flatMap(
        ([key, value]) => (value === undefined ? [key] : []),
      ),
    };
  }
  const parsedYear = parseIntegerToken(year, {
    sign: "unsigned",
    min: profile.citation.earliestYear,
    max: 9999,
  });
  const parsedNumber = parseIntegerToken(number, {
    sign: "unsigned",
    min: 1,
    max: 99_999,
  });
  if (parsedYear.isErr() || parsedNumber.isErr()) {
    return { type: "unknown" };
  }
  const printed = profile.citation.collections.find(({ spellings }) =>
    spellings.some(
      (spelling) => collectionKey(spelling) === collectionKey(collection),
    ),
  );
  const canonical =
    statuteGazetteAbbreviation(collection, parsedYear.value) ??
    printed?.canonical ??
    null;
  if (
    canonical === null ||
    !profile.citation.collections.some((entry) => entry.canonical === canonical)
  ) {
    return { type: "unknown" };
  }
  return readWork(
    {
      number: parsedNumber.value,
      year: parsedYear.value,
      collection: canonical,
    },
    profile,
  );
};

/**
 * How one jurisdiction's citations name an act and a provision in it. The
 * resolver around it (expression, provision preview, force dates) is the
 * same for every country; only reading the citation differs.
 */
type LawGrammar = {
  country: PublicCountry;
  readCitedAct: (options: {
    citation: string;
    /** Read with the citation where a section is a Work of its own. */
    section: string | undefined;
    citedOn: string;
    readNamedWorks: ReadNamedWorks;
  }) => Promise<CitedActRead>;
  readStructuredAct: (input: LawResolveInput) => CitedActRead;
  /** Empty where the section reads as none; null where none is named. */
  citedProvisions: (
    input: Pick<LawResolveInput, "citation" | "section">,
  ) => readonly CitedProvision[] | null;
  /**
   * Where a section is a Work of its own: the section the document itself is
   * filed under, for a citation of another number it also holds.
   */
  provisionFiledUnder?: (
    provision: CitedProvision,
    documentEli: string,
  ) => CitedProvision | null;
};

/** A grammar whose provision is named by the section alone, never by the act's citation. */
const sectionProvisions =
  (read: (section: string) => readonly CitedProvision[]) =>
  ({ section }: Pick<LawResolveInput, "section">) =>
    section === undefined ? null : read(section);

/** Czech and Slovak law: gazette numbers, the citation profile's titles. */
const gazetteLawGrammar = (profile: LawProfile): LawGrammar => ({
  country: profile.citation.jurisdiction,
  readCitedAct: async (options) => await readCitedAct({ ...options, profile }),
  readStructuredAct: (input) => readStructuredAct(input, profile),
  citedProvisions: sectionProvisions((section) =>
    citedProvisions(section, profile.citation),
  ),
});

type ProvisionPreviewRead = Awaited<
  ReturnType<typeof readProvisionPreviewHandler>
>;

type CitedProvisionRead =
  | {
      type: "found";
      section: string;
      preview: Extract<ProvisionPreviewRead, { blocks: unknown }>;
    }
  /** The act prints the provision, but in no wording for the day. */
  | {
      type: "undetermined";
      read: Extract<ProvisionWordingOnDay, { status: "undetermined" }>;
    }
  /** Every candidate was looked up, and the structure prints none of them. */
  | { type: "not-printed" }
  /** The wording gave no structure to look in. */
  | { type: "unchecked"; basis: LegalAnswerBasis };

/** The wording's window under its own names and the published `inForce`. */
const recordedWindow = (
  document: Extract<
    Awaited<ReturnType<typeof readPublicLegislationHandler>>,
    { eli: string }
  >,
  day: string,
) => {
  const { versionValidFrom: from, versionValidTo: to, wordingCheck } = document;
  const version = { ...document, claimCutoff: document.claimCutoff ?? null };
  return {
    versionValidFrom: from,
    versionValidTo: to,
    ...statedUntilFields(version),
    inForce: { from, to },
    documentStatus: document.status,
    wordingCheck,
    versionStatus:
      wordingCheck === "date_unchecked"
        ? wordingCheck
        : versionStandingOn(version, day),
  } as const;
};

type ReadCitedProvisionOptions = {
  anchorScheme: StatuteAnchorScheme;
  readAt: (provision: CitedProvision) => Promise<ProvisionPreviewRead>;
};

/**
 * The first of the candidates the wording holds; the next one is asked only
 * when the one before it is missing.
 */
const readCitedProvision = async (
  [provision, ...rest]: readonly CitedProvision[],
  options: ReadCitedProvisionOptions,
): Promise<CitedProvisionRead> => {
  if (provision === undefined) {
    return { type: "not-printed" };
  }
  const preview = await options.readAt(provision);
  // A preview falls back to the whole provision when the cited unit is
  // not in it, so a cited subdivision counts only when its own block is
  // there: `§ 52 písm. z)` never answers with all of § 52. The block may
  // sit under a container the citation does not name (the Charter's
  // `prilohy-cl_38-odst_2` for `čl. 38 odst. 2`), as the preview reads it.
  if (!("blocks" in preview)) {
    const { basis } = preview.response;
    return basis.read === "provision"
      ? await readCitedProvision(rest, options)
      : { type: "unchecked", basis };
  }
  if (preview.wordingOnDay.status === "undetermined") {
    return { type: "undetermined", read: preview.wordingOnDay };
  }
  // The preview names the unit by the anchor of the wording it read, which a
  // provision printed in two wordings files apart from its number.
  const citedAnchorId = preview.citedAnchorId ?? provision.citedAnchor;
  return citedAnchorId === undefined ||
    preview.blocks.some(
      ({ anchorId }) =>
        anchorId === citedAnchorId ||
        anchorEndsWithPath(options.anchorScheme, {
          anchor: anchorId,
          tail: citedAnchorId,
        }),
    )
    ? { type: "found", section: provision.section, preview }
    : await readCitedProvision(rest, options);
};

type WorkResolveResponse =
  | {
      status: "resolved";
      document: Extract<
        Extract<LegalResolveResponse, { status: "resolved" }>["document"],
        { kind: "provision" }
      >;
    }
  | Extract<LegalResolveResponse, { status: "not_found" }>;

/** The section as written names no provision, so no wording was read. */
const unparsedSection = (asked: {
  eli: string;
  asOf: string;
}): WorkResolveResponse => ({
  status: "not_found",
  reason: "unparsed_section",
  basis: {
    read: "section_parser",
    scope: asked.eli,
    asOf: asked.asOf,
    completeness: "unchecked",
  },
});

/**
 * The answer to a number several Works are printed under, from the answer of
 * each. The number never says which is meant, so every provision found is
 * listed. Only a cited paragraph can settle it: where the other Works were
 * read whole and do not have it, one provision is left.
 */
const answerForSharedNumber = (
  answers: readonly WorkResolveResponse[],
): LegalResolveResponse => {
  const found = answers.filter((answer) => answer.status === "resolved");
  const missing = answers.filter((answer) => answer.status === "not_found");
  const unsettled = missing.filter(
    ({ reason }) => reason !== "unknown_section",
  );
  const [only, ...others] = found;
  if (only === undefined) {
    return (
      unsettled.at(0) ??
      missing.at(0) ??
      panic("A shared number was answered for no Work")
    );
  }
  if (others.length === 0 && unsettled.length === 0) {
    return only;
  }
  return {
    status: "ambiguous",
    candidates: [],
    provisionCandidates: found.map(
      ({ document: { documentId, eli, title, section, readerUrl } }) => ({
        consolidationId: documentId,
        eli,
        title,
        section,
        readerUrl,
      }),
    ),
    ...(unsettled.length === 0 ? {} : { candidateSet: "truncated" }),
  };
};

type OpenedWorks =
  | {
      type: "works";
      elis: UsCodeWorkAddresses;
      /** How the answer names a Work cited whole; none where a provision is cited. */
      wholeWork: string | undefined;
    }
  /** The act read already settles the answer. */
  | { type: "answer"; response: LegalResolveResponse };

type OpenedWorksOptions = {
  actBasis: LegalAnswerBasis;
  reportUnresolvedAct: (actName: string) => void;
};

/** The Works a cited act read opens. */
const openedWorks = (
  act: CitedActRead,
  { actBasis, reportUnresolvedAct }: OpenedWorksOptions,
): OpenedWorks => {
  const unknownDocument = {
    status: "not_found",
    reason: "unknown_document",
    basis: actBasis,
  } as const;
  switch (act.type) {
    case "work":
      return { type: "works", elis: [act.eli], wholeWork: undefined };
    case "whole_work":
      return { type: "works", elis: [act.eli], wholeWork: act.section };
    case "works":
      return { type: "works", elis: act.elis, wholeWork: undefined };
    case "incomplete":
      return {
        type: "answer",
        response: { status: "incomplete_identifier", missing: act.missing },
      };
    case "unresolved":
      reportUnresolvedAct(act.actName);
      return { type: "answer", response: unknownDocument };
    case "unknown":
      return {
        type: "answer",
        response: {
          ...unknownDocument,
          ...(act.hint === undefined ? {} : { hint: act.hint }),
        },
      };
    default:
      act satisfies never;
      return panic("Unknown cited act read");
  }
};

type UndeterminedWordingOptions = {
  asOf: string;
  documentId: string;
  eli: string;
  read: Extract<ProvisionWordingOnDay, { status: "undetermined" }>;
};

/** The act prints the provision, but in no wording for the day. */
const undeterminedWording = ({
  asOf,
  documentId,
  eli,
  read: { printed, reason },
}: UndeterminedWordingOptions) =>
  ({
    status: "not_found",
    reason: undeterminedWordingMiss(reason),
    basis: {
      read: "provision",
      scope: eli,
      sourceDocument: documentId,
      asOf,
      completeness: "complete",
    },
    hint: undeterminedWordingMessage({ day: asOf, reason, printed }),
  }) as const satisfies WorkResolveResponse;

/**
 * What the act says of the cited provisions it does not print. Each is asked
 * at the unit cited, and one that may be in what is missing settles it.
 */
const citedAbsence = (
  { documentAst }: { documentAst: unknown },
  provisions: readonly CitedProvision[],
  country: LawGrammar["country"],
): ProvisionAbsence => {
  if (!hasReadableAst(documentAst)) {
    return { type: "unknown", gaps: [] };
  }
  const statute = {
    blocks: documentAst.blocks,
    scheme: STATUTE_ANCHOR_SCHEMES[country],
  };
  const answers = provisions.map(({ anchor, citedAnchor }) =>
    provisionAbsence(statute, citedAnchor ?? anchor),
  );
  return (
    answers.find(({ type }) => type === "unknown") ??
    answers.at(0) ??
    panic("A provision was missed without being cited")
  );
};

type UnprintedProvisionOptions = {
  absence: ProvisionAbsence;
  asOf: string;
  documentId: string;
  eli: string;
  /**
   * The document's title where the document is the section itself: a whole
   * section it holds no text for (`[Reserved]`) is on file all the same, never
   * unknown.
   */
  heldWithoutText: string | null;
};

/** The answer about a cited provision the wording does not print. */
const unprintedProvision = ({
  absence,
  asOf,
  documentId,
  eli,
  heldWithoutText,
}: UnprintedProvisionOptions) => {
  const { completeness, reason } = provisionAbsenceAnswer(absence);
  const status = "not_found" as const;
  const basis = {
    read: "provision",
    scope: eli,
    sourceDocument: documentId,
    asOf,
    completeness,
  } as const;
  if (reason === "document_unavailable") {
    return {
      status,
      reason,
      basis,
      hint: `${PROVISION_NOT_SETTLED} Read what is printed with read_statute.`,
    };
  }
  return heldWithoutText === null
    ? { status, reason, basis }
    : {
        status,
        reason: "document_unavailable" as const,
        basis,
        hint: `The section is on file as "${heldWithoutText}", with no text under its number. Read it with read_statute.`,
      };
};

type CitedFigureNoteOptions = {
  country: string;
  document: InlineScriptReading & {
    documentAst: unknown;
    sourceUrl: string | null;
  };
  preview: Extract<ProvisionPreviewRead, { blocks: unknown }>;
};

/** The note on figures, decided on each provision the preview shows part of. */
const citedFigureNote = ({
  country,
  document,
  preview: { blocks },
}: CitedFigureNoteOptions) =>
  inlineScriptWarning({
    ...document,
    powerOnLine: powerOnLine({
      country,
      provisions: hasReadableAst(document.documentAst)
        ? provisionsHolding(
            document.documentAst.blocks,
            new Set(blocks.map(({ anchorId }) => anchorId)),
          )
        : blocks.map(({ text }) => text),
    }),
  });

/**
 * Clients of an earlier release draw this text as it is, so it states its
 * gaps itself. What is missing in the act or the part around the provision, or
 * in its heading, has no place in the text: it stands before the first words.
 */
const servedPreviewBlocks = ({
  blocks,
  heading,
  otherGaps = [],
}: Pick<
  Extract<ProvisionPreviewRead, { blocks: unknown }>,
  "blocks" | "heading" | "otherGaps"
>) => {
  const outside =
    heading?.gaps !== undefined ? [...otherGaps, ...heading.gaps] : otherGaps;
  const around = outside.map((gap) => ({ ...gapFields(gap), at: 0 }));
  return blocks.map(({ gaps = [], text, ...block }, index) => ({
    ...block,
    text: servedText({ gaps: index === 0 ? [...around, ...gaps] : gaps, text }),
    ...(gaps.length + around.length === 0
      ? {}
      : { textComplete: false as const }),
  }));
};

const createLawResolver =
  (grammar: LawGrammar) =>
  async (
    input: LawResolveInput,
    {
      legislationDb = legislationPublicReadDb,
      resolveExpression = resolveStatuteExpression,
      readDocument = readPublicLegislationHandler,
      readPreview = readProvisionPreviewHandler,
      readRootPreview = readDocumentRootPreviewHandler,
      readNamedWorks = async (name) =>
        await legislationDb(
          async (tx) =>
            await readNamedLegislationWorks(tx, {
              query: name,
              country: grammar.country,
            }),
        ),
      reportUnresolvedAct = () => reportUnresolvedActCitation(grammar.country),
      today = () => todayFor(legalDayTimeZone(grammar.country)).toString(),
    }: LawDependencies = {},
  ): Promise<LegalResolveResponse> => {
    // One legal day for the whole answer, also across midnight.
    const legalDay = today();
    const asOf = input.asOf ?? legalDay;
    const actBasis = {
      read: "act_identifier",
      scope: grammar.country,
      asOf,
      completeness: "unchecked",
    } as const;
    const act =
      input.citation === undefined
        ? grammar.readStructuredAct(input)
        : await grammar.readCitedAct({
            citation: input.citation,
            section: input.section,
            citedOn: asOf,
            readNamedWorks,
          });
    const opened = openedWorks(act, { actBasis, reportUnresolvedAct });
    if (opened.type === "answer") {
      return opened.response;
    }
    const { elis, wholeWork } = opened;
    const provisions =
      wholeWork === undefined ? grammar.citedProvisions(input) : [];
    if (provisions === null) {
      return { status: "incomplete_identifier", missing: ["section"] };
    }
    const resolveWork = async (eli: string): Promise<WorkResolveResponse> => {
      if (wholeWork === undefined && provisions.length === 0) {
        return unparsedSection({ eli, asOf });
      }
      const expression = await resolveExpression(
        { eli, asOf },
        legislationDb,
        "search",
      );
      if (expression.type !== "expression") {
        if (expression.type === "promulgated-only") {
          return {
            status: "not_found",
            reason: "promulgated_only",
            basis: {
              ...wordingBasis({ scope: eli, asOf }),
              sourceDocument: expression.id,
            },
            hint: "Read the original wording with read_statute. No consolidation was selected.",
          };
        }
        const { reason, basis, message } = statuteRefusal(expression);
        return { status: "not_found", reason, basis, hint: message };
      }
      const readCited = async (candidates: readonly CitedProvision[]) =>
        await readCitedProvision(candidates, {
          anchorScheme: STATUTE_ANCHOR_SCHEMES[grammar.country],
          readAt: async ({ anchor, citedAnchor }) =>
            await readPreview({
              documentId: expression.id,
              anchor,
              citedAnchor,
              asOf,
              legislationDb,
            }),
        });
      const readWhole = async (
        section: string,
      ): Promise<CitedProvisionRead> => {
        const preview = await readRootPreview({
          documentId: expression.id,
          asOf,
          legislationDb,
        });
        return "blocks" in preview
          ? { type: "found", section, preview }
          : { type: "unchecked", basis: preview.response.basis };
      };
      const [document, cited] = await Promise.all([
        readDocument(expression.id, legislationDb, "search", { asOf }),
        wholeWork === undefined ? readCited(provisions) : readWhole(wholeWork),
      ]);
      if (!("eli" in document)) {
        return {
          status: "not_found",
          reason: "document_unavailable",
          basis: {
            read: "document",
            scope: eli,
            sourceDocument: expression.id,
            asOf,
            completeness: "partial",
          },
        };
      }
      const { provisionFiledUnder } = grammar;
      const found =
        cited.type === "not-printed" &&
        provisionFiledUnder !== undefined &&
        document.eli !== eli
          ? await readCited(
              provisions
                .map((provision) =>
                  provisionFiledUnder(provision, document.eli),
                )
                .filter((provision) => provision !== null),
            )
          : cited;
      switch (found.type) {
        case "unchecked":
          return {
            status: "not_found",
            reason: "document_unavailable",
            basis: { ...found.basis, scope: eli, asOf },
            hint: "The provision was not checked in this wording. Read its text with read_statute.",
          };
        case "undetermined":
          return undeterminedWording({
            asOf,
            documentId: expression.id,
            eli,
            read: found.read,
          });
        case "not-printed":
          return unprintedProvision({
            absence: citedAbsence(document, provisions, grammar.country),
            asOf,
            documentId: expression.id,
            eli,
            heldWithoutText:
              provisionFiledUnder !== undefined &&
              provisions.every(({ citedAnchor }) => citedAnchor === undefined)
                ? document.title
                : null,
          });
        case "found":
          break;
        default:
          found satisfies never;
          return panic("Unknown cited provision read");
      }
      const { preview } = found;
      return {
        status: "resolved",
        document: {
          kind: "provision",
          documentId: expression.id,
          eli,
          country: grammar.country,
          title: document.title,
          section: found.section,
          readerUrl:
            preview.url ??
            panic("Resolved public-law provision has no reader URL"),
          ...recordedWindow(document, legalDay),
          ...citedFigureNote({ country: grammar.country, document, preview }),
          blocks: servedPreviewBlocks(preview),
        },
      };
    };
    const [eli, other] = elis;
    return other === undefined
      ? await resolveWork(eli)
      : answerForSharedNumber(
          await Promise.all([resolveWork(eli), resolveWork(other)]),
        );
  };

const STRUCTURED_LAW_HINT =
  "A structured identity names a law: collection törvény, its year and number. Pass any other act as a citation with the day it was signed.";

const UNDATED_DECREE_HINT =
  "Name the act with the day it was signed, as the gazette prints it: 123/2020. (IV. 30.) Korm. rendelet.";

/** The Work one Hungarian citation names; several, or none, name no Work. */
const readHungarianAct = (
  acts: readonly HungarianActDesignation[],
): CitedActRead => {
  const [act, ...others] = acts;
  if (act === undefined || others.length > 0) {
    return { type: "unknown" };
  }
  const eli = hungarianDesignationWorkEli(act);
  if (eli === null) {
    return act.kind === "numbered" && act.signed === null
      ? { type: "unknown", hint: UNDATED_DECREE_HINT }
      : { type: "unknown" };
  }
  return { type: "work", eli };
};

/**
 * Hungarian law: the Magyar Közlöny designation of an act (`2013. évi V.
 * törvény`, `123/2020. (IV. 30.) Korm. rendelet`) or a code's abbreviation
 * read for the citing date (`Ptk.`), and a section (`6:519. §`, `25/G. §`)
 * or article (`IV. cikk`) in the gazette's anchors.
 */
const HUNGARIAN_LAW_GRAMMAR: LawGrammar = {
  country: "HUN",
  readCitedAct: async ({ citation, citedOn }) =>
    await Promise.resolve(
      readHungarianAct(readHungarianActCitations(citation, citedOn)),
    ),
  readStructuredAct: ({ collection, year, number }) => {
    if (
      collection === undefined ||
      year === undefined ||
      number === undefined
    ) {
      return {
        type: "incomplete",
        missing: Object.entries({ collection, year, number }).flatMap(
          ([key, value]) => (value === undefined ? [key] : []),
        ),
      };
    }
    const law = readHungarianLawParts({ kind: collection, year, number });
    return law === null
      ? { type: "unknown", hint: STRUCTURED_LAW_HINT }
      : readHungarianAct([law]);
  },
  citedProvisions: sectionProvisions((section) =>
    readHungarianProvision(section).map(({ unit, designator }) => ({
      anchor: `${statuteAnchorKindPrefix(STATUTE_ANCHOR_SCHEMES.HUN, unit)}${designator}`,
      citedAnchor: undefined,
      section: `${designator}. ${unit === "section" ? "§" : "cikk"}`,
    })),
  ),
};

const US_STRUCTURED_LAW_HINT =
  "United States law has no year and number to name it by. Pass the citation as text: 42 U.S.C. § 1983 or 12 C.F.R. § 1026.18.";

const readUsAct = (cited: {
  citation: string;
  section: string | undefined;
}): CitedActRead => {
  const read = readUsLawCitation(cited);
  switch (read.type) {
    case "provision":
      return { type: "works", elis: read.elis };
    case "appendix":
      return { type: "whole_work", eli: read.eli, section: read.section };
    case "unparsed_section":
      return { type: "work", eli: read.eli };
    case "no_section":
      return { type: "incomplete", missing: ["section"] };
    case "unknown":
      return { type: "unknown", hint: read.hint };
    default:
      read satisfies never;
      return panic("Unknown United States citation read");
  }
};

/**
 * United States law: a section of the Code (`42 U.S.C. § 1983(a)`) or of the
 * federal regulations (`12 C.F.R. § 1026.18`), or a regulation's appendix
 * (`12 C.F.R. pt. 1026, Supp. I`). Each is a Work of its own, so the act and
 * the provision are read from the same words.
 */
const US_LAW_GRAMMAR: LawGrammar = {
  country: "USA",
  readCitedAct: async (cited) => await Promise.resolve(readUsAct(cited)),
  readStructuredAct: () => ({ type: "unknown", hint: US_STRUCTURED_LAW_HINT }),
  citedProvisions: ({ citation, section }) => {
    if (citation === undefined) {
      return null;
    }
    const read = readUsLawCitation({ citation, section });
    return read.type === "provision" ? [read.provision] : [];
  },
  provisionFiledUnder: usProvisionFiledUnder,
};

export const resolveCzechLaw = createLawResolver(
  gazetteLawGrammar(LAW_PROFILES.CZE),
);
export const resolveSlovakLaw = createLawResolver(
  gazetteLawGrammar(LAW_PROFILES.SVK),
);
export const resolveHungarianLaw = createLawResolver(HUNGARIAN_LAW_GRAMMAR);
export const resolveUsLaw = createLawResolver(US_LAW_GRAMMAR);

/** The resolver of a jurisdiction no law reader serves. */
export const unavailableLawResolver: LawResolver = async () =>
  await Promise.resolve({ status: "country_unavailable" });

export const LAW_RESOLVERS = {
  AUT: unavailableLawResolver,
  BRA: unavailableLawResolver,
  ESP: unavailableLawResolver,
  COE: unavailableLawResolver,
  CZE: resolveCzechLaw,
  EU: unavailableLawResolver,
  GBR: unavailableLawResolver,
  HUN: resolveHungarianLaw,
  ITA: unavailableLawResolver,
  POL: unavailableLawResolver,
  SVK: resolveSlovakLaw,
  USA: resolveUsLaw,
} as const satisfies Record<PublicCountry, LawResolver>;

type ResolveLawCitationOptions = {
  admission: LawReadAdmission;
  country: string;
  input: LawResolveInput;
};

export const resolveLawCitation = async ({
  admission: _admission,
  country: countryInput,
  input,
}: ResolveLawCitationOptions): Promise<LegalResolveResponse> => {
  const normalized = normalizeCountry(countryInput);
  if (!normalized.ok || !isPublicCountry(normalized.value.alpha3)) {
    return { status: "country_unavailable" };
  }
  if (
    PUBLIC_COUNTRY_CAPABILITIES[normalized.value.alpha3].legislation !==
    "admitted"
  ) {
    return { status: "country_unavailable" };
  }
  return await LAW_RESOLVERS[normalized.value.alpha3](input);
};
