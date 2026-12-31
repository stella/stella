import * as v from "valibot";

import { fieldRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema, uuidSchema } from "@/api/lib/custom-schema";
import {
  FIELD_VALUE_WRITE_PERMISSIONS,
  multiSelectChangeSchema,
  upsertFieldContentSchema,
  writeFieldValue,
} from "@/api/lib/fields/write-field";

const config = {
  effect: "write",
  contract: "replace",
  precondition: { type: "revision", fields: ["expectedFieldId"] },
  description:
    "Set a document's value for a property (a cell in the matter's table). " +
    "Pass expectedFieldId from the cell you read, or empty for a blank cell. " +
    "Pass the document entityId, the propertyId (from list_properties), and " +
    "a content object whose 'type' matches the property's value type: text " +
    "(value: string), single-select (value: string or null), multi-select " +
    "(value: array of strings, replacing the options; or type " +
    "multi-select-change with added and removed options, keeping the rest), " +
    "date (value: ISO YYYY-MM-DD or null), or int " +
    "(value: integer, optional currency: 3-letter ISO code). An empty value " +
    "clears the cell, as does null content.",
  permissions: FIELD_VALUE_WRITE_PERMISSIONS,
  accountAccess: ACCOUNT_ACCESS.sandbox,
  realtime: fieldRealtimeUpdates,
  mcp: { type: "tool", name: "set_field_value" },
  body: v.object({
    expectedFieldId: v.union([uuidSchema, v.literal("empty")]),
    propertyId: resourceIdSchema("property", {
      description: "Property ID, as returned by list_properties",
    }),
    entityId: resourceIdSchema("entity", {
      description: "Document entity ID whose cell to set",
    }),
    content: v.nullable(
      v.union([upsertFieldContentSchema, multiSelectChangeSchema]),
    ),
  }),
} satisfies WorkspaceHandlerConfig;

const upsertField = createSafeHandler(
  config,
  async function* ({
    safeDb,
    workspaceId,
    body,
    user,
    memberRole,
    recordAuditEvent,
  }) {
    return yield* writeFieldValue({
      safeDb,
      authority: memberRole,
      workspaceId,
      userId: user.id,
      recordAuditEvent,
      entityId: body.entityId,
      propertyId: body.propertyId,
      content: body.content,
      // A delta merges into the locked set. Only replacements require the
      // stored row to be the one that was opened.
      expectedFieldId:
        body.content?.type === "multi-select-change"
          ? undefined
          : body.expectedFieldId,
    });
  },
);

export default upsertField;
