// parser-output-unchanged: Map and own-property refactor preserves identical runtime output
/**
 * Read the Cellar branch notice the Publications Office serves for one CJEU
 * work, negotiated into one expression's language.
 *
 * The notice is the repository's own record of the decision, and it is the
 * only surface stating the judge-rapporteur, the Advocate General, the
 * publisher's cited-works list, the referring national judgment and the two
 * classification trees. The XHTML manifestation states none of them: they are
 * not in the decision's text.
 *
 * Three scopes, and keeping them apart is the whole of the reading:
 *
 *   NOTICE/WORK          the decision, shared by all 24 language rows
 *   NOTICE/EXPRESSION    this row's language alone (title, docket wording)
 *   NOTICE/MANIFESTATION one per format of that expression
 *
 * Only the direct children of those three are read. `WORK` also carries an
 * `EMBEDDED_NOTICE` per expression and per cited work, and a reader that
 * descended into them would attribute another work's facts to this one.
 *
 * Concept elements carry both an authority code (`OP-CODE`/`IDENTIFIER`) and
 * a `PREFLABEL` rendered in the negotiated language. Anything a row is
 * grouped or searched by is read from the code: the same work answers 24
 * notices, and a label read as the court would file one judgment under 24
 * different courts.
 */

import { Result } from "better-result";
import * as slimdom from "slimdom";

import { load } from "@stll/html";
import type * as cheerio from "@stll/html";
import type { Element } from "@stll/html/nodes";
import { Temporal } from "@stll/time";

/**
 * Whether the notice is one whole branch notice: well-formed XML under the
 * XML specification (one root, every element closed, nothing after the
 * root), a `NOTICE` of type `branch` at the root, and exactly one `WORK`
 * directly under it. The lenient reader used for the facts accepts damaged
 * markup, so it cannot tell an empty relation list from a lost one.
 */
const isWholeBranchNotice = (xml: string): boolean => {
  const parsed = Result.try(() => slimdom.parseXmlDocument(xml));
  if (parsed.isErr()) {
    return false;
  }
  const root = parsed.value.documentElement;
  return (
    root?.localName === "NOTICE" &&
    root.getAttribute("type") === "branch" &&
    root.children.filter((child) => child.localName === "WORK").length === 1
  );
};

/** The three scopes a branch notice states facts at. */
const ECJ_NOTICE_SCOPE = {
  WORK: "WORK",
  EXPRESSION: "EXPRESSION",
  MANIFESTATION: "MANIFESTATION",
} as const;

/**
 * The two `EMBEDDED_NOTICE` containers under `WORK` whose contents describe
 * this decision rather than another work: the Reports-of-Cases container it
 * is published in, and the case file it belongs to.
 */
const EMBEDDED_WORK_CONTAINERS = [
  "WORK_PART_OF_WORK",
  "WORK_PART_OF_DOSSIER",
] as const;

/** A concept chain as the notice nests it: one level per `_N` suffix. */
type EcjNoticeConcept = {
  /** The authority code, stable across the 24 negotiated languages. */
  code: string;
  /** The label in the notice's own language. */
  label: string;
};

export type EcjNoticeManifestation = {
  type: string;
  uri: string;
};

/**
 * What one branch notice states about the decision and about the expression
 * it was negotiated for.
 *
 * Every field is optional: the notice is a record of what the Office holds,
 * and an older decision carries a fraction of what a recent one does.
 */
export type EcjNoticeFacts = {
  celex: readonly string[];
  ecli: readonly string[];
  /** Corporate-body code of the court that gave the decision (`CJ`, `GCEU`). */
  courtCode: readonly string[];
  /** CELEX document-type letters (`CJ`, `TJ`, `CC`, `CO`). */
  celexType: readonly string[];
  /** The resource-type label, as the notice renders it (`Judgment`). */
  form: readonly EcjNoticeConcept[];
  /** Whether the Office holds this record as definitive or as provisional. */
  recordVersion: readonly string[];
  /**
   * When the Office last changed the work's record, as a UTC instant with
   * milliseconds. The notice prints it in Brussels time, whose offset changes
   * over the year, so the printed texts do not sort by time. Undefined unless
   * the notice is one whole branch notice, as for `reviewRelations.work`, and
   * its work states exactly one valid instant.
   */
  modifiedAt: string | undefined;
  decisionDate: readonly string[];
  lodgedOn: readonly string[];
  /** Country the request originates in, as a label. */
  referringCountry: readonly EcjNoticeConcept[];
  /** Authority code of the authentic language, which is not this row's. */
  procedureLanguage: readonly EcjNoticeConcept[];
  reviewRelations: {
    /**
     * The CELEX of the work these relations were read from. Empty unless
     * the notice is one whole, well-formed branch notice of one work, so a
     * damaged notice cannot state that there are no relations.
     */
    work: readonly string[];
    confirms: readonly string[];
    declaresVoid: readonly string[];
    amends: readonly string[];
  };
  procedureType: readonly EcjNoticeConcept[];
  /** Who filed observations, as the notice labels them. */
  observations: readonly string[];
  rapporteur: readonly string[];
  advocateGeneral: readonly string[];
  /** The referring court, its chamber, date and national docket, as prose. */
  nationalJudgment: readonly string[];
  /** CELEX numbers of the instruments the decision interprets. */
  interprets: readonly string[];
  /** CELEX numbers of every work the decision cites. */
  citedWorks: readonly string[];
  /** Numbered bibliography of notes about the decision. */
  doctrine: readonly string[];
  subjectMatter: readonly EcjNoticeConcept[];
  caseLawSubjectMatter: readonly EcjNoticeConcept[];
  /** The Répertoire chain, deepest level last. */
  caseLawDirectory: readonly EcjNoticeConcept[];
  /** The revised Répertoire chain, same shape and a different tree. */
  caseLawDirectoryNew: readonly EcjNoticeConcept[];
  publishedInReports: readonly boolean[];
  /** The electronic Reports of Cases coordinates. */
  reportsReference: Readonly<Record<string, readonly string[]>>;
  /** The Official Journal C-series communication announcing the decision. */
  ojNotice: readonly string[];
  /** The case file grouping judgment, opinion and abstract (`case:C-128/22`). */
  dossier: readonly string[];
  /** Sibling CELEX numbers of the same case event. */
  caseEventWorks: readonly string[];
  /** CELEX of the `_RES` abstract work, where the Office published one. */
  abstractCelex: readonly string[];
  /**
   * The decision's label line (court, formation and date) from each title the
   * notice states: the first part of the Office's `#`-joined record. A record
   * whose label slot is empty or over the label bound gives no title.
   */
  title: readonly string[];
  /**
   * The Office's title record as stated, label, parties, referring court,
   * subject chain and case designation joined by `#`, in the negotiated
   * language.
   */
  noticeTitle: readonly string[];
  /** The parties as the notice states them on their own (`A v B`). */
  parties: readonly string[];
  /** The publisher's own docket wording, in the negotiated language. */
  caseIdentifier: readonly string[];
  /** Every format of this expression, so a later fetch needs no query. */
  manifestations: readonly EcjNoticeManifestation[];
  /**
   * Every language expression the Office holds for this work, and the formats
   * each is published in: the work's own language manifest. A row is one
   * expression, so this is what says which other rows the work should have.
   */
  workExpressions: readonly EcjWorkExpression[];
};

/** One language expression of the work, as the notice embeds it. */
type EcjWorkExpression = {
  /** The language authority code as the Office states it (`DEU`). */
  language: string;
  /** Manifestation types the expression is published in, sorted. */
  formats: readonly string[];
};

type Selection = cheerio.Cheerio<Element>;

const textOf = (selection: Selection): string | undefined => {
  const value = selection.first().text().trim();
  return value.length > 0 ? value : undefined;
};

const textValues = (
  $: cheerio.CheerioAPI,
  selection: Selection,
): readonly string[] =>
  selection
    .children("VALUE")
    .toArray()
    .map((element) => $(element).text().trim())
    .filter((value) => value.length > 0);

/**
 * Direct children of `parent` with this tag, and nothing an
 * `EMBEDDED_NOTICE` below it repeats.
 */
const children = (parent: Selection, tag: string): Selection =>
  parent.children(tag);

/** The authority code and label of a `type="concept"` child. */
const concepts = (
  $: cheerio.CheerioAPI,
  parent: Selection,
  tag: string,
): readonly EcjNoticeConcept[] => {
  const values: EcjNoticeConcept[] = [];
  for (const element of children(parent, tag).toArray()) {
    const node = $(element);
    const code = textOf(node.children("IDENTIFIER"));
    if (code !== undefined) {
      values.push({
        code,
        label: textOf(node.children("PREFLABEL")) ?? code,
      });
    }
  }
  return values;
};

const sameAsIdentifiers = (
  $: cheerio.CheerioAPI,
  parent: Selection,
  tag: string,
  scheme: string,
): readonly string[] => {
  const identifiers: string[] = [];
  for (const link of children(parent, tag).toArray()) {
    for (const uri of $(link).children("SAMEAS").children("URI").toArray()) {
      const node = $(uri);
      if (textOf(node.children("TYPE")) !== scheme) {
        continue;
      }
      const identifier = textOf(node.children("IDENTIFIER"));
      if (identifier !== undefined) {
        identifiers.push(identifier);
      }
    }
  }
  return identifiers;
};

/**
 * A `concept_level` chain, ordered from the broadest level to the narrowest.
 *
 * The notice lists the levels in no particular order and names each by its
 * own `_N` element, so the depth is read off the element name rather than off
 * document order.
 */
const conceptChain = (
  $: cheerio.CheerioAPI,
  parent: Selection,
  tag: string,
): readonly EcjNoticeConcept[] => {
  const deepest = new Map<number, EcjNoticeConcept>();
  for (const group of children(parent, tag).toArray()) {
    for (const level of $(group).children().toArray()) {
      const match = /_(?<depth>\d+)$/u.exec(level.tagName.toUpperCase());
      const depth = match?.groups?.["depth"];
      const node = $(level);
      const code = textOf(node.children("IDENTIFIER"));
      if (depth === undefined || code === undefined) {
        continue;
      }
      deepest.set(Number.parseInt(depth, 10) * 1000 + deepest.size, {
        code,
        label: textOf(node.children("PREFLABEL")) ?? code,
      });
    }
  }
  return [...deepest.entries()]
    .toSorted(([left], [right]) => left - right)
    .map(([, value]) => value);
};

/** Values of every `type="data"` child with this tag. */
const dataValues = (
  $: cheerio.CheerioAPI,
  parent: Selection,
  tag: string,
): readonly string[] => {
  const values: string[] = [];
  for (const element of children(parent, tag).toArray()) {
    values.push(...textValues($, $(element)));
  }
  return values;
};

/** A calendar year from 0001 to 9999, the years a stored timestamp reads. */
const FOUR_DIGIT_YEAR = /^(?!0000)\d{4}-/u;

/**
 * The one instant these values state, in UTC, or undefined. An extended ISO
 * year (`+010000`, `-000001`) is no date the Office can have changed a
 * record on, so it states none.
 */
const soleInstant = (values: readonly string[]): string | undefined => {
  const [value] = values;
  if (value === undefined || values.length !== 1) {
    return undefined;
  }
  const instant = Result.try(() =>
    Temporal.Instant.from(value).toString({ fractionalSecondDigits: 3 }),
  ).unwrapOr(undefined);
  return instant !== undefined && FOUR_DIGIT_YEAR.test(instant)
    ? instant
    : undefined;
};

/** Labels of every `type="concept"` child with this tag. */
const conceptLabels = (
  $: cheerio.CheerioAPI,
  parent: Selection,
  tag: string,
): readonly string[] => {
  const labels: string[] = [];
  for (const element of children(parent, tag).toArray()) {
    const node = $(element);
    const label = textOf(node.children("PREFLABEL"));
    if (label !== undefined) {
      labels.push(label);
    }
  }
  return labels;
};

/**
 * The person an agent link names.
 *
 * The Office states the agent twice — as an embedded notice carrying the
 * printed name, and as a cellar URI. The embedded notice may state multiple
 * names.
 */
const agentNames = (
  $: cheerio.CheerioAPI,
  parent: Selection,
  tag: string,
): readonly string[] => {
  const names: string[] = [];
  for (const link of children(parent, tag).toArray()) {
    for (const agentName of $(link)
      .find("EMBEDDED_NOTICE > AGENT > AGENT_NAME")
      .toArray()) {
      names.push(...textValues($, $(agentName)));
    }
  }
  return names;
};

/**
 * The court, from the corporate body the work was created by.
 *
 * `WORK_CREATED_BY_AGENT` is stated twice with different meanings: once as a
 * link to the Advocate General, and once as a concept naming the court. Only
 * the concept form carries an authority code, which is what tells them apart
 * without reading a label the notice translates.
 */
const courtCodes = (
  $: cheerio.CheerioAPI,
  work: Selection,
): readonly string[] => {
  const codes: string[] = [];
  for (const element of work.children("WORK_CREATED_BY_AGENT").toArray()) {
    const node = $(element);
    if (textOf(node.children("URI").children("TYPE")) !== "corporate-body") {
      continue;
    }
    const code = textOf(node.children("IDENTIFIER"));
    if (code !== undefined) {
      codes.push(code);
    }
  }
  return codes;
};

/** The Reports-of-Cases coordinates, from the container work the notice embeds. */
const reportsReference = (
  $: cheerio.CheerioAPI,
  work: Selection,
): Readonly<Record<string, readonly string[]>> => {
  const container = work.find("WORK_PART_OF_WORK > EMBEDDED_NOTICE > WORK");
  const reference = new Map<string, string[]>();
  for (const element of container.children().toArray()) {
    const tag = element.tagName.toUpperCase();
    if (!tag.startsWith("CONTAINER_CASE-LAW_")) {
      continue;
    }
    const values = textValues($, $(element));
    if (values.length > 0) {
      const key = tag.slice("CONTAINER_CASE-LAW_".length);
      const existing = reference.get(key);
      if (existing === undefined) {
        reference.set(key, [...values]);
      } else {
        existing.push(...values);
      }
    }
  }
  return Object.fromEntries(reference);
};

/** The `<national_judgement>` fragment, with its escaped markup stripped. */
const nationalJudgment = (raw: string | undefined): string | undefined => {
  if (raw === undefined) {
    return undefined;
  }
  const text = raw
    .replaceAll(/<\/?[a-z_]+>/giu, " ")
    .replaceAll(/\s+/gu, " ")
    .trim();
  return text.length > 0 ? text : undefined;
};

const noticeManifestations = (
  $: cheerio.CheerioAPI,
): readonly EcjNoticeManifestation[] => {
  const manifestations: EcjNoticeManifestation[] = [];
  for (const element of $("NOTICE > MANIFESTATION").toArray()) {
    const node = $(element);
    const type =
      textOf(node.children("MANIFESTATION_TYPE").children("VALUE")) ??
      node.attr("manifestation-type");
    const uri = textOf(node.children("URI").children("VALUE"));
    if (type !== undefined && uri !== undefined) {
      manifestations.push({ type, uri });
    }
  }
  return manifestations;
};

/**
 * The work's language expressions, from `WORK_HAS_EXPRESSION`: one entry per
 * language, with the union of the formats stated for it. Read from the
 * authority code rather than the label, which the notice translates into the
 * negotiated language. Sorted, so every row of one work states one value.
 */
const workExpressions = (
  $: cheerio.CheerioAPI,
  work: Selection,
): readonly EcjWorkExpression[] => {
  const formatsByLanguage = new Map<string, Set<string>>();
  for (const embedded of work
    .children("WORK_HAS_EXPRESSION")
    .children("EMBEDDED_NOTICE")
    .toArray()) {
    const notice = $(embedded);
    const language = textOf(
      notice
        .children("EXPRESSION")
        .children("EXPRESSION_USES_LANGUAGE")
        .children("IDENTIFIER"),
    );
    if (language === undefined) {
      continue;
    }
    const formats = formatsByLanguage.get(language) ?? new Set<string>();
    for (const manifestation of notice.children("MANIFESTATION").toArray()) {
      const node = $(manifestation);
      const type =
        textOf(node.children("MANIFESTATION_TYPE").children("VALUE")) ??
        node.attr("manifestation-type");
      if (type !== undefined) {
        formats.add(type);
      }
    }
    formatsByLanguage.set(language, formats);
  }
  return [...formatsByLanguage]
    .toSorted(([left], [right]) => (left < right ? -1 : 1))
    .map(([language, formats]) => ({
      language,
      formats: [...formats].toSorted(),
    }));
};

/** The longest label line a title holds, in code points. */
export const NOTICE_TITLE_LABEL_MAX_CODE_POINTS = 1000;

/**
 * The label line of one Office title record: the part before its first `#`
 * (`Order of the Court of 6 October 2026.`), as printed. A record with no
 * `#` is all label. The label is absent when that part has no text, so an
 * empty label slot never promotes the parties after it, and when it runs
 * past the label bound, so a record that joins its parts some other way is
 * never filed whole as a title; the record itself is kept either way.
 */
export const noticeTitleLabel = (record: string): string | undefined => {
  const label = (record.split("#", 1)[0] ?? "").trim();
  return label.length > 0 &&
    Array.from(label).length <= NOTICE_TITLE_LABEL_MAX_CODE_POINTS
    ? label
    : undefined;
};

/** Parse one branch notice into the facts a row keeps from it. */
export const parseEcjNotice = (xml: string): EcjNoticeFacts => {
  const $ = load(xml, { xml: true });
  const work = $("NOTICE > WORK");
  const expression = $("NOTICE > EXPRESSION");
  const dossier = work.find("WORK_PART_OF_DOSSIER > EMBEDDED_NOTICE > DOSSIER");
  const event = work.find("WORK_PART_OF_DOSSIER > EMBEDDED_NOTICE > EVENT");
  const noticeTitle = dataValues($, expression, "EXPRESSION_TITLE");
  // Damage anywhere can keep the CELEX and the date and lose the relations
  // after them; both speak only for the one work of a whole branch notice.
  const whole = work.length === 1 && isWholeBranchNotice(xml);
  return {
    celex: dataValues($, work, "RESOURCE_LEGAL_ID_CELEX"),
    ecli: dataValues($, work, "ECLI"),
    courtCode: courtCodes($, work),
    celexType: dataValues($, work, "RESOURCE_LEGAL_TYPE"),
    form: concepts($, work, "WORK_HAS_RESOURCE-TYPE"),
    recordVersion: dataValues($, work, "VERSION"),
    modifiedAt: whole
      ? soleInstant(dataValues($, work, "LASTMODIFICATIONDATE"))
      : undefined,
    decisionDate: dataValues($, work, "WORK_DATE_DOCUMENT"),
    lodgedOn: dataValues($, work, "RESOURCE_LEGAL_DATE_REQUEST_OPINION"),
    referringCountry: concepts($, work, "CASE-LAW_ORIGINATES_IN_COUNTRY"),
    procedureLanguage: concepts($, work, "CASE-LAW_USES_PROCEDURE_LANGUAGE"),
    reviewRelations: {
      work: whole ? dataValues($, work, "RESOURCE_LEGAL_ID_CELEX") : [],
      confirms: sameAsIdentifiers(
        $,
        work,
        "CASE-LAW_CONFIRMS_RESOURCE_LEGAL",
        "celex",
      ),
      declaresVoid: sameAsIdentifiers(
        $,
        work,
        "CASE-LAW_DECLARES_VOID_RESOURCE_LEGAL",
        "celex",
      ),
      amends: sameAsIdentifiers(
        $,
        work,
        "CASE-LAW_AMENDS_RESOURCE_LEGAL",
        "celex",
      ),
    },
    procedureType: concepts(
      $,
      work,
      "CASE-LAW_HAS_TYPE_PROCEDURE_CONCEPT_TYPE_PROCEDURE",
    ),
    observations: conceptLabels($, work, "CASE-LAW_COMMENTED_BY_AGENT"),
    rapporteur: agentNames($, work, "CASE-LAW_DELIVERED_BY_JUDGE"),
    advocateGeneral: agentNames(
      $,
      work,
      "CASE-LAW_DELIVERED_BY_ADVOCATE-GENERAL",
    ),
    nationalJudgment: dataValues($, work, "CASE-LAW_NATIONAL-JUDGEMENT")
      .map(nationalJudgment)
      .filter((value): value is string => value !== undefined),
    interprets: sameAsIdentifiers(
      $,
      work,
      "CASE-LAW_INTERPRETES_RESOURCE_LEGAL",
      "celex",
    ),
    citedWorks: sameAsIdentifiers($, work, "WORK_CITES_WORK", "celex"),
    doctrine: dataValues($, work, "CASE-LAW_ARTICLE_JOURNAL_RELATED"),
    subjectMatter: conceptChain(
      $,
      work,
      "RESOURCE_LEGAL_IS_ABOUT_SUBJECT-MATTER",
    ),
    caseLawSubjectMatter: conceptChain(
      $,
      work,
      "CASE-LAW_IS-ABOUT_CASE-LAW-SUBJECT-MATTER",
    ),
    caseLawDirectory: conceptChain($, work, "CASE-LAW_IS_ABOUT_CONCEPT"),
    caseLawDirectoryNew: conceptChain(
      $,
      work,
      "CASE-LAW_IS_ABOUT_CONCEPT_NEW_CASE-LAW",
    ),
    publishedInReports: dataValues(
      $,
      work,
      "CASE-LAW_PUBLISHED_IN_ERECUEIL",
    ).map((value) => value === "true"),
    reportsReference: reportsReference($, work),
    ojNotice: sameAsIdentifiers(
      $,
      work,
      "CASE-LAW_COMMUNICATED_ON_BY_COMMUNICATION_CJEU",
      "eli",
    ),
    dossier: dataValues($, dossier, "DOSSIER_IDENTIFIER"),
    caseEventWorks: sameAsIdentifiers($, event, "EVENT_CONTAINS_WORK", "celex"),
    abstractCelex: sameAsIdentifiers(
      $,
      work,
      "WORK_SUMMARIZED_BY_SUMMARY",
      "celex",
    ),
    title: noticeTitle.flatMap((record) => noticeTitleLabel(record) ?? []),
    noticeTitle,
    parties: dataValues($, expression, "EXPRESSION_CASE-LAW_PARTIES"),
    caseIdentifier: dataValues(
      $,
      expression,
      "EXPRESSION_CASE-LAW_IDENTIFIER_CASE",
    ),
    manifestations: noticeManifestations($),
    workExpressions: workExpressions($, work),
  };
};

/**
 * Every field name one stored notice states, qualified by the scope stating
 * it.
 *
 * Qualified because the scopes share tag names and mean a different thing by
 * them: `WORK/URI` is the decision's permanent address and `EXPRESSION/URI`
 * is this language variant's. The two embedded containers are read one level
 * down under the tag that holds them, so the Reports coordinates and the case
 * file are accounted for without descending into the cited works' notices.
 */
export const listEcjNoticeFields = (xml: string): readonly string[] => {
  const $ = load(xml, { xml: true });
  const stated = new Set<string>();

  const addChildren = (parent: Selection, prefix: string): void => {
    for (const element of parent.children().toArray()) {
      stated.add(`${prefix}${element.tagName.toUpperCase()}`);
    }
  };

  const work = $("NOTICE > WORK");
  addChildren(work, `${ECJ_NOTICE_SCOPE.WORK}/`);
  for (const container of EMBEDDED_WORK_CONTAINERS) {
    for (const embedded of work
      .children(container)
      .children("EMBEDDED_NOTICE")
      .children()
      .toArray()) {
      addChildren($(embedded), `${ECJ_NOTICE_SCOPE.WORK}/${container}/`);
    }
  }
  addChildren($("NOTICE > EXPRESSION"), `${ECJ_NOTICE_SCOPE.EXPRESSION}/`);
  for (const manifestation of $("NOTICE > MANIFESTATION").toArray()) {
    addChildren($(manifestation), `${ECJ_NOTICE_SCOPE.MANIFESTATION}/`);
  }

  return [...stated];
};
