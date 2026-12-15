import { Result } from "better-result";
import * as v from "valibot";

import { exportContacts } from "@/api/handlers/contacts/export";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { markContentDeliveryIntent } from "@/api/lib/files/content-delivery";
import { LIMITS } from "@/api/lib/limits";

export const selectedContactsSchema = v.strictObject({
  contactIds: v.pipe(
    v.array(resourceIdSchema("contact")),
    v.minLength(1),
    v.maxLength(LIMITS.contactsCount),
  ),
});

export default createSafeRootHandler(
  {
    effect: "write",
    aggregateMutation: {
      type: "independent",
      reason: "Reads current contact rows and appends a delivery audit event.",
    },
    contract: "patch",
    accountAccess: ACCOUNT_ACCESS.standard,
    contentDelivery: { type: "audited" },
    description:
      "Export selected organization contacts as a portable CSV string. Call contacts.list to get contact IDs. If any contact is unavailable, refresh the selection and try again.",
    permissions: { workspace: ["read"] },
    access: "read",
    mcp: {
      type: "capability",
      readClass: "tenant",
      reason: "contact_directory",
      consumesServices: false,
    },
    body: selectedContactsSchema,
  },
  async function* ({ safeDb, session, recordAuditEvent, body }) {
    const result = yield* exportContacts({
      safeDb,
      organizationId: session.activeOrganizationId,
      recordAuditEvent,
      scope: { type: "selection", contactIds: body.contactIds },
    });
    if (result.status === "error") {
      return result;
    }
    markContentDeliveryIntent();
    return Result.ok({ csv: result.value.body });
  },
);
