import {
  LEGISLATION_APPLICABLE_EXPRESSION_KINDS,
  LEGISLATION_APPLICABLE_WINDOW_DISPOSITION,
  type LegislationExpressionKind,
} from "@stll/api-contract/legislation-expression";

import type { McpToolName } from "@/api/http/handler-config-types";
import { PROVISION_READ_STATUSES } from "@/api/lib/legal-search/legislation-provision-vocabulary";
import { LIMITS } from "@/api/lib/limits";
import type { McpMode } from "@/api/mcp/constants";
import {
  listStaticMcpToolDefinitions,
  REGISTERED_MCP_TOOL_NAMES,
} from "@/api/mcp/static-tool-definitions";
import { namedToolNames as namedToolNamesIn } from "@/api/mcp/tool-mentions";

/**
 * The order to drive the stella legislation corpus in. The tool descriptions
 * say what each tool takes; none of them says that an ELI is the handle every
 * later call needs, that anchors come from a read rather than from a section
 * number, or that `as_of` selects the same consolidation date on search
 * and read. An agent holding only the tool list
 * has to discover that order by trial, so it is written down here.
 *
 * Every tool this document names is typed as {@link McpToolName} and every
 * number is rendered from the limit the code enforces, so a rename or a
 * re-bound limit is a compile error here rather than prose that has quietly
 * stopped being true.
 *
 * The document is rendered per audience. Which tools a section names is read
 * off the rendered text against the registry, never declared beside it, and a
 * section survives only where the surface lists every tool it names: no
 * audience is pointed at a tool its own `tools/list` does not carry.
 */

/**
 * Canonical URI of the workflow resource. Owned here with the text it
 * addresses, so the resource registry and the server instructions that point
 * agents at it cannot drift apart.
 */
export const LEGISLATION_WORKFLOW_REFERENCE_URI =
  "stella://reference/legislation-workflow";

/**
 * Every tool the procedure below can name. Typed against the registry union,
 * and asserted present in the default-surface text by `resources.test.ts`, so
 * neither half can drift from the other.
 */
const TOOL = {
  searchLegislation: "search_legislation",
  readStatute: "read_statute",
  readStatuteProvisions: "read_statute_provisions",
  readProvisionHistory: "read_provision_history",
  searchBoeLegislation: "search_boe_legislation",
  prepareFeedback: "prepare_feedback",
  submitFeedback: "submit_feedback",
} as const satisfies Record<string, McpToolName>;

export const LEGISLATION_WORKFLOW_TOOL_NAMES = Object.values(TOOL);

const {
  prepareFeedback: PREPARE_FEEDBACK,
  submitFeedback: SUBMIT_FEEDBACK,
  readProvisionHistory: READ_PROVISION_HISTORY,
  readStatute: READ_STATUTE,
  readStatuteProvisions: READ_STATUTE_PROVISIONS,
  searchBoeLegislation: SEARCH_BOE_LEGISLATION,
  searchLegislation: SEARCH_LEGISLATION,
} = TOOL;

/** The kinds whose window can answer a date, rendered from the one policy. */
const APPLICABLE_KINDS = LEGISLATION_APPLICABLE_EXPRESSION_KINDS.map(
  (kind) => `\`${kind}\``,
).join(" or ");

const PROMULGATED = "promulgated" as const satisfies LegislationExpressionKind;
const AS_PUBLISHED =
  "as-published" as const satisfies LegislationExpressionKind;

type ReferenceSection = {
  /** Short label shown as the step or fact heading. */
  title: string;
  /** What to call, with the inputs and response fields that matter. */
  detail: string;
};

const WORKFLOW_STEPS: readonly ReferenceSection[] = [
  {
    title: "Find the act",
    detail:
      `${SEARCH_LEGISLATION} with \`query\` and a \`country\`. Each hit ` +
      "carries the act's `eli` (the European Legislation Identifier), its " +
      "title, language, document type, publication status, effective date " +
      "and a matched snippet. `as_of` (ISO YYYY-MM-DD) searches stored wording " +
      "for that date; omit it to include historical wording. Each hit carries its " +
      "`versionValidFrom` and exclusive `versionValidTo`. " +
      "When `windowEnd.type` is `stated-until`, `windowEnd.on` is the first day " +
      "without a claim: the source vouches for the wording only before it, and " +
      "its last stated day is the day before. On or before `versionValidFrom` it " +
      "leaves no such day: force is unknown from the start. The date does not " +
      "establish repeal. " +
      "No facets come back and `total` is not " +
      "counted, so page with the returned `nextCursor` rather than " +
      "reasoning about how many results exist. The `eli` is the handle " +
      "every later call takes: it addresses the act, not one consolidation " +
      "of it.",
  },
  {
    title: "Read it as of a date",
    detail:
      `${READ_STATUTE} with that \`eli\`. \`as_of\` (ISO YYYY-MM-DD) picks ` +
      "stored wording for that day; omit it for " +
      "today. Check wordingCheck. Pass the same `as_of` used in search to read the matched " +
      "consolidation. The reply carries the " +
      "text's `versionValidFrom` and exclusive `versionValidTo`, `versions` (up to " +
      `${LIMITS.legislationVersionsPageSizeDefault} of the work's ` +
      "versions, newest window first), `outline` (its heading " +
      `anchors, at most ${LIMITS.legislationOutlineHeadingsMax}: past that ` +
      "it keeps every division heading before any section, and " +
      "`outlineOmitted` counts the divisions and provisions left out) and the plain `text` " +
      "in windows: pass the returned `nextCursor` back as `cursor` to keep " +
      "reading. `pendingChanges` contains only publisher-stated effects with " +
      "dates after today in the source jurisdiction, plus effects whose " +
      "date is unstated. `effectiveText` preserves stated start conditions; " +
      "an unknown date does not prove a future start. The `coverage` of " +
      "`pendingChanges` and `amendedBy` records source gaps (`not-tracked`: " +
      "no amendment data was read for this act, so an empty list says " +
      "nothing), and `truncated: true` marks a capped preview. The preview " +
      "does not offer pagination; consult the publisher for further effects. " +
      "Each version's `amendedBy` filters explicit publisher relations by " +
      "that eligible wording's opening day; several amending acts can share " +
      "one day. A date never supplies the actor's identity. An empty preview " +
      "with incomplete coverage does not establish that no changes exist. " +
      "The text and every `versions` entry carry `status`: the dates are the " +
      "window on record, and only `current` says the version is in force " +
      "today. " +
      "They also carry " +
      "`expressionKind` and `windowDisposition`; a version applied in its " +
      "window only when both hold: " +
      `\`windowDisposition\` is \`${LEGISLATION_APPLICABLE_WINDOW_DISPOSITION}\` ` +
      `and \`expressionKind\` is ${APPLICABLE_KINDS}, however the dates ` +
      `read. A \`${PROMULGATED}\` entry is the text as first published, ` +
      "kept as history: it never applied, even when " +
      `\`${LEGISLATION_APPLICABLE_WINDOW_DISPOSITION}\`. ` +
      "A work the corpus holds only as published, with no consolidation, " +
      "is read as that text on any date from its publication, and the " +
      `reply says \`expressionKind: ${PROMULGATED}\`: quote it as the text ` +
      "as published, never as the text in force. " +
      `An \`${AS_PUBLISHED}\` entry is also the text as first published, ` +
      "but it did apply in its window: its publisher consolidates an act " +
      "only once something changes it. Quote it as the text as published, " +
      "not as a consolidation. " +
      "An ELI the corpus does not hold, a date no " +
      "consolidation covers, and a date the publisher's own inconsistent " +
      "dates leave without an in-force reading are different answers, and " +
      "each names its own next call.",
  },
  {
    title: "Find every provision that uses a term",
    detail:
      `${READ_STATUTE} with the \`eli\`, the same \`as_of\` and a \`query\` ` +
      "(a term or phrase, matched in any inflection with its words " +
      "consecutive) answers `matches` in place of the text, outline and " +
      "versions: each provision of that consolidation holding it, in " +
      "document order, with its `anchor`, its own `heading`, `headingPath` " +
      "(the verbatim titles of the part, title and chapter it sits in) and a " +
      "`snippet`. `hitCount` counts the provisions in the whole act; pass " +
      "the returned `nextCursor` back as `cursor` with the same query for " +
      `the next ${LIMITS.legislationQueryProvisionsMax}. Where the source ` +
      "bars AI use of its wording, matches carry no snippet.",
  },
  {
    title: "Check the form-specific rules before relying on one",
    detail:
      "Name the legal form or type of each party first (a limited " +
      "liability company, a joint-stock company, a cooperative, a " +
      "consumer). An act often states a general rule once and a separate " +
      "rule per form, in different parts. For each rule you rely on, " +
      `search the act for its defined term with ${READ_STATUTE} \`query\` ` +
      "and use each match's `headingPath` to tell the general part from " +
      "the part for the party's own form; read the specific provision and " +
      "apply it where it departs from the general one. An outline with " +
      "`outlineOmitted` set does not show every section, so search rather " +
      "than conclude from it. Saying that no special rule exists for a " +
      "form requires that search.",
  },
  {
    title: "Read the provisions you need, batched",
    detail:
      `${READ_STATUTE_PROVISIONS} with \`items\`, up to ` +
      `${LIMITS.legislationProvisionBatchMax} entries of ` +
      "{ eli, anchor } plus optional `language` and either `as_of` or " +
      "`consolidation_id`, never both. `consolidation_id` reads the exact consolidation " +
      "whose `documentId` came from provision history, including a version " +
      "without a usable start date. An `anchor` " +
      `is the publisher's own, and the \`outline\` from ${READ_STATUTE} is ` +
      "where the provision anchors come from (`par_1729`): they are not " +
      "derivable from a section number, so do not spell one yourself. A " +
      "subdivision of a listed anchor is accepted too and narrows the answer " +
      "to that subdivision (`par_1729-odst_1`, `par_1729-odst_2-pism_a`). " +
      "Entries may name different acts and different dates in one call. " +
      "Every entry is validated and answered on its own, in input order, " +
      `under \`status\`: ${PROVISION_READ_STATUSES.join(", ")}. Only ` +
      "`found` carries `text`; `invalid` carries that entry's own `issues[]` " +
      "and the rest carry a `message` saying what to change, so resend only " +
      "the entries the reply names. A `found` entry carries the same " +
      "`expressionKind` and `windowDisposition` as the statute it was read " +
      "from, and that statute's `status` as `documentStatus`: `found` says " +
      "the text was read, never that it is in force. `repealed` and `draft` " +
      "are the publisher's own statements, and `unknown` says no status is " +
      "established. Provision text is cut at " +
      `${LIMITS.legislationProvisionTextChars} characters with ` +
      "`truncated` set; when `nextTextCursor` is present, pass it as " +
      "`text_cursor` on the same entry and concatenate the text windows until " +
      "it is null. Prefer one batched call over one call per provision.",
  },
  {
    title: "Follow one provision across amendments",
    detail:
      `${READ_PROVISION_HISTORY} with the work's \`eli\` and one \`anchor\`. ` +
      "It returns that provision's text in each consolidation of the work, " +
      "newest validity window first, so two wordings can be compared " +
      "without downloading whole statutes. It asks about the work and not " +
      "about today, so a repealed, expired or not-yet-effective act answers, " +
      "and so does an anchor a later consolidation dropped. A consolidation " +
      "that does not carry the anchor is left out of `items`, and each item " +
      "that remains carries the same `status` the batch read uses: `found` " +
      "with its `text`, or `text_withheld` where that consolidation's source " +
      "bars AI use of its wording. `documentStatus` is that consolidation's " +
      "own status. It defaults to " +
      `${LIMITS.legislationProvisionHistoryPageSizeDefault} versions per ` +
      "page and takes at most " +
      `${LIMITS.legislationProvisionHistoryPageSizeMax}; pass the returned ` +
      "`nextCursor` back as `cursor` for older windows. Each long item also " +
      "returns `nextTextCursor`; pass it as " +
      "`text_cursor` with the same `eli`, `anchor`, and original `cursor`, then " +
      "concatenate windows until it is null.",
  },
];

const FACTS: readonly ReferenceSection[] = [
  {
    title: "The corpus is not every jurisdiction",
    detail:
      "Only admitted jurisdictions and only sources cleared for " +
      "redistribution are searched and read. A country outside the admitted " +
      `set answers \`not_found\` from ${SEARCH_LEGISLATION} with the ` +
      "admitted codes in the hint; an act from a source that is not cleared " +
      "reads as not found at all.",
  },
  {
    title:
      "Displaying wording and feeding it to a model are separate permissions",
    detail:
      "A source may permit one and not the other, and it is decided per " +
      `consolidation. ${READ_STATUTE} answers with the metadata, the ` +
      "versions and the outline, and `textWithheldReason` in place of " +
      `\`text\`; ${READ_STATUTE_PROVISIONS} and ${READ_PROVISION_HISTORY} ` +
      "answer `text_withheld` for the versions it covers. Follow the " +
      "statute's `url` and read it there instead; retrying will not " +
      "change the answer.",
  },
  {
    title: "Wording can have gaps",
    detail:
      "A source may leave out a picture, a table, a formula or an annex. " +
      "Where stella knows of such a place, the text carries " +
      "`[stella: text missing here ...]` there, and the answer carries " +
      "`textComplete: false` with `textGaps`: `here` counts the marks in " +
      "the text it returned, `elsewhere` those in the rest of the act or " +
      "provision, and `places` names each kind and anchor. Say that words " +
      "are missing, never join the wording on either side of a mark into " +
      "one quotation, and follow `source_url` (or the place's `fileUrl`) " +
      "for the full wording. Kind `missing-in-source` means that the " +
      "official text in this language lacks the words too: say so, and do " +
      "not supply them. Kind `missing-in-source-part` says it of the whole " +
      "part its `anchor` opens: the words may be missing anywhere in it, " +
      "also in the provision you read, so do not call any of it complete. " +
      "Kind `most-of-act`: the official text in this language lacks most of " +
      "the act. Say so, never send the reader to the official source for the " +
      "rest, and say nothing of what the act does not contain. " +
      "An answer without `textComplete` states only " +
      "that no gap is known, not that the text is complete.",
  },
  {
    title: "Spanish BOE legislation is a different tool",
    detail:
      `${SEARCH_BOE_LEGISLATION} queries the BOE's live service and takes ` +
      "BOE identifiers (`BOE-A-1889-4763`) and YYYYMMDD dates. It is not " +
      "part of this corpus, and its ids are not ELIs.",
  },
];

/** Every registry tool the text names, read by the shared detector. */
const namedToolNames = (text: string): readonly string[] =>
  namedToolNamesIn(text, REGISTERED_MCP_TOOL_NAMES);

const isServedOnSurface = (
  { detail, title }: ReferenceSection,
  listedToolNames: ReadonlySet<string>,
): boolean =>
  namedToolNames(`${title}. ${detail}`).every((toolName) =>
    listedToolNames.has(toolName),
  );

const renderStep = (
  { detail, title }: ReferenceSection,
  index: number,
): string => `${index + 1}. ${title}. ${detail}`;

const renderFact = ({ detail, title }: ReferenceSection): string =>
  `- ${title}: ${detail}`;

const listedToolNamesFor = (mode: McpMode): ReadonlySet<string> =>
  new Set(listStaticMcpToolDefinitions(mode).map(({ name }) => name));

const servedWorkflowSteps = (mode: McpMode): readonly ReferenceSection[] => {
  const listedToolNames = listedToolNamesFor(mode);
  return WORKFLOW_STEPS.filter((step) =>
    isServedOnSurface(step, listedToolNames),
  );
};

/**
 * Whether this audience can drive any part of the corpus at all. A workflow
 * document whose every step was filtered out is not a reference, so the
 * resource is not served there rather than shipping a title and no procedure.
 */
export const legislationWorkflowToolNames = (
  mode: McpMode,
): readonly string[] => {
  const listedToolNames = listedToolNamesFor(mode);
  const sections = [
    ...servedWorkflowSteps(mode),
    ...FACTS.filter((fact) => isServedOnSurface(fact, listedToolNames)),
  ];
  return [
    ...new Set([
      SEARCH_LEGISLATION,
      ...sections.flatMap(({ detail, title }) =>
        namedToolNames(`${title}. ${detail}`),
      ),
    ]),
  ];
};

/**
 * Build the legislation-workflow reference text for one audience: only the
 * steps and facts whose tools that surface lists, and the feedback line only
 * where the feedback tool is reachable.
 */
export const buildLegislationWorkflowReference = (
  mode: McpMode = "default",
): string => {
  const listedToolNames = listedToolNamesFor(mode);
  const steps = servedWorkflowSteps(mode);
  const facts = FACTS.filter((fact) =>
    isServedOnSurface(fact, listedToolNames),
  );

  return [
    "stella legislation workflow (search, read as of a date, read provisions, follow amendments)",
    "",
    "The order to call things in. The corpus holds consolidated statutes: " +
      "an act is a Work, each consolidation of it is one version with its " +
      "own validity window, and an ELI addresses the Work. So finding the " +
      "act, choosing a date and naming a provision are three separate " +
      "steps.",
    "",
    "Procedure:",
    steps.map(renderStep).join("\n"),
    ...(facts.length === 0
      ? []
      : [
          "",
          "Facts that are easy to get wrong:",
          facts.map(renderFact).join("\n"),
        ]),
    "",
    "Errors: a failed tool returns one text content of " +
      '`{"error":{"code","message","hint"}}` with isError set. Read `hint`: ' +
      "it names the next call.",
    ...(listedToolNames.has(PREPARE_FEEDBACK)
      ? [
          "",
          `Something missing or wrong here? Draft a report with ${PREPARE_FEEDBACK}, then send it with ${SUBMIT_FEEDBACK} once the human approves.`,
        ]
      : []),
  ].join("\n");
};
