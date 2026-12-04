import { toolDefinition } from "@tanstack/ai";
import { Result } from "better-result";
import * as v from "valibot";

import {
  BUSINESS_REGISTRY_LOOKUP_DETAILS,
  type BusinessRegistrySlug,
} from "@stll/api-contract";

import {
  buildMcpContextFromChat,
  type ChatRegistryContextDeps,
} from "@/api/handlers/chat/tools/registry-adapter/mcp-chat-context";
import { toRegistryChatToolError } from "@/api/handlers/chat/tools/registry-adapter/registry-tool-error";
import { runRegistryReadTool } from "@/api/handlers/chat/tools/registry-adapter/run-registry-tool";
import { toToolInputSchema } from "@/api/handlers/chat/tools/registry-adapter/tool-input-schema";
import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import { raiseChatToolError } from "@/api/handlers/chat/tools/tool-failure";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import type { SafeId } from "@/api/lib/branded-types";
import {
  executeRegistryLookup,
  LOOKUP_DETAIL_DESCRIPTION,
  type RegistryHandler,
  type RegistryJurisdictionCode,
  SLOVAK_REGISTRY_GUIDANCE,
  validateRegistryLookupSelection,
} from "@/api/lib/business-registries/dispatch";
import type { ChatRefRegistry } from "@/api/lib/chat/ref-registry";
import {
  type ChatToolError,
  HandlerError,
} from "@/api/lib/errors/tagged-errors";
import { isRecord } from "@/api/lib/type-guards";
import {
  ACTION_COST_CALL_KIND,
  actionRequestObserver,
} from "@/api/lib/usage/action-costs/context";
import type { WebSearchProvider } from "@/api/lib/web-search/types";
import {
  LIST_BUSINESS_REGISTRY_FILINGS_DEFINITION,
  READ_BUSINESS_REGISTRY_FILING_DEFINITION,
} from "@/api/mcp/business-registry-filing-tools";
import { hasMcpToolAuthority } from "@/api/mcp/write-tool-authority";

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

  const inputSchema = v.strictObject({
    jurisdiction: v.pipe(
      v.picklist(picklistOptions),
      v.description(
        "ISO 3166-1 alpha-2 country code for the registry to query, or " +
          "'EU' for VIES VAT validation or '001' for the worldwide GLEIF register.",
      ),
    ),
    query: v.pipe(
      v.string(),
      v.description(
        QUERY_DESCRIPTION_BASE + nameSearchGuidance + canonicalOnlySuffix,
      ),
    ),
    registry: v.optional(
      v.pipe(
        v.picklist(registryOptions),
        v.description(registryDescription(enabledHandlers)),
      ),
    ),
    detail: v.optional(
      v.pipe(
        v.picklist(BUSINESS_REGISTRY_LOOKUP_DETAILS),
        v.description(LOOKUP_DETAIL_DESCRIPTION),
      ),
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
      const invalidSelection = validateRegistryLookupSelection(
        handler.slug,
        detail,
        query,
      );
      if (invalidSelection) {
        return raiseChatToolError(
          toRegistryChatToolError({
            type: "structured",
            code: "validation_error",
            message: invalidSelection.message,
            hint: SLOVAK_REGISTRY_GUIDANCE,
          }),
        );
      }
      const result = await executeRegistryLookup({
        observer,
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

type CreateFilingToolsOptions = {
  contextDeps: ChatRegistryContextDeps;
  refRegistry: ChatRefRegistry;
};

export const createBusinessRegistryFilingReadTools = ({
  contextDeps,
  refRegistry,
}: CreateFilingToolsOptions) => {
  const context = buildMcpContextFromChat(contextDeps);
  const listDefinition = LIST_BUSINESS_REGISTRY_FILINGS_DEFINITION;
  const readDefinition = READ_BUSINESS_REGISTRY_FILING_DEFINITION;
  if (
    !hasMcpToolAuthority(context, listDefinition) ||
    !hasMcpToolAuthority(context, readDefinition)
  ) {
    return {};
  }
  const register = <
    const TDefinition extends typeof listDefinition | typeof readDefinition,
  >(
    definition: TDefinition,
  ) =>
    toolDefinition({
      name: definition.name,
      description: definition.description,
      inputSchema: toToolInputSchema(definition.inputSchema),
    }).server(async (args: unknown) => {
      const result = await runRegistryReadTool({
        toolName: definition.name,
        args: isRecord(args) ? args : {},
        context: {
          ...context,
          thirdPartyOutboundPermit: grantThirdPartyOutboundPermit(),
        },
        refRegistry,
      });
      return Result.isError(result)
        ? raiseChatToolError(result.error)
        : result.value;
    });
  return {
    [listDefinition.name]: register(listDefinition),
    [readDefinition.name]: register(readDefinition),
  };
};
