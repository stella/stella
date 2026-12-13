import { toolDefinition } from "@tanstack/ai";
import { panic, Result } from "better-result";
import * as v from "valibot";

import {
  buildActUrn,
  buildCodeArticleUrn,
  getActByUrn,
  getItalianCode,
  ITALIAN_CODE_IDS,
  listActTypes,
  NORMATTIVA_SEARCH_PAGE_LIMITS,
  ORDER_TYPES,
  searchLegislation,
  suggestCodeTargetsForUrn,
} from "@stll/normattiva";
import type {
  BuildActUrnResult,
  ItalianCodeId,
  NormattivaActArticle,
  NormattivaError,
  NormattivaTransport,
  UrnField,
} from "@stll/normattiva";

import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import { raiseChatToolError } from "@/api/handlers/chat/tools/tool-failure";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";
import type { ChatToolErrorKind } from "@/api/lib/errors/tagged-errors";
import { authorizedNormattivaTransport } from "@/api/lib/legal-search/normattiva-transport";

// Dates, article numbers and URNs are read by `@stll/normattiva`, their one
// owner, so these schemas carry no second grammar that could drift from it.
const isoDate = (description: string) =>
  v.pipe(v.string(), v.maxLength(10), v.description(description));

const articleSchema = v.pipe(
  v.string(),
  v.minLength(1),
  v.maxLength(32),
  v.description("Article as cited, e.g. '2645-bis'."),
);

const inForceOnSchema = isoDate(
  "Version in force on YYYY-MM-DD; omit for the current text.",
);

const targetSchema = v.variant("type", [
  v.strictObject({
    type: v.literal("code"),
    code: v.picklist(ITALIAN_CODE_IDS),
    article: articleSchema,
    inForceOn: v.optional(inForceOnSchema),
  }),
  v.strictObject({
    type: v.literal("act"),
    actType: v.pipe(
      v.string(),
      v.minLength(1),
      v.maxLength(120),
      v.description(
        "A search hit's denominazioneAtto, e.g. 'DECRETO LEGISLATIVO'.",
      ),
    ),
    date: isoDate("Enactment date YYYY-MM-DD, or the year alone."),
    number: v.pipe(
      v.string(),
      v.minLength(1),
      v.maxLength(16),
      v.description("E.g. '231'."),
    ),
    article: v.optional(articleSchema),
    inForceOn: v.optional(inForceOnSchema),
  }),
  v.strictObject({
    type: v.literal("urn"),
    urn: v.pipe(
      v.string(),
      v.minLength(1),
      v.maxLength(300),
      v.description(
        "A search hit's urn; a URN from a normattiva.it link also works.",
      ),
    ),
  }),
]);

type GetActTarget = v.InferOutput<typeof targetSchema>;

// Where each URN part the package validates comes from in this tool's input.
const INPUT_PATH_BY_URN_FIELD = {
  date: "target.date",
  numero: "target.number",
  allegato: "target",
  articolo: "target.article",
  vigenza: "target.inForceOn",
} as const satisfies Record<UrnField, string>;

const targetUrn = (target: GetActTarget): BuildActUrnResult => {
  switch (target.type) {
    case "code":
      return buildCodeArticleUrn({
        code: target.code,
        articolo: target.article,
        vigenza: target.inForceOn,
      });
    case "act":
      return buildActUrn({
        denominazioneAtto: target.actType,
        date: target.date,
        numero: target.number,
        articolo: target.article,
        vigenza: target.inForceOn,
      });
    case "urn":
      return { type: "urn", urn: target.urn };
    default:
      target satisfies never;
      return panic("Unhandled normattiva_get_act target");
  }
};

const CHAT_KIND_BY_ERROR = {
  NormattivaValidationError: "invalid-input",
  NormattivaNotFoundError: "not-found",
  // An answer this client cannot read is the service's failure too; a wrong
  // `server-defect` would stop the model from retrying a corrected call.
  NormattivaResponseError: "transient",
  NormattivaUnavailableError: "transient",
} as const satisfies Record<NormattivaError["_tag"], ChatToolErrorKind>;

const UNAVAILABLE_HINT =
  "Normattiva did not give a usable answer. Retry once; if it fails again, say the text could not be retrieved instead of quoting it from memory.";

type FailureDetails = { hint: string } & Record<string, unknown>;

/** The failure the model reads: what happened, and the next call to make. */
const failure = (
  error: NormattivaError,
  details: FailureDetails,
): ChatToolError =>
  new ChatToolError({
    kind: CHAT_KIND_BY_ERROR[error._tag],
    message: JSON.stringify({ error: { message: error.message, ...details } }),
    cause: error,
  });

type CodeTarget = { type: "code"; code: ItalianCodeId; article: string };

const codeTargetsFor = (urn: string): CodeTarget[] =>
  suggestCodeTargetsForUrn(urn).flatMap(({ code, articolo }) =>
    articolo === null ? [] : [{ type: "code", code, article: articolo }],
  );

const notFoundHint = (
  target: GetActTarget,
  suggestions: readonly CodeTarget[],
): string => {
  if (suggestions.length > 0) {
    return "This URN addresses the enacting decree, whose own articles do not include this one; the code's articles live in an annex. Retry with one of suggestedTargets.";
  }
  if (target.type === "code") {
    return `${getItalianCode(target.code).title} has no article ${target.article} in Normattiva. Check the number and its suffix (e.g. 2645-bis), or find the provision with normattiva_search_legislation.`;
  }
  return "No act or article matches. Check the act type, date and number, or find the act with normattiva_search_legislation and pass a hit's `urn`. For an article of a code (c.c., c.p.c., c.p., c.p.p., …) use target type 'code'.";
};

const refusedUrnHint = (target: GetActTarget): string =>
  target.type === "urn"
    ? "Normattiva refuses a URN it cannot read and one that names no act. It reads urn:nir:stato:<tipo>:<YYYY-MM-DD or YYYY>;<numero>[:<annex>]~art<N>[!vig=YYYY-MM-DD], e.g. urn:nir:stato:decreto.legislativo:2002-10-09;231~art5; an annex needs an article. Prefer target type 'code' or 'act', which build the URN."
    : "Normattiva refused the URN built from this target: it names no act, or a part is malformed. Check the act's type, date and number and the article number (e.g. 1751, 2645-bis).";

type NormattivaGetActOutput =
  | { status: "found"; urn: string; act: NormattivaActArticle }
  | {
      status: "ambiguous";
      urn: string;
      candidates: NormattivaActArticle[];
      hint: string;
    };

const AMBIGUOUS_HINT =
  "The URN matches several publications of the act, e.g. the Gazzetta Ufficiale text and an annotated republication ('Ripubblicazione' in sottoTitolo). Pick the candidate whose sottoTitolo fits the request.";

const getActFailure = (
  error: NormattivaError,
  target: GetActTarget,
  urn: string,
): ChatToolError => {
  switch (error._tag) {
    case "NormattivaNotFoundError": {
      const suggestedTargets = codeTargetsFor(error.urn);
      return failure(error, {
        urn: error.urn,
        hint: notFoundHint(target, suggestedTargets),
        suggestedTargets,
      });
    }
    case "NormattivaValidationError":
      return failure(error, { urn, hint: refusedUrnHint(target) });
    case "NormattivaResponseError":
    case "NormattivaUnavailableError":
      return failure(error, { urn, hint: UNAVAILABLE_HINT });
    default:
      error satisfies never;
      return panic("Unhandled Normattiva error");
  }
};

const getAct = async (
  target: GetActTarget,
  transport: NormattivaTransport,
): Promise<Result<NormattivaGetActOutput, ChatToolError>> => {
  const built = targetUrn(target);
  if (built.type === "invalid") {
    const path = INPUT_PATH_BY_URN_FIELD[built.field];
    return Result.err(
      new ChatToolError({
        kind: "invalid-input",
        message: JSON.stringify({
          error: {
            message: built.message,
            path,
            hint: `Fix ${path} and call normattiva_get_act again.`,
          },
        }),
      }),
    );
  }
  const fetched = await getActByUrn(built.urn, transport);
  if (fetched.isErr()) {
    return Result.err(getActFailure(fetched.error, target, built.urn));
  }
  const detail = fetched.value;
  switch (detail.type) {
    case "act":
      return Result.ok({ status: "found", urn: detail.urn, act: detail.act });
    case "candidates":
      return Result.ok({
        status: "ambiguous",
        urn: detail.urn,
        candidates: detail.candidates,
        hint: AMBIGUOUS_HINT,
      });
    default:
      detail satisfies never;
      return panic("Unhandled Normattiva act detail");
  }
};

const SEARCH_FAILURE_HINT = {
  NormattivaValidationError:
    "Fix the query and call normattiva_search_legislation again. Dates are YYYY-MM-DD; a search needs text or at least one filter.",
  NormattivaNotFoundError: UNAVAILABLE_HINT,
  NormattivaResponseError: UNAVAILABLE_HINT,
  NormattivaUnavailableError: UNAVAILABLE_HINT,
} as const satisfies Record<NormattivaError["_tag"], string>;

type NormattivaToolOptions = {
  transport?: NormattivaTransport;
};

/**
 * The native Normattiva tools. Each is a direct tool call, so the set holds a
 * third-party outbound permit.
 */
export const createNormattivaTools = ({
  transport = authorizedNormattivaTransport(grantThirdPartyOutboundPermit()),
}: NormattivaToolOptions = {}) => ({
  normattiva_search_legislation: toolDefinition({
    name: "normattiva_search_legislation",
    description:
      "Search Italy's official consolidated legislation (Normattiva) by text and/or filters: act type, title, enactment and publication date ranges, in-force ('vigenza') date, provision number and year. Use it to find an Italian act before fetching its text; for a known citation (art. 1751 c.c., art. 5 D.Lgs. 231/2002) call normattiva_get_act directly. With `text` alone, all words must match and a \"quoted phrase\" is honoured; once any filter is set, `text` and `title` match acts containing any of the words, so use one or two distinctive words there and narrow with `numero`, `anno` or the dates. Returns `hits` (newest first), each with a `urn` to pass to normattiva_get_act, and `totalHits`.",
    inputSchema: toTanStackToolSchema(
      v.strictObject({
        text: v.optional(
          v.pipe(
            v.string(),
            v.maxLength(500),
            v.description("Words searched in title and full text."),
          ),
        ),
        title: v.optional(
          v.pipe(
            v.string(),
            v.maxLength(300),
            v.description("Words searched in the act title only."),
          ),
        ),
        denominazioneAtto: v.optional(
          v.pipe(
            v.string(),
            v.maxLength(120),
            v.description(
              "Act type by its exact name, e.g. 'DECRETO LEGISLATIVO', 'LEGGE', 'DECRETO-LEGGE'; an unknown name matches nothing. normattiva_list_act_types lists the names.",
            ),
          ),
        ),
        enactedFrom: v.optional(
          isoDate("Enacted on or after this date (YYYY-MM-DD)."),
        ),
        enactedTo: v.optional(
          isoDate("Enacted on or before this date (YYYY-MM-DD)."),
        ),
        publishedFrom: v.optional(
          isoDate(
            "Published in the Gazzetta Ufficiale on or after this date (YYYY-MM-DD).",
          ),
        ),
        publishedTo: v.optional(
          isoDate(
            "Published in the Gazzetta Ufficiale on or before this date (YYYY-MM-DD).",
          ),
        ),
        inForceOn: v.optional(
          isoDate("Only acts in force ('vigenza') on this date (YYYY-MM-DD)."),
        ),
        numero: v.optional(
          v.pipe(
            v.number(),
            v.integer(),
            v.minValue(1),
            v.description("Provision number, e.g. 448."),
          ),
        ),
        anno: v.optional(
          v.pipe(
            v.number(),
            v.integer(),
            v.minValue(1861),
            v.maxValue(2100),
            v.description("Year of enactment, e.g. 2001."),
          ),
        ),
        orderType: v.optional(
          v.pipe(
            v.picklist(ORDER_TYPES),
            v.description(
              "'recente' (newest first, the default) or 'vecchio' (oldest first).",
            ),
          ),
        ),
        page: v.optional(
          v.pipe(
            v.number(),
            v.integer(),
            v.minValue(1),
            v.maxValue(1000),
            v.description("1-based page number."),
          ),
        ),
        limit: v.optional(
          v.pipe(
            v.number(),
            v.integer(),
            v.minValue(1),
            v.maxValue(NORMATTIVA_SEARCH_PAGE_LIMITS.maximum),
            v.description(
              `Results per page (default ${String(NORMATTIVA_SEARCH_PAGE_LIMITS.default)}, max ${String(NORMATTIVA_SEARCH_PAGE_LIMITS.maximum)}).`,
            ),
          ),
        ),
      }),
    ),
  }).server(async (query) => {
    const page = await searchLegislation(query, transport);
    return page.isErr()
      ? raiseChatToolError(
          failure(page.error, { hint: SEARCH_FAILURE_HINT[page.error._tag] }),
        )
      : page.value;
  }),

  normattiva_get_act: toolDefinition({
    name: "normattiva_get_act",
    description: [
      "Fetch one article of an Italian act from Normattiva: the official consolidated text as HTML (articoloHtml) with vigenza dates (YYYYMMDD; an end of 99999999 means still in force).",
      "target is a code article {type:'code',code:'codice-civile',article:'1751'}, an act by its coordinates {type:'act',actType:'DECRETO LEGISLATIVO',date:'2002-10-09',number:'231',article:'5'} (the first article when none is given), or a search hit {type:'urn',urn:'urn:nir:stato:decreto.legge:2008-11-10;180~art2'}.",
      "status is 'found', or 'ambiguous' with candidates to pick from. On failure, follow the hint and its suggestedTargets.",
    ].join(" "),
    inputSchema: toTanStackToolSchema(v.strictObject({ target: targetSchema })),
  }).server(async ({ target }) => {
    const act = await getAct(target, transport);
    return act.isErr() ? raiseChatToolError(act.error) : act.value;
  }),

  normattiva_list_act_types: toolDefinition({
    name: "normattiva_list_act_types",
    description:
      "List Normattiva's act types (name and short code). A `name` is the exact `denominazioneAtto` value for normattiva_search_legislation, e.g. 'DECRETO LEGISLATIVO'.",
    inputSchema: toTanStackToolSchema(v.strictObject({})),
  }).server(async () => {
    const actTypes = await listActTypes(transport);
    return actTypes.isErr()
      ? raiseChatToolError(failure(actTypes.error, { hint: UNAVAILABLE_HINT }))
      : { actTypes: actTypes.value };
  }),
});
