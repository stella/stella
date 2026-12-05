import { Result } from "better-result";
import * as v from "valibot";

import { businessRegistryQuerySchema } from "@stll/api-contract/domain-schemas";
import {
  arrayFromQuery,
  numberFromString,
} from "@stll/api-contract/http-input";
import {
  isSbirkaAttachmentId,
  isSbirkaFilingId,
  normalizeIco,
  validateIco,
} from "@stll/business-registries/sbirka";

import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import {
  deliverSbirkaFiling,
  listSbirkaFilingPage,
  SBIRKA_FILINGS_PAGE_SIZE,
  type SbirkaFilingPage,
} from "@/api/lib/business-registries/sbirka-filings";
import { paginationCursorSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  type FileDelivery,
  fileDeliveryTextQuery,
} from "@/api/lib/file-delivery/delivery";
import { LIMITS } from "@/api/lib/limits";
import { callerDownloadSource } from "@/api/lib/s3-presign";

const filingIdSchema = v.pipe(
  v.string(),
  v.maxLength(LIMITS.mcpRegistryFilingIdMaxChars),
  v.check(isSbirkaFilingId, "Use a filing id from the company's filing list."),
);

const querySchema = v.object({
  q: v.optional(
    v.pipe(
      businessRegistryQuerySchema,
      v.description(
        "Czech company number (IČO), including any leading zero. Required to list filings.",
      ),
      v.transform(normalizeIco),
      v.check(validateIco, "Enter a valid Czech IČO."),
    ),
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
      v.description(
        "One filing id from the list. With detail=full the filing's original attachment is fetched.",
      ),
    ),
  ),
  detail: v.optional(
    v.pipe(
      v.picklist(["standard", "full"]),
      v.description(
        "standard lists filing metadata; full with one id fetches the filing as a file delivery.",
      ),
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
        "Attachment to fetch when the filing has several; omit for a filing with one.",
      ),
    ),
  ),
  include_text: fileDeliveryTextQuery.include_text,
});

/** A page of filings, or with detail=full the one filing's file delivery. */
type FilingsAnswer = SbirkaFilingPage | FileDelivery;

const invalidSelection = (path: string, message: string) =>
  new HandlerError({
    status: 400,
    code: "validation_error",
    message,
    issues: [{ path, message }],
  });

const businessRegistryFilings = createSafeRootHandler(
  {
    // A fetch stores the filing as an expiring delivery owned by the caller.
    effect: "write",
    contract: "patch",
    contentDelivery: {
      type: "none",
      reason:
        "Hands over a public register filing through the caller's expiring file delivery.",
    },
    description:
      "List a Czech company's Collection of Deeds (Sbírka listin) by IČO in q, optionally filtered by filing type and year; continue with cursor and the same filters. " +
      "Pass one returned id in ids with detail=full to fetch that filing's original attachment as an expiring file delivery; " +
      "a filing with several attachments answers attachment_required with the choices for attachmentId. " +
      "Read more text with read_file_delivery_text; file it into a matter by passing downloadUrl to save_document.",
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
  },
  async function* ({ query, request, scopedDb, session, user }) {
    const caller = {
      organizationId: session.activeOrganizationId,
      userId: user.id,
      permit: grantThirdPartyOutboundPermit(),
    };
    const [filingId] = query.ids ?? [];
    if (query.detail === "full") {
      if (filingId === undefined) {
        return yield* Result.err(
          invalidSelection("ids", "Pass one filing id to fetch its file."),
        );
      }
      const delivered = await deliverSbirkaFiling({
        ...caller,
        filingId,
        attachmentId: query.attachmentId,
        includeText: query.include_text,
        scopedDb,
        signal: request.signal,
        source: callerDownloadSource(session),
      });
      if (Result.isError(delivered)) {
        return yield* Result.err(delivered.error);
      }
      return Result.ok<FilingsAnswer>(delivered.value);
    }
    if (query.q === undefined) {
      return yield* Result.err(
        invalidSelection("q", "Pass the company's IČO to list its filings."),
      );
    }
    const page = await listSbirkaFilingPage({
      ...caller,
      ico: query.q,
      ids: query.ids,
      type: query.type,
      year: query.year,
      limit: query.limit,
      cursor: query.cursor,
    });
    if (Result.isError(page)) {
      return yield* Result.err(page.error);
    }
    return Result.ok<FilingsAnswer>(page.value);
  },
);

export default businessRegistryFilings;
