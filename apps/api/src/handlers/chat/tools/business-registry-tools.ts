import { toolDefinition } from "@tanstack/ai";
import { Result } from "better-result";
import * as v from "valibot";

import { AGENT_INPUT_REFUSAL_REASON } from "@stll/agent-input";
import {
  BUSINESS_REGISTRY_LOOKUP_DETAILS,
  type BusinessRegistrySlug,
  DEFAULT_BUSINESS_REGISTRY_LOOKUP_DETAIL,
} from "@stll/api-contract";
import { businessRegistryQuerySchema } from "@stll/api-contract/domain-schemas";
import {
  isSbirkaAttachmentId,
  isSbirkaFilingId,
  normalizeIco,
  validateIco,
} from "@stll/business-registries/sbirka";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { toRegistryChatToolError } from "@/api/handlers/chat/tools/registry-adapter/registry-tool-error";
import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import { raiseChatToolError } from "@/api/handlers/chat/tools/tool-failure";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import type { SafeId } from "@/api/lib/branded-types";
import {
  executeRegistryLookup,
  LOOKUP_DETAIL_DESCRIPTION,
  type RegistryHandler,
  type RegistryJurisdictionCode,
  type RegistrySelectionFields,
  SLOVAK_REGISTRY_GUIDANCE,
  validateRegistryLookupSelection,
} from "@/api/lib/business-registries/dispatch";
import {
  deliverSbirkaFiling,
  listSbirkaFilingPage,
  SBIRKA_FILINGS_PAGE_SIZE,
  type SbirkaFilingDependencies,
} from "@/api/lib/business-registries/sbirka-filings";
import {
  LIST_SBIRKA_FILINGS_PROJECTION,
  SBIRKA_FILE_DELIVERY_CHAT_PROJECTION,
} from "@/api/lib/business-registries/sbirka-tool-contract";
import {
  type ChatProjectionSchema,
  projectForChat,
} from "@/api/lib/chat/projection-schema";
import type { ChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { paginationCursorSchema } from "@/api/lib/custom-schema";
import {
  ChatToolError,
  type ChatToolErrorKind,
  HandlerError,
} from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import type { SignedDownloadSource } from "@/api/lib/s3-presign";
import {
  ACTION_COST_CALL_KIND,
  actionRequestObserver,
} from "@/api/lib/usage/action-costs/context";
import type { WebSearchProvider } from "@/api/lib/web-search/types";

const BUSINESS_REGISTRY_LOOKUP_TOOL_NAME = "business_registry_lookup" as const;

const TOOL_DESCRIPTION_BASE =
  "Look up companies in official national business registries. " +
  "Use jurisdiction for the country whose registry should be searched, " +
  "for example CZ for the Czech ARES register or NO for " +
  "Brønnøysundregistrene in Norway, or MX for Mexico's INEGI " +
  "DENUE establishment directory. Pass EU to validate an EU VAT " +
  "number against VIES (the VAT Information Exchange System); the " +
  "query must then be a fully-qualified VAT number including the " +
  "2-letter country prefix, e.g. DE143593636. Search by company " +
  "registration number or company name where the selected registry " +
  "supports name search.";

const QUERY_DESCRIPTION_BASE =
  "Company registration number (e.g. Czech IČO, Norwegian orgnr, " +
  "Mexican DENUE establishment Id, fully-qualified EU VAT such as " +
  "DE143593636) or company name. " +
  "Numeric inputs that match the registry's canonical ID format " +
  "route to a direct lookup; everything else is treated as a " +
  "name search where supported.";

const VERIFIED_NAME_SEARCH_GUIDANCE =
  " Company-name matches are verified against the selected register.";

/**
 * Holds one call to the turn's source scope (`scopeBusinessRegistryLookup`):
 * the registry the call may read, or a refusal the model can act on.
 */
export type BusinessRegistryCallScope = (call: {
  jurisdiction: RegistryJurisdictionCode;
  registry: BusinessRegistrySlug | undefined;
}) => Result<BusinessRegistrySlug | undefined, ChatToolError>;

type CreateBusinessRegistryToolsArgs = {
  organizationId: SafeId<"organization">;
  /**
   * Organization-bound registry handlers permitted on this chat turn.
   * Discovery and execution consume these exact handlers.
   *
   * Accepts EU for VIES and 001 for GLEIF.
   *
   * Empty array → the tool is not registered (do not surface a
   * jurisdiction picker the model cannot use).
   */
  enabledHandlers: readonly RegistryHandler[];
  webSearchProvider?: WebSearchProvider | null | undefined;
  /** The turn's registry chips; absent on an unscoped turn. */
  scopeCall?: BusinessRegistryCallScope | undefined;
};

type LookupInputSchemaOptions = {
  enabledHandlers: readonly RegistryHandler[];
  jurisdictions: [RegistryJurisdictionCode, ...RegistryJurisdictionCode[]];
  queryDescription: string;
  registries: [BusinessRegistrySlug, ...BusinessRegistrySlug[]];
};

/**
 * The chat input. A strict object with no `facility` key: chat looks a
 * licence holder up by identifier or name, and a facility filter is
 * refused at validation rather than dropped. Facility search stays on MCP
 * and REST.
 */
const lookupInputSchema = ({
  enabledHandlers,
  jurisdictions,
  queryDescription,
  registries,
}: LookupInputSchemaOptions) =>
  v.strictObject({
    jurisdiction: v.pipe(
      v.picklist(jurisdictions),
      v.description(
        "ISO 3166-1 alpha-2 country code for the registry to query, or " +
          "'EU' for VIES VAT validation or '001' for the worldwide GLEIF register.",
      ),
    ),
    query: v.pipe(v.string(), v.description(queryDescription)),
    registry: v.optional(
      v.pipe(
        v.picklist(registries),
        v.description(registryDescription(enabledHandlers)),
      ),
    ),
    detail: v.optional(
      v.pipe(
        v.picklist(BUSINESS_REGISTRY_LOOKUP_DETAILS),
        v.description(LOOKUP_DETAIL_DESCRIPTION),
      ),
      DEFAULT_BUSINESS_REGISTRY_LOOKUP_DETAIL,
    ),
    limit: v.optional(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(1),
        v.maxValue(50),
        v.description("Maximum number of search results to return."),
      ),
    ),
  });

/**
 * Register the unified `business_registry_lookup` chat tool.
 *
 * The `jurisdiction` enum is built from `enabledJurisdictions` so the
 * model can only ask for registries the org is actually allowed to
 * use on this turn. The tool itself is omitted entirely when nothing
 * is enabled so the model does not see a dead picker.
 */
export const createBusinessRegistryTools = ({
  enabledHandlers,
  organizationId,
  webSearchProvider = null,
  scopeCall,
}: CreateBusinessRegistryToolsArgs) => {
  const enabledJurisdictions = [
    ...new Set(enabledHandlers.map(({ country }) => country)),
  ];
  if (enabledJurisdictions.length === 0) {
    return {};
  }

  // valibot's `picklist` requires a tuple of literals. We can safely
  // narrow `enabledJurisdictions` (a runtime array of
  // RegistryJurisdictionCode) to a non-empty readonly tuple here
  // because we just checked length.
  const [first, ...rest] = enabledJurisdictions;
  if (first === undefined) {
    return {};
  }
  const picklistOptions: [
    RegistryJurisdictionCode,
    ...RegistryJurisdictionCode[],
  ] = [first, ...rest];
  const canonicalOnlyJurisdictions = enabledHandlers
    .filter(
      ({ search, webCandidateNameSearch }) =>
        search === null &&
        (webCandidateNameSearch === undefined || webSearchProvider === null),
    )
    .map(({ country }) => country);
  const canonicalOnlyGuidance = canonicalOnlyJurisdictions
    .map(canonicalOnlyQueryGuidanceFor)
    .join("; ");
  const canonicalOnlySuffix =
    canonicalOnlyGuidance.length > 0
      ? ` Name search is not supported for these enabled registries: ${canonicalOnlyGuidance}. Ask the user for the canonical identifier instead of passing a company name.`
      : "";
  const nameSearchGuidance =
    webSearchProvider !== null &&
    enabledHandlers.some(
      ({ search, webCandidateNameSearch }) =>
        search === null && webCandidateNameSearch !== undefined,
    )
      ? VERIFIED_NAME_SEARCH_GUIDANCE
      : "";

  const [firstHandler, ...otherHandlers] = enabledHandlers;
  if (firstHandler === undefined) {
    return {};
  }
  const registryOptions: [BusinessRegistrySlug, ...BusinessRegistrySlug[]] = [
    firstHandler.slug,
    ...otherHandlers.map(({ slug }) => slug),
  ];

  const inputSchema = lookupInputSchema({
    enabledHandlers,
    jurisdictions: picklistOptions,
    queryDescription:
      QUERY_DESCRIPTION_BASE + nameSearchGuidance + canonicalOnlySuffix,
    registries: registryOptions,
  });

  return {
    [BUSINESS_REGISTRY_LOOKUP_TOOL_NAME]: toolDefinition({
      name: BUSINESS_REGISTRY_LOOKUP_TOOL_NAME,
      description:
        TOOL_DESCRIPTION_BASE +
        nameSearchGuidance +
        canonicalOnlySuffix +
        (enabledHandlers.some(({ slug }) => slug === "rpo")
          ? " Slovakia defaults to RPO."
          : ""),
      inputSchema: toTanStackToolSchema(inputSchema),
    }).server(async ({ detail, jurisdiction, limit, query, registry }) => {
      const observer = actionRequestObserver(
        organizationId,
        ACTION_COST_CALL_KIND.registryRequest,
      );
      const scoped =
        scopeCall === undefined
          ? Result.ok(registry)
          : scopeCall({ jurisdiction, registry });
      if (Result.isError(scoped)) {
        return raiseChatToolError(scoped.error);
      }
      const handler = resolveHandler({
        enabledHandlers,
        jurisdiction,
        registry: scoped.value,
      });
      if (!handler) {
        const explicit = enabledHandlers.find(
          (entry) =>
            entry.country === jurisdiction &&
            entry.jurisdictionRole.type === "explicit-only",
        );
        if (registry === undefined && explicit) {
          return {
            error: `Select a registry for jurisdiction ${jurisdiction}.`,
            hint: `Pass registry: "${explicit.slug}".`,
          };
        }
        return {
          error:
            registry === undefined
              ? `No business registry adapter is shipped for jurisdiction ${jurisdiction}`
              : `Registry '${registry}' does not cover jurisdiction ${jurisdiction}`,
        };
      }
      const invalidSelection = validateRegistryLookupSelection({
        registry: handler.slug,
        detail,
        query,
        fields: {
          query: "query",
          detail: "detail",
        } satisfies RegistrySelectionFields<v.InferOutput<typeof inputSchema>>,
      });
      if (invalidSelection) {
        return raiseChatToolError(
          toRegistryChatToolError({
            type: "structured",
            code: "validation_error",
            message: invalidSelection.message,
            hint: SLOVAK_REGISTRY_GUIDANCE,
            issues: [
              {
                path: "registry",
                message: invalidSelection.message,
                reason: AGENT_INPUT_REFUSAL_REASON.conflict,
              },
            ],
          }),
        );
      }
      const result = await executeRegistryLookup({
        observer,
        organizationId,
        permit: grantThirdPartyOutboundPermit(),
        handler,
        query,
        detail,
        loadWebSearch: () =>
          Result.ok(
            webSearchProvider === null
              ? null
              : {
                  provider: webSearchProvider,
                  observer: actionRequestObserver(
                    organizationId,
                    ACTION_COST_CALL_KIND.webSearchRequest,
                  ).onRequest,
                },
          ),
        ...(limit === undefined ? {} : { limit }),
      });
      // executeRegistryLookup returns a HandlerError instance for
      // validation / upstream failures; surface those to the model
      // as structured strings rather than throwing — the model can
      // explain the failure to the user instead of the call
      // crashing the chat turn.
      if (
        HandlerError.is(result) &&
        handler.slug === "orsr" &&
        result.code === "upstream_unavailable"
      ) {
        return raiseChatToolError(
          toRegistryChatToolError({
            type: "structured",
            code: "upstream_unavailable",
            message: result.message,
            hint: "Use rpo for ordinary Slovak company information.",
            retryable: result.retryable ?? false,
          }),
        );
      }
      if (HandlerError.is(result)) {
        return {
          error: result.message,
          ...(result.retryable === undefined
            ? {}
            : { retryable: result.retryable }),
          ...(result.retryAfterMs === undefined
            ? {}
            : { retryAfterMs: result.retryAfterMs }),
        };
      }
      return result;
    }),
  };
};

type ResolveHandlerOptions = {
  enabledHandlers: readonly RegistryHandler[];
  jurisdiction: RegistryJurisdictionCode;
  registry: BusinessRegistrySlug | undefined;
};

/**
 * A named register must cover the jurisdiction. An omitted registry selects the
 * jurisdiction's enabled primary register.
 */
const resolveHandler = ({
  enabledHandlers,
  jurisdiction,
  registry,
}: ResolveHandlerOptions): RegistryHandler | undefined => {
  const candidates = enabledHandlers.filter(
    ({ country }) => country === jurisdiction,
  );
  if (registry !== undefined) {
    return candidates.find(({ slug }) => slug === registry);
  }
  return candidates.find(
    ({ jurisdictionRole }) => jurisdictionRole.type === "primary",
  );
};

/**
 * Describe the optional `registry` input: omitted, the jurisdiction's default
 * register answers. Explain when to select an explicit-only register.
 */
const registryDescription = (
  enabledHandlers: readonly RegistryHandler[],
): string => {
  const explicit = enabledHandlers.flatMap(({ jurisdictionRole }) =>
    jurisdictionRole.type === "explicit-only"
      ? [jurisdictionRole.guidance]
      : [],
  );
  const base =
    "Register to query within the jurisdiction. Omit to use the " +
    "jurisdiction's default register.";
  return [base, ...explicit].join(" ");
};

const canonicalOnlyQueryGuidanceFor = (
  jurisdiction: RegistryJurisdictionCode,
): string => {
  if (jurisdiction === "EU") {
    return "EU/VIES requires a fully-qualified VAT number with the 2-letter country prefix";
  }
  if (jurisdiction === "PL") {
    return "PL/KRS requires the KRS number";
  }
  if (jurisdiction === "US") {
    return "US/EDGAR requires the SEC CIK";
  }
  return `${jurisdiction} requires its registry canonical identifier`;
};

export { BUSINESS_REGISTRY_LOOKUP_TOOL_NAME };

export const LIST_BUSINESS_REGISTRY_FILINGS_CHAT_TOOL =
  "list_business_registry_filings";
export const READ_BUSINESS_REGISTRY_FILING_CHAT_TOOL =
  "read_business_registry_filing";

/** The Czech company register whose presence offers the filing tools. */
const CZECH_COMPANY_REGISTER = "ares";

const listInput = v.strictObject({
  ico: v.pipe(
    businessRegistryQuerySchema,
    v.description("Czech company number (IČO), including any leading zero."),
    v.transform(normalizeIco),
    v.check(validateIco, "Enter a valid Czech IČO."),
  ),
  type: v.optional(
    v.pipe(
      v.string(),
      v.maxLength(LIMITS.mcpRegistryFilingTypeMaxChars),
      v.description(
        "Filter by a Czech filing type label or part of one, for example účetní závěrka.",
      ),
    ),
  ),
  year: v.optional(
    v.pipe(
      v.number(),
      v.integer(),
      v.minValue(LIMITS.mcpRegistryFilingYearMin),
      v.maxValue(LIMITS.mcpRegistryFilingYearMax),
      v.description("Calendar year of the filing date."),
    ),
  ),
  limit: v.optional(
    v.pipe(
      v.number(),
      v.integer(),
      v.minValue(1),
      v.maxValue(LIMITS.mcpListPageSizeMax),
      v.description(
        `Max filings to return (default ${String(SBIRKA_FILINGS_PAGE_SIZE)}).`,
      ),
    ),
  ),
  cursor: v.optional(
    paginationCursorSchema({
      description:
        "nextCursor from the previous page. Keep the same IČO and filters.",
    }),
  ),
});

const readInput = v.strictObject({
  filingId: v.pipe(
    v.string(),
    v.maxLength(LIMITS.mcpRegistryFilingIdMaxChars),
    v.check(isSbirkaFilingId, "Use a filing id from the company's filings."),
    v.description(
      `A filing id from ${LIST_BUSINESS_REGISTRY_FILINGS_CHAT_TOOL}.`,
    ),
  ),
  attachmentId: v.optional(
    v.pipe(
      v.string(),
      v.maxLength(LIMITS.mcpRegistryAttachmentIdMaxChars),
      v.check(
        isSbirkaAttachmentId,
        "Use an attachment id from the attachment_required answer.",
      ),
      v.description(
        "Attachment id from an attachment_required answer. Omit for a filing with one attachment.",
      ),
    ),
  ),
  includeText: v.optional(
    v.pipe(
      v.boolean(),
      v.description(
        "Include the first window of the file's text layer (default true).",
      ),
    ),
  ),
});

const KIND_BY_STATUS: Partial<Record<number, ChatToolErrorKind>> = {
  400: "invalid-input",
  404: "not-found",
  409: "invalid-input",
  413: "invalid-input",
  422: "invalid-input",
  429: "transient",
};

/** A 5xx answer: retry later, the register is down, or the failure is ours. */
const serverSideKind = (error: HandlerError): ChatToolErrorKind => {
  if (error.retryable === true) {
    return "transient";
  }
  return error.code === undefined ? "server-defect" : "unavailable";
};

/** The register's answer in the envelope the model reads from every read. */
const toChatError = (error: HandlerError): ChatToolError => {
  const kind = KIND_BY_STATUS[error.status] ?? serverSideKind(error);
  return new ChatToolError({
    kind,
    message: JSON.stringify({
      error: {
        code: error.code,
        message: error.message,
        hint: error.hint,
        retryable: error.retryable,
        retryAfterMs: error.retryAfterMs,
        issues: error.issues,
        attachments: error.attachments,
      },
    }),
    ...(kind === "server-defect" ? { cause: error } : {}),
  });
};

const projected = ({
  payload,
  refRegistry,
  schema,
  toolName,
  args,
}: {
  payload: unknown;
  refRegistry: ChatRefRegistry;
  schema: ChatProjectionSchema;
  toolName: string;
  args: Record<string, unknown>;
}) => {
  const result = projectForChat({
    schema,
    payload,
    refRegistry,
    dehydration: {
      args,
      resolvedMatterParams: {},
      resolvedEntityParams: {},
      dehydratedEntityRefs: new Map(),
      inputTargets: [],
    },
    source: "native-chat-tool",
    toolName,
  });
  return Result.isError(result)
    ? raiseChatToolError(result.error)
    : result.value;
};

type CreateBusinessRegistryFilingToolsArgs = {
  /** The turn's permitted registry handlers; the Czech register offers the tools. */
  enabledHandlers: readonly RegistryHandler[];
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  scopedDb: ScopedDb;
  refRegistry: ChatRefRegistry;
  /** Binds a fetched filing's download link to the member's session. */
  downloadSource: SignedDownloadSource;
  dependencies?: SbirkaFilingDependencies | undefined;
};

/**
 * The Czech Collection of Deeds for chat: list a company's filings and fetch
 * one as an expiring file delivery. Offered only where the organization's
 * registry options include the Czech company register, so an organization
 * that does not practise in Czechia never pays for them.
 */
export const createBusinessRegistryFilingTools = ({
  enabledHandlers,
  organizationId,
  userId,
  scopedDb,
  refRegistry,
  downloadSource,
  dependencies,
}: CreateBusinessRegistryFilingToolsArgs) => {
  if (!enabledHandlers.some(({ slug }) => slug === CZECH_COMPANY_REGISTER)) {
    return {};
  }
  const caller = { organizationId, userId, dependencies };
  return {
    [LIST_BUSINESS_REGISTRY_FILINGS_CHAT_TOOL]: toolDefinition({
      name: LIST_BUSINESS_REGISTRY_FILINGS_CHAT_TOOL,
      description:
        "List a Czech company's Collection of Deeds (Sbírka listin) by IČO, optionally by filing type and year. " +
        `Returns references, types, dates, pages and digital-copy availability; pass an id to ${READ_BUSINESS_REGISTRY_FILING_CHAT_TOOL}.`,
      // The IČO checksum and the register's id formats run at execution.
      inputSchema: toTanStackToolSchema(listInput, {
        nullUnionStrategy: "json-schema",
        omitValidationActions: ["check"],
      }),
    }).server(async (args) => {
      const page = await listSbirkaFilingPage({
        ...caller,
        permit: grantThirdPartyOutboundPermit(),
        ico: args.ico,
        type: args.type,
        year: args.year,
        limit: args.limit,
        cursor: args.cursor,
      });
      return Result.isError(page)
        ? raiseChatToolError(toChatError(page.error))
        : projected({
            payload: page.value,
            refRegistry,
            schema: LIST_SBIRKA_FILINGS_PROJECTION,
            toolName: LIST_BUSINESS_REGISTRY_FILINGS_CHAT_TOOL,
            args,
          });
    }),
    [READ_BUSINESS_REGISTRY_FILING_CHAT_TOOL]: toolDefinition({
      name: READ_BUSINESS_REGISTRY_FILING_CHAT_TOOL,
      description:
        "Fetch an original Collection of Deeds attachment as an expiring download with its text layer when available. " +
        "When several attachments exist, choose an attachmentId from the answer and call again.",
      // The IČO checksum and the register's id formats run at execution.
      inputSchema: toTanStackToolSchema(readInput, {
        nullUnionStrategy: "json-schema",
        omitValidationActions: ["check"],
      }),
    }).server(async (args, context) => {
      const delivered = await deliverSbirkaFiling({
        ...caller,
        permit: grantThirdPartyOutboundPermit(),
        filingId: args.filingId,
        attachmentId: args.attachmentId,
        includeText: args.includeText,
        scopedDb,
        // A stopped turn downloads, scans and stores nothing. Without a turn
        // signal each register request still carries its own deadline.
        signal: context?.abortSignal ?? AbortSignal.any([]),
        source: downloadSource,
      });
      return Result.isError(delivered)
        ? raiseChatToolError(toChatError(delivered.error))
        : projected({
            payload: delivered.value,
            refRegistry,
            schema: SBIRKA_FILE_DELIVERY_CHAT_PROJECTION,
            toolName: READ_BUSINESS_REGISTRY_FILING_CHAT_TOOL,
            args,
          });
    }),
  };
};
