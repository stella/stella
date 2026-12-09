import { Result } from "better-result";

import {
  importContactRows,
  importContactsBodySchema,
} from "@/api/handlers/contacts/import-contacts";
import { createErrorCapture, detached } from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { announceContactSetChanged } from "@/api/lib/resource-realtime";
import { flushContactSearchRepairs } from "@/api/lib/search/projection-repair-flush";
import { flushSearchAfterCommit } from "@/api/lib/search/search-after-commit";

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Import a reviewed batch of up to 500 contacts into the organization " +
    "address book. Supply a caller-generated importRequestId: replaying it " +
    "with the same rows returns the original result, while changing the rows " +
    "is rejected. taxIdScheme selects tax-id validation (none, or " +
    "br_cpf_cnpj checksums with duplicate detection). A row may carry " +
    "external (source and id in the system it came from): a later import " +
    "of the same ref updates a changed contact or reports it unchanged. " +
    "Rows failing the import rules, " +
    "duplicates, and over-limit rows are skipped; all accepted rows commit " +
    "atomically.",
  // A row whose external ref matches a stored contact updates it.
  permissions: { contact: ["create", "update"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    consumesServices: false,
    reason: "contact_directory",
  },
  body: importContactsBodySchema,
} satisfies HandlerConfig;

const importContacts = createSafeRootHandler(
  config,
  async function* ({ body, safeDb, session, user, recordAuditEvent }) {
    const outcome = yield* Result.await(
      importContactRows({
        safeDb,
        organizationId: session.activeOrganizationId,
        userId: user.id,
        recordAuditEvent,
        body,
      }),
    );

    if (outcome.status === "conflict") {
      return Result.err(
        new HandlerError({
          status: 409,
          message: "Import request was already used for different contacts",
        }),
      );
    }

    const writtenContactIds = outcome.result.results.flatMap((result) =>
      result.status === "created" || result.status === "updated"
        ? [result.contactId]
        : [],
    );
    if (writtenContactIds.length > 0) {
      flushSearchAfterCommit(() => {
        detached(
          async () =>
            flushContactSearchRepairs(writtenContactIds).catch(
              createErrorCapture(
                handlerErrorContext("importContacts.flushContactSearchRepairs"),
              ),
            ),
          "contacts-import.flush-contact-search-repairs",
        );
      });
      announceContactSetChanged(session.activeOrganizationId);
    }

    return Result.ok({
      ...outcome.result,
      replayed: outcome.status === "replayed",
    });
  },
);

export default importContacts;
