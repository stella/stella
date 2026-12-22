import { panic } from "better-result";
/**
 * What a citation is doing: invoking authority, or naming the case's own
 * procedural history.
 *
 * A decision under review cites two very different things. It invokes
 * precedent — "srov. rozsudek Nejvyššího soudu ..." — and it names the
 * judgment it is reviewing, together with the first-instance file number,
 * in its recitals. Both are extracted as citations, but only the first is
 * an endorsement of authority.
 *
 * Conflating them costs twice over. Procedural references never resolve,
 * because first- and second-instance judgments are largely unpublished, so
 * counting them makes a working citator look broken. And if they reached
 * the citation graph they would inflate the authority of whatever happened
 * to be appealed, which is the opposite of what authority means.
 */

import {
  DECISION_DASH_CLASS_SOURCE,
  isPolishConstitutionalDocket,
  polishAdministrativeDocketOf,
  polishKioDocketKey,
} from "@stll/api-contract/decision-docket-grammar";
import {
  CITATION_PREFIX_SOURCE,
  stripCitationPrefix,
} from "@stll/legal-ast/citation-prefix";
import {
  DECISION_IDENTIFIER_TYPES,
  type DecisionIdentifierType,
} from "@stll/legal-ast/decision-identifier";
import { normalizeUnicode } from "@stll/text-normalize";

import {
  bareCitationKey,
  CZ_US_REPORT_SOURCE,
  CZECH_REPORTER_CITATION_SOURCE,
  decisionIdentifierTypeOfCitation,
  extractCitations,
  hungarianCitationForm,
} from "@/api/handlers/case-law/ingestion/citation-extractor";
import { isRecord } from "@/api/lib/type-guards";

import { CITATION_KIND, type CitationKind } from "./citation-kind-values";

export {
  CITATION_KIND,
  CITATION_KINDS,
  type CitationKind,
} from "./citation-kind-values";

/**
 * Registries of courts whose decisions are published as standalone
 * documents and therefore citable as authority. Everything else is
 * first- or second-instance, where a reference is almost always the
 * case's own history.
 *
 * The registry is a prior, not a verdict: a published lower-court
 * decision can be cited as authority (a regional judgment reported in
 * Sb. NSS), so context wins where it speaks.
 */
const AUTHORITY_REGISTRIES = new Set([
  // Czech Supreme Court
  "cdo",
  "tdo",
  "odo",
  "nd",
  // Supreme Court insolvency review, including grand-panel decisions.
  "nsčr",
  // The criminal register for a complaint for breach of law ("stížnost pro
  // porušení zákona", 7 Tz 62/90), which only the Supreme Court decides and
  // which it publishes. Its numbers are old (the remedy predates the 1993
  // split and is rare since), so a decision reaching for one is reaching for
  // settled authority, the tier the rest of this court's registers sit on.
  "tz",
  // Czech Supreme Court kolegium opinions ("stanoviska"): civil-and-
  // commercial (Cpjn 203/2010) and criminal (Tpjn 300/2017). A stanovisko is
  // issued to unify divergent practice, so it is authority by construction.
  // The citation extractor already recognises the bare `Cpjn`/`Tpjn` forms;
  // the registry reader below is what lets them reach this set.
  "cpjn",
  "tpjn",
  // The commercial kolegium's own opinion register, from before that
  // kolegium merged into the civil-and-commercial one. Historical: the
  // published set is tiny (Opjn 8/2006), but those opinions are still cited.
  "opjn",
  // Czech Supreme Administrative Court
  "as",
  "afs",
  "azs",
  "ads",
  "ars",
  "aps",
  "ao",
  "konf",
  // Constitutional courts
  "ús",
  "us",
  // Polish Supreme Court
  "csk",
  "ck",
  "czp",
  "uzp",
  "kzp",
  "cskp",
  // Polish Supreme Court legal-question resolutions ("uchwały") of the
  // labour chamber, the sibling of the `uzp`/`czp`/`kzp` marks already
  // listed. Cited with a Roman chamber prefix that drifts as chambers are
  // reorganised ("III PZP 1/21"), so only the mark itself is keyed on.
  "pzp",
  // Polish appellate courts ("sąd apelacyjny"), whose marks all carry the
  // `A` prefix: civil (`ACa`), criminal (`AKa`), social-insurance (`AUa`),
  // commercial (`AGa`) and labour (`APa`), each with a `z` sibling for the
  // interlocutory register ("zażalenie"). Second instance, so the paragraph
  // above would put them outside this set — but they are published in full
  // and cited as authority, which is what the prior is asking about. Their
  // own procedural history is the district and regional registers (`C`, `K`,
  // `U`, `GC`, `P`), which stay unlisted and so still fall through.
  //
  // The cost of listing them is the supreme-court decision that names the
  // appellate judgment it is reviewing: on the registry tier that now reads
  // as authority. The Polish recital cues below are what catch it one tier
  // earlier, which is where a statement about the case belongs.
  "aca",
  "aka",
  "aua",
  "aga",
  "apa",
  "acz",
  "akz",
  "auz",
  "agz",
  "apz",
  // Slovak Supreme Court. `cdo` is shared with the Czech Supreme Court and
  // is listed once, above.
  "sžo",
  "sž",
  "obdo",
  // Slovak grand chambers ("veľký senát"), which sit precisely to depart
  // from settled practice: the Supreme Court's civil and commercial ones
  // ("1VCdo/9/2025", "1VObdo/2/2026"), and the Supreme Administrative
  // Court's ("1 SVs 1/2021"). There is deliberately no criminal entry:
  // Slovak criminal law has no veľký senát, and the unifying senates that
  // stand in for it have published nothing to cite yet.
  "vcdo",
  "vobdo",
  "svs",
]);

/**
 * The Kúria's registers whose decisions are published and cited as
 * authority: the review registers of its civil, commercial, criminal, labour
 * and administrative chambers, and the uniformity panel's. Kept apart from
 * `AUTHORITY_REGISTRIES` because the Hungarian registry is read by the
 * Hungarian docket grammar, not by `registryOf`, and a mark in one set says
 * nothing about the same letters in the other. The appeal registers (`Pf`,
 * `Gf`, `Bf`) are absent: the regional courts of appeal use them too, and a
 * Kúria decision reaches them as the judgment under review.
 */
const HUNGARIAN_AUTHORITY_REGISTRIES = new Set([
  "pfv",
  "gfv",
  "bfv",
  "mfv",
  "kfv",
  "jpe",
]);

/** A CJEU docket ("C-73/12"), a soft hyphen read as its dash. */
const CJEU_DOCKET_START = new RegExp(
  String.raw`^[CTF]\s*[${DECISION_DASH_CLASS_SOURCE}\u00AD]`,
  "u",
);

/**
 * An ECLI or a CJEU docket, read by the citation scanner as one reference
 * covering the whole text. Both name a published decision.
 */
const isPublishedIdentifier = (text: string): boolean =>
  (CJEU_DOCKET_START.test(text) ||
    decisionIdentifierTypeOfCitation(text) ===
      DECISION_IDENTIFIER_TYPES.ECLI) &&
  extractCitations([{ index: 0, text }]).at(0)?.citationText === text;

/**
 * The registry tier: whether the cited court's publication status makes the
 * citation authority. A Hungarian published designation (a reporter entry, a
 * uniformity decision, an opinion, a Constitutional Court decision) is
 * authority by being published.
 *
 * Polish administrative-court dockets are read by their own grammar rather
 * than by `registryOf`: a regional court's mark is two tokens, a register and
 * a seat ("I SA/Wa 123/20"), and an NSA mark shares its letters with
 * common-court registers that differ only in case ("II GZ 15/04" against a
 * regional court's "XXIII Gz 12/20"). Both tiers publish their decisions in
 * full and are cited as authority; the judgment an NSA decision reviews is
 * named in its recitals, where the cues below catch it first.
 *
 * The Constitutional Tribunal and the National Appeal Chamber (KIO) publish
 * every ruling and have no instance below them that a citation could be
 * naming as history, so their dockets are authority by being theirs.
 */
const isAuthorityByRegistry = (citationText: string): boolean => {
  const hungarian = hungarianCitationForm(citationText);
  if (hungarian === null) {
    const caseNumber = stripCitationPrefix(citationText);
    if (
      polishAdministrativeDocketOf(caseNumber) !== null ||
      isPolishConstitutionalDocket(caseNumber) ||
      polishKioDocketKey(caseNumber) !== null ||
      isPublishedIdentifier(caseNumber)
    ) {
      return true;
    }
    const registry = registryOf(caseNumber);
    return registry !== null && AUTHORITY_REGISTRIES.has(registry);
  }
  switch (hungarian.type) {
    case "published":
      return true;
    case "docket":
      return HUNGARIAN_AUTHORITY_REGISTRIES.has(hungarian.registry);
    default: {
      hungarian satisfies never;
      return panic(`Unhandled Hungarian citation form: ${String(hungarian)}`);
    }
  }
};

/**
 * Phrases that mark the recitals: the appeal, the judgment under review,
 * the court below. Deliberately morphological stems rather than whole
 * words — Czech, Slovak and Polish all inflect heavily, and matching stems
 * keeps one list working across cases.
 *
 * The Polish pair is `zaskarżon` (the judgment "under appeal", in whatever
 * case the sentence puts it) and `od\s+wyroku` (what an appeal or a
 * cassation is brought *from*). `sygn. akt` is not here and should not be:
 * it is the citation prefix itself and appears on authority and recital
 * alike, so it would push every Polish citation with a spelled-out prefix
 * onto this side of the tie.
 */
const PROCEDURAL_CUE =
  /napaden|proti\s+(?:rozsudk|usnesen)|odvol[áa]n|dovol[áa]n[íi]\s+(?:žalovan|žalobc)|soud[ue]?\s+prvn[íi]ho\s+stupn|řízen[íi]\s+veden\p{Ll}*\s+pod|prvostupňov|potvrdil|zrušil\s+a\s+vr[áa]til|vedl[ei]?\s+u\s+|pobočka\s+v|v\s+konan[íi]\s+veden[oe]m|veden[eé]j\s+\p{L}+\s+s[úu]dom\s+pod|postupom\s+(?:okresn|krajsk|najvyšš)|a\s+takto\s+rozhodol|zaskarżon|od\s+wyroku/iu;

/**
 * Phrases that mark an authority being invoked. `srov.` (compare) and
 * `viz` (see) are the strongest: they exist only to point at precedent.
 * Slovak spells its verbs with `š` (`konštatoval`), so the stems are listed
 * per language; a recital cue next to one of these is a tie, and the
 * registry decides.
 *
 * Polish contributes its own two pointing abbreviations (`por.`, `zob.`),
 * the three ways it says "likewise" (`tak też`, `podobnie`, `zgodnie z`),
 * the coordinate that introduces a cited holding (`w wyroku z dnia`,
 * `w uchwale`), and the two stems the settled-case-law formula is built on
 * (`ugruntowan`, `utrwalon` — "ugruntowane orzecznictwo", "utrwalona linia
 * orzecznicza"), the counterpart of the `ustálen` already listed for Czech.
 *
 * A `nález Ústavního soudu` is a constitutional judgment on the merits, and
 * a decision reaches for one to say what the constitution requires: the
 * phrase is the invocation, whether or not a pointing verb introduces it
 * ("(nález Ústavního soudu sp. zn. I. ÚS 1135/17, ze dne 1. 11. 2017)").
 *
 * Czech and Slovak also point with `poukazuje na` / `poukázal na`, but the
 * verb alone means only "points out", and a party points out the judgment
 * under review as readily as a precedent. The cue is the whole phrase -
 * pointing at a *decision* - so the word naming the document is what carries
 * it ("poukazuje na usnesení Nejvyššího soudu sp. zn. 3 Tdo 759/2020").
 * Where the same sentence also names the case's own history the two cue sets
 * tie, as they should, and the registry decides.
 */
const PRECEDENT_CUE =
  /srov\.|srovnej|viz\s|judikat|ust[áa]len|pr[áa]vn[íi]\s+n[áa]zor|dovodil|vyslovil|kon[sš]tatoval|st[áa]l[áa]\s+praxe|ve\s+sv[ée]m\s+rozhodnut|n[áa]lez\p{Ll}*\s+[ÚU]stavn|pouk[áa]z\p{Ll}*\s+(?:i\s+)?na\s+(?:\p{L}+\s+){0,2}(?:usnesen|rozhodnut|rozsudek|rozsudok|n[áa]lez|stanovisk|judik)|porov\.|pozri|obdobne|vo\s+svojom\s+rozhodnut|v\s+s[úu]lade\s+s|por\.|zob\.|tak\s+też|podobnie|zgodnie\s+z|w\s+wyroku\s+z\s+dnia|w\s+uchwale|ugruntowan|utrwalon/iu;

const sentenceSegmenter = new Intl.Segmenter("und", {
  granularity: "sentence",
});
const citationPrefixes = new RegExp(CITATION_PREFIX_SOURCE, "giu");
const pointingCues = new RegExp(PRECEDENT_CUE.source, "giu");
const maskPeriods = (text: string): string => text.replaceAll(".", "·");

const FOLLOWING_REPORTER_ENTRY = new RegExp(
  String.raw`^\s*[,(\[]?\s*(?:${CZ_US_REPORT_SOURCE}|${CZECH_REPORTER_CITATION_SOURCE})`,
  "iu",
);

/**
 * Whether any mention of the citation carries its reporter entry:
 * `III. ÚS 359/05 (U 22/38 SbNU 579)`. A court reports its rulings to be
 * relied on, and a sentence cue next to the entry may be about something else
 * entirely, as `v napadeném rozhodnutí` is in a statement of general doctrine.
 * Only the entry printed directly after the citation speaks for it.
 */
const printedWithReporterEntry = (
  citationText: string,
  context: string,
): boolean => {
  const text = normalizeUnicode(context, "NFC");
  const bare = stripCitationPrefix(normalizeUnicode(citationText, "NFC"));
  for (
    let start = text.indexOf(bare);
    start !== -1;
    start = text.indexOf(bare, start + 1)
  ) {
    const startsCleanly = !/[\p{L}\p{N}]/u.test(text.charAt(start - 1));
    if (
      startsCleanly &&
      FOLLOWING_REPORTER_ENTRY.test(text.slice(start + bare.length))
    ) {
      return true;
    }
  }
  return false;
};

/** Keep legal abbreviations and docket punctuation from becoming boundaries. */
const citingSentence = (citationText: string, context: string): string => {
  const text = normalizeUnicode(context, "NFC");
  // Whitespace around the span is not the citation: read as part of it, it
  // would reach into the sentence before and borrow that sentence's cues.
  const printed = normalizeUnicode(citationText, "NFC").trim();
  const bare = stripCitationPrefix(printed);
  const exactStart = text.indexOf(printed);
  const start = exactStart === -1 ? text.indexOf(bare) : exactStart;
  // Some callers supply an already isolated sentence without its number.
  if (start === -1) {
    return text;
  }
  const length = exactStart === -1 ? bare.length : printed.length;
  const end = start + length;
  const masked = (
    text.slice(0, start) +
    maskPeriods(text.slice(start, end)) +
    text.slice(end)
  )
    .replace(citationPrefixes, maskPeriods)
    .replace(pointingCues, maskPeriods)
    .replace(/(?<![\d/])\d{1,2}\.(?=\s+\d)/gu, maskPeriods)
    .replace(/\b(?:např|odst|Sb|rozh|obč|r)\./giu, maskPeriods);
  // Masking preserves UTF-16 offsets; return the original wording for cues.
  // A span the segmenter still splits (a line break or `!` inside it) reads as
  // every sentence it overlaps.
  let from: number | null = null;
  let to = end;
  for (const sentence of sentenceSegmenter.segment(masked)) {
    const sentenceEnd = sentence.index + sentence.segment.length;
    if (sentenceEnd <= start) {
      continue;
    }
    from ??= sentence.index;
    to = sentenceEnd;
    if (sentenceEnd >= end) {
      break;
    }
  }
  return text.slice(from ?? start, to);
};

/**
 * The registry token of a case number: `21 Cdo 1234/2020` -> `cdo`.
 *
 * Most marks are preceded by a chamber number, Roman or Arabic. Some are
 * not: a Czech kolegium opinion is `Cpjn 203/2010`, with no chamber at all,
 * because the whole kolegium issued it. That form is read last and only when
 * the digits of the case number follow it directly, so it cannot pick a word
 * out of ordinary prose. It never promotes on its own either: an unlisted
 * mark still falls through to procedural, exactly as a null did.
 *
 * The mark is matched as `\p{L}`, the same class the citation extractor
 * uses. The `Á-Ž`/`á-ž` ranges this used to spell out are code-point ranges,
 * not letter ranges: they overlap each other and take in `×` and `÷`, which
 * sit between the accented blocks. Whatever they match is looked up in a
 * closed set, so the sloppiness never promoted anything, but there is no
 * reason for two spellings of "a letter" in one file.
 */
const registryOf = (rawCitationText: string): string | null => {
  // A mark is not a letter: `\p{L}` reads a decomposed "Ú" (U+0055 U+0301)
  // as a bare "U", and the Constitutional Court's registry then looks like
  // an unlisted one. Publishers serve both normalization forms and the
  // document text keeps whichever it was served, so the reading composes
  // first. Only this lookup key is folded; nothing stored is touched.
  const citationText = normalizeUnicode(rawCitationText, "NFC");
  const roman = /^\s*[IVX]+\.?\s*(?<reg>\p{L}{1,5})/u.exec(citationText);
  const arabic = /^\s*\d{1,3}\s*(?<reg>\p{L}{1,6})/u.exec(citationText);
  const us = /ÚS|US/u.exec(citationText);
  const bare = /^\s*(?<reg>\p{L}{2,6})\.?\s+\d/u.exec(citationText);
  const raw =
    roman?.groups?.["reg"] ??
    arabic?.groups?.["reg"] ??
    us?.[0] ??
    bare?.groups?.["reg"];
  return raw === undefined ? null : raw.toLowerCase();
};

/**
 * Case numbers the publisher itself names as this decision's procedural
 * history — SAOS `lowerCourtJudgments`, for instance. Canonical keys, so
 * they compare against a citation's own key regardless of how either side
 * spells the number.
 *
 * This is the only evidence that is not inference: the court is stating
 * which judgments the case passed through. Where it exists it settles the
 * question, and the cues below never get consulted.
 */
export type ProceduralKeys = ReadonlySet<string>;

export type ClassifyCitationInput = {
  language?: string | undefined;
  /** A printed number may be pinned to the ECLI following a joined group. */
  identifierType?: DecisionIdentifierType | undefined;
  /** The citation as it appears, prefix and all. */
  citationText: string;
  /** Text around the citation; null when it could not be located. */
  context: string | null;
  /** The citation under `bareCitationKey`, for comparing against publisher keys. */
  citationKey?: string | null | undefined;
  /** Publisher-declared procedural history; see `ProceduralKeys`. */
  proceduralKeys?: ProceduralKeys | undefined;
};

/** Which tier of evidence decided a classification. */
export const CITATION_KIND_EVIDENCE = {
  /** The publisher named this judgment as the case's own history. */
  PUBLISHER: "publisher",
  /** The citation is printed with its entry in a court's reporter. */
  REPORTER: "reporter",
  /** The surrounding sentence carried exactly one of the two cue sets. */
  CONTEXT: "context",
  /** Neither spoke; the cited court's publication status decided. */
  REGISTRY: "registry",
  /** The citing language has no cue rules. */
  NO_CUES: "no_cues",
  /** No court could be read from the case number. */
  UNKNOWN_COURT: "unknown_court",
} as const;

type CitationKindEvidence =
  (typeof CITATION_KIND_EVIDENCE)[keyof typeof CITATION_KIND_EVIDENCE];

export type CitationKindVerdict = {
  kind: CitationKind;
  evidence: CitationKindEvidence;
};

// Unlabelled diagnostic samples retain the combined cue reader. A known
// language without cues cannot supply evidence of procedural history.
const hasCues = (language: string | undefined) =>
  language === undefined || /^(?:cs|sk|pl)(?:-|$)/iu.test(language);

const contextSignals = (context: string | null) => ({
  procedural: context !== null && PROCEDURAL_CUE.test(context),
  precedent: context !== null && PRECEDENT_CUE.test(context),
});

/** Shared diagnostics for offline review; keep cue and registry rules here. */
export const citationKindSignals = (input: ClassifyCitationInput) => ({
  ...contextSignals(hasCues(input.language) ? input.context : null),
  registryKind:
    input.identifierType === DECISION_IDENTIFIER_TYPES.ECLI ||
    isAuthorityByRegistry(input.citationText)
      ? CITATION_KIND.PRECEDENT
      : CITATION_KIND.PROCEDURAL,
});

/**
 * Classification with the reason attached.
 *
 * Evidence in descending order of authority: what the publisher declares,
 * then what the surrounding sentence says, then whether the cited court
 * publishes at all. Each step only runs because the one above it was
 * silent.
 */
export const classifyCitationVerdict = ({
  language,
  identifierType,
  citationText,
  context,
  citationKey,
  proceduralKeys,
}: ClassifyCitationInput): CitationKindVerdict => {
  // The publisher's own account of the case's history outranks anything
  // read out of the prose: it is a statement, not a reading of one.
  if (
    citationKey !== null &&
    citationKey !== undefined &&
    proceduralKeys?.has(citationKey) === true
  ) {
    return {
      kind: CITATION_KIND.PROCEDURAL,
      evidence: CITATION_KIND_EVIDENCE.PUBLISHER,
    };
  }

  if (context !== null && printedWithReporterEntry(citationText, context)) {
    return {
      kind: CITATION_KIND.PRECEDENT,
      evidence: CITATION_KIND_EVIDENCE.REPORTER,
    };
  }

  if (context !== null && hasCues(language)) {
    const { procedural, precedent } = contextSignals(
      citingSentence(citationText, context),
    );
    if (procedural !== precedent) {
      return {
        kind: procedural ? CITATION_KIND.PROCEDURAL : CITATION_KIND.PRECEDENT,
        evidence: CITATION_KIND_EVIDENCE.CONTEXT,
      };
    }
  }

  if (
    identifierType === DECISION_IDENTIFIER_TYPES.ECLI ||
    isAuthorityByRegistry(citationText)
  ) {
    return {
      kind: CITATION_KIND.PRECEDENT,
      evidence: CITATION_KIND_EVIDENCE.REGISTRY,
    };
  }
  // A registry decides only a court it can name, in any citing language. An
  // unread court stays visible: with only two storage kinds that keeps the
  // reference discoverable and says nothing about agreement, which the
  // polarity reader decides.
  if (
    hungarianCitationForm(citationText) === null &&
    registryOf(stripCitationPrefix(citationText)) === null
  ) {
    return {
      kind: CITATION_KIND.PRECEDENT,
      evidence: hasCues(language)
        ? CITATION_KIND_EVIDENCE.UNKNOWN_COURT
        : CITATION_KIND_EVIDENCE.NO_CUES,
    };
  }
  return {
    kind: CITATION_KIND.PROCEDURAL,
    evidence: CITATION_KIND_EVIDENCE.REGISTRY,
  };
};

export const classifyCitation = (input: ClassifyCitationInput): CitationKind =>
  classifyCitationVerdict(input).kind;

/**
 * How the heuristics would have classified this citation with the
 * publisher's account withheld.
 *
 * Where a publisher states a case's procedural history, that statement is
 * a free label for the tiers below it — and the only way to know whether
 * the cue lists work on sources that publish no such list. The comparison
 * is one-sided: a publisher naming a judgment proves it *is* procedural,
 * but its silence proves nothing, so this measures how much of the known
 * procedural set the heuristics recover, never how much they over-call.
 */
export const classifyWithoutPublisher = (
  input: ClassifyCitationInput,
): CitationKindVerdict =>
  classifyCitationVerdict({
    citationText: input.citationText,
    identifierType: input.identifierType,
    language: input.language,
    context: input.context,
  });

/**
 * Case numbers a publisher names as the decision's own procedural history.
 *
 * Only fields that mean exactly that are read. `referencedCourtCases` is
 * deliberately excluded: it is the publisher's list of authorities the
 * decision cites, which is the opposite claim.
 */
const PROCEDURAL_METADATA_FIELDS = ["lowerCourtJudgments"] as const;

/** Publishers list these either as bare strings or as `{ caseNumber }`. */
const caseNumberOf = (entry: unknown): string | null => {
  if (typeof entry === "string") {
    return entry;
  }
  if (!isRecord(entry)) {
    return null;
  }
  const caseNumber = entry["caseNumber"];
  return typeof caseNumber === "string" ? caseNumber : null;
};

export const proceduralKeysFromMetadata = (
  metadata: Record<string, unknown> | null | undefined,
  toKey: (caseNumber: string) => string,
): ProceduralKeys => {
  const keys = new Set<string>();
  if (!metadata) {
    return keys;
  }
  for (const field of PROCEDURAL_METADATA_FIELDS) {
    const value = metadata[field];
    if (!Array.isArray(value)) {
      continue;
    }
    for (const entry of value) {
      const caseNumber = caseNumberOf(entry);
      if (caseNumber === null) {
        continue;
      }
      const key = toKey(caseNumber);
      if (key.length > 0) {
        keys.add(key);
      }
    }
  }
  return keys;
};

/**
 * The publisher's own statement of the case's procedural history, where it
 * supplies one, as the keys citation classification consults before any
 * heuristic. The writer and a replay's reading derive them here alike; the
 * keys are compared, never stored.
 */
export const decisionProceduralKeys = (
  metadata: Record<string, unknown> | null | undefined,
): ProceduralKeys =>
  proceduralKeysFromMetadata(metadata, (caseNumber) =>
    bareCitationKey(caseNumber),
  );
