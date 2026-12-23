import { Result } from "better-result";
import * as v from "valibot";

import {
  isSbirkaAttachmentId,
  isSbirkaFilingId,
} from "@stll/business-registries/sbirka";

import {
  ACCOUNT_ACCESS,
  createSafeRootHandler,
  safeHandlerResponseSchemas,
} from "@/api/lib/api-handlers";
import { grantThirdPartyOutboundPermit } from "@/api/lib/auth/third-party-outbound-permit";
import {
  deliverSbirkaFiling,
  SBIRKA_FILING_PERMISSIONS,
} from "@/api/lib/business-registries/sbirka-filings";
import {
  fileDeliverySchema,
  fileDeliveryTextInput,
} from "@/api/lib/file-delivery/delivery";
import { LIMITS } from "@/api/lib/limits";
import { callerDownloadSource } from "@/api/lib/s3-presign";

const sbirkaFilingDeliveryBodySchema = v.strictObject({
  filingId: v.pipe(
    v.string(),
    v.maxLength(LIMITS.mcpRegistryFilingIdMaxChars),
    v.check(
      isSbirkaFilingId,
      "Use a filing id listed by contacts.business-registries.filings.list.",
    ),
    v.description("A filing id from the company's filing list."),
  ),
  attachmentId: v.optional(
    v.pipe(
      v.string(),
      v.maxLength(LIMITS.mcpRegistryAttachmentIdMaxChars),
      v.check(
        isSbirkaAttachmentId,
        "Use an attachmentId from the attachment_required answer.",
      ),
      v.description(
        "Attachment to fetch when the filing has several; omit for a filing with one.",
      ),
    ),
  ),
  includeText: fileDeliveryTextInput.include_text,
});

const createBusinessRegistryFilingDelivery = createSafeRootHandler(
  {
    // The filing is stored as an expiring delivery owned by the caller.
    effect: "write",
    contract: "patch",
    contentDelivery: {
      type: "none",
      reason:
        "Hands over a public register filing through the caller's expiring file delivery.",
    },
    description:
      "Fetch one Czech Collection of Deeds filing's original attachment as an expiring file delivery. " +
      "Pass a filing id listed by contacts.business-registries.filings.list; a filing with several attachments answers attachment_required with the choices in attachments. " +
      "Read more text with read_file_delivery_text; file it into a matter by passing downloadUrl to save_document.",
    permissions: SBIRKA_FILING_PERMISSIONS,
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: {
      type: "capability",
      readClass: "tenant",
      reason: "contact_directory",
      consumesServices: true,
    },
    access: "read",
    aggregateMutation: {
      type: "independent",
      reason:
        "Stores one new expiring file delivery owned by the caller; no shared record changes.",
    },
    // The register's pages, the attachment download, the scan and the
    // store run in one request; the CLI waits for all of them.
    requestTimeoutMs: 120_000,
    body: sbirkaFilingDeliveryBodySchema,
    response: safeHandlerResponseSchemas(fileDeliverySchema),
  },
  async function* ({ body, request, scopedDb, session, user }) {
    const delivered = await deliverSbirkaFiling({
      organizationId: session.activeOrganizationId,
      userId: user.id,
      permit: grantThirdPartyOutboundPermit(),
      filingId: body.filingId,
      attachmentId: body.attachmentId,
      includeText: body.includeText,
      scopedDb,
      signal: request.signal,
      source: callerDownloadSource(session),
    });
    if (Result.isError(delivered)) {
      return yield* Result.err(delivered.error);
    }
    return Result.ok(delivered.value);
  },
);

export default createBusinessRegistryFilingDelivery;
