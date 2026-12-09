import { Result } from "better-result";
import * as v from "valibot";

import { counterpartyIdentifierSchema } from "@stll/api-contract/domain-schemas";
import {
  arrayFromQuery,
  numberFromString,
} from "@stll/api-contract/http-input";
import {
  normalizeIco,
  SBIRKA_FILING_ID_PATTERN,
  validateIco,
} from "@stll/business-registries/sbirka";

import {
  ACCOUNT_ACCESS,
  createSafeRootHandler,
  safeHandlerResponseSchemas,
} from "@/api/lib/api-handlers";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import {
  listSbirkaFilingPage,
  SBIRKA_FILINGS_PAGE_SIZE,
  type SbirkaFilingDependencies,
} from "@/api/lib/business-registries/sbirka-filings";
import { LIST_SBIRKA_FILINGS_PROJECTION } from "@/api/lib/business-registries/sbirka-tool-contract";
import { paginationCursorSchema } from "@/api/lib/custom-schema";
import { LIMITS } from "@/api/lib/limits";

const filingIdSchema = v.pipe(
  v.string(),
  v.maxLength(LIMITS.mcpRegistryFilingIdMaxChars),
  v.regex(
    SBIRKA_FILING_ID_PATTERN,
    "Use a filing id from the company's filing list.",
  ),
);

const querySchema = v.strictObject({
  query: v.pipe(
    counterpartyIdentifierSchema,
    v.description("Czech company number (IČO), including any leading zero."),
    v.transform(normalizeIco),
    v.check(validateIco, "Enter a valid Czech IČO."),
  ),
  type: v.optional(
    v.pipe(
      v.string(),
      v.maxLength(LIMITS.mcpRegistryFilingTypeMaxChars),
      v.maxBytes(LIMITS.mcpRegistryFilingTypeMaxChars),
      v.description(
        "Filter by a Czech filing type label or part of one, for example účetní závěrka.",
      ),
    ),
  ),
  year: v.optional(
    numberFromString(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(LIMITS.mcpRegistryFilingYearMin),
        v.maxValue(LIMITS.mcpRegistryFilingYearMax),
        v.description("Calendar year of the filing date."),
      ),
    ),
  ),
  limit: v.optional(
    numberFromString(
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
  ),
  cursor: v.optional(paginationCursorSchema()),
  ids: v.optional(
    v.pipe(
      arrayFromQuery(filingIdSchema),
      v.maxLength(1),
      v.description("Narrow the list to one filing id from an earlier page."),
    ),
  ),
});

/** The route; a scaling case passes a register list that makes no request. */
export const createBusinessRegistryFilingsRoute = (
  dependencies?: Pick<SbirkaFilingDependencies, "listSbirkaFilings">,
) =>
  createSafeRootHandler(
    {
      // Each list call spends the caller's register request budget.
      effect: "unverified",
      contract: "patch",
      description:
        "List a Czech company's Collection of Deeds (Sbírka listin) by IČO in query, optionally filtered by filing type and year; continue with cursor and the same filters. " +
        "Fetch a listed filing's original file with contacts.business-registries.filings.deliveries.create.",
      permissions: { workspace: ["read"] },
      accountAccess: ACCOUNT_ACCESS.sandbox,
      mcp: {
        type: "capability",
        readClass: "tenant",
        reason: "contact_directory",
        consumesServices: true,
      },
      access: "read",
      query: querySchema,
      response: safeHandlerResponseSchemas(LIST_SBIRKA_FILINGS_PROJECTION),
    },
    async function* ({ query, session, user }) {
      const page = await listSbirkaFilingPage({
        organizationId: session.activeOrganizationId,
        userId: user.id,
        permit: grantThirdPartyOutboundPermit(),
        ico: query.query,
        ids: query.ids,
        type: query.type,
        year: query.year,
        limit: query.limit,
        cursor: query.cursor,
        dependencies,
      });
      if (Result.isError(page)) {
        return yield* Result.err(page.error);
      }
      return Result.ok(page.value);
    },
  );

const businessRegistryFilings = createBusinessRegistryFilingsRoute();
export default businessRegistryFilings;
