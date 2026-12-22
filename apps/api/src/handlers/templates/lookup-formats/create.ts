import { panic, Result } from "better-result";
import * as v from "valibot";

import { LOOKUP_REGISTRIES } from "@stll/docx-engine/types";

import { templateLookupFormats } from "@/api/db/schema";
import { templateLookupFormatRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import {
  FORMAT_LIMITS,
  toResponse,
} from "@/api/handlers/templates/lookup-formats/projection";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { displayNameSchema } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { authorizeOrganizationReplay } from "@/api/lib/idempotency/organization-replay-authorization";

const config = {
  effect: "write",
  contract: "patch",
  idempotency: { type: "replay" },
  description:
    "Save a reusable company specification format for colleagues in the active organization.",
  permissions: { template: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: templateLookupFormatRealtimeUpdates,
  mcp: {
    type: "capability",
    reason: "template_authoring_ui",
    consumesServices: false,
  },
  body: v.strictObject({
    registry: v.picklist(LOOKUP_REGISTRIES),
    name: displayNameSchema({ maxLength: FORMAT_LIMITS.name }),
    format: v.pipe(
      v.string(),
      v.minLength(1),
      v.maxLength(FORMAT_LIMITS.format),
    ),
  }),
} satisfies HandlerConfig;

const createLookupFormat = createSafeRootHandler(
  config,
  async function* ({ safeDb, session, body, recordAuditEvent }) {
    const name = body.name.trim();
    if (!name || !body.format.trim()) {
      return Result.err(
        new HandlerError({
          status: 400,
          message: "Name and format must not be empty",
        }),
      );
    }
    const row = yield* Result.await(
      safeDb(async (tx) => {
        const rows = await tx
          .insert(templateLookupFormats)
          .values({
            organizationId: session.activeOrganizationId,
            registry: body.registry,
            name,
            format: body.format,
          })
          .returning();
        const created =
          rows.at(0) ?? panic("Lookup format insert returned no row");
        await recordAuditEvent(tx, {
          action: AUDIT_ACTION.CREATE,
          resourceType: AUDIT_RESOURCE_TYPE.TEMPLATE_LOOKUP_FORMAT,
          resourceId: created.id,
          changes: {
            created: { old: null, new: { registry: created.registry } },
          },
        });
        return created;
      }),
    );
    return Result.ok(toResponse(row));
  },
  { authorize: authorizeOrganizationReplay },
);

export default createLookupFormat;
