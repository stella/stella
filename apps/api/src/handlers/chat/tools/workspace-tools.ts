import { toolDefinition } from "@tanstack/ai";
import { panic, Result } from "better-result";
import * as v from "valibot";

import { parsePlainDate } from "@stll/time";

import { safeDbFromScoped } from "@/api/db/safe-db";
import type { ScopedDb } from "@/api/db/safe-db";
import type { FieldContent, PropertyContent } from "@/api/db/schema-validators";
import { UPDATE_ENTITY_FIELDS_TOOL_NAME } from "@/api/handlers/chat/tools/native-chat-tool-names";
import { toTanStackToolSchema } from "@/api/handlers/chat/tools/tanstack-tool-schema";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { AccessibleWorkspace } from "@/api/lib/auth/accessible-workspace";
import type { SafeId } from "@/api/lib/branded-types";
import type { ChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { CHAT_ENTITY_REF_PREFIX } from "@/api/lib/chat/ref-registry";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { formatIsoDateForDisplay } from "@/api/lib/date-format";
import { ChatToolError, HandlerError } from "@/api/lib/errors/tagged-errors";
import { recordText } from "@/api/lib/fields/record-text";
import { writeFieldValue } from "@/api/lib/fields/write-field";
import type { FieldWriteContent } from "@/api/lib/fields/write-field";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import { isRecord } from "@/api/lib/type-guards";

const refSchema = (description: string) =>
  v.pipe(v.string(), v.description(description));

// -----------------------------------------------------------------
// Matter tools (workspace-scoped, explicit workspaceId)
// -----------------------------------------------------------------

/** Summarize a field value into a human-readable string. */
const formatFieldValue = (content: FieldContent): string => {
  switch (content.type) {
    case "text":
      return content.value;
    case "single-select":
      return content.value ?? "";
    case "money":
      return `${content.amountCents} ${content.currency}`;
    case "person":
      return content.name;
    case "multi-select":
      return content.value.join(", ");
    case "date": {
      if (!content.value) {
        return "";
      }

      return formatIsoDateForDisplay({ isoDate: content.value });
    }
    case "int":
      return content.currency
        ? `${content.value} ${content.currency}`
        : String(content.value);
    case "file":
      return `[file: ${content.fileName}]`;
    case "pending":
      return "(pending)";
    case "error":
      return "(error)";
    case "unsupported":
    case "clip":
      return "(unsupported)";
    case "record":
      return recordText(content.state);
    default:
      content satisfies never;
      return panic(`Unhandled content: ${String(content)}`);
  }
};

/**
 * Who a field write is made for. The write goes through `writeFieldValue`,
 * which checks this authority and records the audit event; without a
 * recorder (schema-only construction) the tool refuses to write.
 */
export type ChatFieldWriter = {
  authority: AuthorizedMemberRole;
  recordAuditEvent: AuditRecorder | undefined;
  userId: SafeId<"user">;
  /** Writes are refused unless the matter's status here is "active". */
  workspaceStatusById: ReadonlyMap<string, AccessibleWorkspace["status"]>;
};

type WorkspaceToolsContext = {
  allowedWorkspaceIds: readonly SafeId<"workspace">[];
  fieldWriter: ChatFieldWriter;
  refRegistry: ChatRefRegistry;
  scopedDb: ScopedDb;
};

type CreatedDocumentToolOutputProps = {
  entityId: SafeId<"entity">;
  fileName: string;
  refRegistry: ChatRefRegistry;
  workspaceId: SafeId<"workspace">;
};

export const buildCreatedDocumentToolOutput = ({
  entityId,
  fileName,
  refRegistry,
  workspaceId,
}: CreatedDocumentToolOutputProps) => {
  const entityRef = refRegistry.toEntityRef({ entityId, workspaceId });
  const matterRef = refRegistry.toMatterRef(workspaceId);
  const href = `${CHAT_ENTITY_REF_PREFIX}${entityRef}`;

  return {
    success: true as const,
    fileName,
    entityRef,
    matterRef,
    href,
    mention: refRegistry.toEntityMention({
      entityId,
      label: fileName,
      workspaceId,
    }),
  };
};

/**
 * Enumerate the allowed matters by their chat refs, never their UUIDs: this
 * description is serialized into the provider-visible tool catalog every
 * turn, so a raw workspace id here would hand the model exactly the tenant
 * identifier the ref invariant exists to keep away from it (and did, before
 * this took refs).
 */
const matterRefSchema = (allowedMatterRefs: readonly string[]) =>
  v.pipe(
    v.string(),
    v.description(
      "The matter ref to operate on. " +
        `Allowed values: ${allowedMatterRefs.join(", ")}`,
    ),
  );

const updateEntityFieldsOutputSchema = v.strictObject({
  success: v.literal(true),
  entityRef: v.string(),
  propertyRef: v.string(),
  newValue: v.string(),
});

type UpdateEntityFieldsOutput = v.InferOutput<
  typeof updateEntityFieldsOutputSchema
>;

const requireAllowedWorkspaceId = ({
  allowedIds,
  workspaceId,
}: {
  allowedIds: ReadonlySet<string>;
  workspaceId: SafeId<"workspace">;
}): Result<SafeId<"workspace">, ChatToolError> =>
  allowedIds.has(workspaceId)
    ? Result.ok(workspaceId)
    : Result.err(
        new ChatToolError({
          kind: "not-found",
          message: "Matter not in the allowed set.",
        }),
      );

type FieldContentForValueArgs = {
  content: PropertyContent;
  value: string | number | string[] | null;
};

/**
 * The field content a tool value writes for a property, or `null` when an
 * `int` property is cleared (nothing is written for an empty value).
 */
export const fieldContentForValue = ({
  content: propertyContent,
  value,
}: FieldContentForValueArgs): Result<
  FieldWriteContent | null,
  ChatToolError
> => {
  const invalid = (message: string) =>
    Result.err(new ChatToolError({ kind: "invalid-input", message }));
  const propType = propertyContent.type;
  switch (propType) {
    case "file":
      return invalid(
        'Property is "file"; use the document creation or upload tools instead.',
      );
    case "money":
    case "person":
      return invalid(
        `Property is "${propType}"; set it from the workspace UI.`,
      );
    case "record":
      return invalid(
        'Property is "record"; its value comes from its data source or AI column, not a write.',
      );
    case "text": {
      if (typeof value !== "string") {
        return invalid(
          `Property is "text"; pass a string value, not ${typeof value}.`,
        );
      }
      return Result.ok({ version: 1, type: "text", value });
    }
    case "single-select": {
      if (value !== null && typeof value !== "string") {
        return invalid(
          `Property is "single-select"; pass a string or null, not ${typeof value}.`,
        );
      }
      if (
        value !== null &&
        "options" in propertyContent &&
        Array.isArray(propertyContent.options)
      ) {
        const valid = new Set(
          propertyContent.options.flatMap((option) =>
            isRecord(option) && typeof option.value === "string"
              ? [option.value]
              : [],
          ),
        );
        if (!valid.has(value)) {
          return invalid(
            `Invalid option "${value}". Valid: ${[...valid].join(", ")}`,
          );
        }
      }
      return Result.ok({ version: 1, type: "single-select", value });
    }
    case "multi-select": {
      if (!Array.isArray(value)) {
        return invalid('Property is "multi-select"; pass an array of strings.');
      }
      return Result.ok({ version: 1, type: "multi-select", value });
    }
    case "date": {
      if (
        value !== null &&
        (typeof value !== "string" || parsePlainDate(value) === null)
      ) {
        return invalid(
          'Property is "date"; pass an ISO date string (YYYY-MM-DD) or null.',
        );
      }
      return Result.ok({ version: 1, type: "date", value });
    }
    case "int": {
      if (value !== null && typeof value !== "number") {
        return invalid(
          `Property is "int"; pass a number or null, not ${typeof value}.`,
        );
      }
      return Result.ok(
        value === null
          ? null
          : { version: 1, type: "int", value, currency: null },
      );
    }
    default:
      return panic("Unhandled property type in update-entity-fields tool");
  }
};

/** The chat error for a field write the owner refused. */
const toChatToolError = ({
  error,
  entityRef,
}: {
  error: unknown;
  entityRef: string;
}): ChatToolError => {
  if (!HandlerError.is(error)) {
    return new ChatToolError({
      kind: "server-defect",
      message: "The field could not be updated.",
      cause: error,
    });
  }
  switch (error.status) {
    case 403:
      return new ChatToolError({
        kind: "unavailable",
        message: "You do not have permission to change fields in this matter.",
      });
    case 404:
      return new ChatToolError({
        kind: "not-found",
        message: `Entity "${entityRef}" not found.`,
      });
    case 409:
      return new ChatToolError({
        kind: "invalid-input",
        message: `Entity "${entityRef}" is read-only.`,
      });
    case 400:
      return new ChatToolError({
        kind: "invalid-input",
        message: error.message,
      });
    case 401:
    case 402:
    case 413:
    case 422:
    case 426:
    case 428:
    case 429:
    case 500:
    case 502:
    case 503:
      return new ChatToolError({
        kind: "server-defect",
        message: "The field could not be updated.",
        cause: error,
      });
    default:
      error.status satisfies never;
      return panic(`Unhandled handler status: ${String(error.status)}`);
  }
};

export const createWorkspaceTools = ({
  allowedWorkspaceIds,
  fieldWriter,
  refRegistry,
  scopedDb,
}: WorkspaceToolsContext) => {
  if (allowedWorkspaceIds.length === 0) {
    return {};
  }

  const allowedWorkspaceIdSet: ReadonlySet<string> = new Set(
    allowedWorkspaceIds,
  );
  const wsSchema = matterRefSchema(
    allowedWorkspaceIds.map((id) => refRegistry.offerMatterRef(id)),
  );

  return {
    [UPDATE_ENTITY_FIELDS_TOOL_NAME]: toolDefinition({
      name: UPDATE_ENTITY_FIELDS_TOOL_NAME,
      description:
        "Update a metadata field on an entity (document, " +
        "task, file). The property type is looked up " +
        "automatically; just pass the value. For " +
        "single-select: pass the option label as a string. " +
        "For text: pass a string. For date: pass an ISO " +
        "date string (YYYY-MM-DD) or null. For int: pass a " +
        "number. For multi-select: pass an array of " +
        "strings.",
      needsApproval: true,
      inputSchema: toTanStackToolSchema(
        v.strictObject({
          matterRef: wsSchema,
          entityRef: refSchema(
            "The entity ref (ent_N) of the entity to update, from read tools",
          ),
          expectedFieldId: v.pipe(
            v.nullable(resourceIdSchema("field")),
            v.description(
              "Field id from read_document, or null if this cell is blank.",
            ),
          ),
          propertyRef: refSchema(
            "The property ref (prop_N), from external_list_properties",
          ),
          value: v.pipe(
            v.union([v.string(), v.number(), v.array(v.string()), v.null_()]),
            v.description("New value for the field"),
          ),
        }),
      ),
      outputSchema: toTanStackToolSchema(updateEntityFieldsOutputSchema),
    }).server(async (input) => {
      // Ref resolution is synchronous; the database work below stays outside
      // `Result.gen`, whose generator would re-raise a rejected query as a
      // `Panic` instead of the query's own error.
      const target = Result.gen(function* () {
        const resolvedMatter = yield* refRegistry.resolveMatterRefs([
          input.matterRef,
        ]);
        const allowedWorkspaceId = yield* requireAllowedWorkspaceId({
          allowedIds: allowedWorkspaceIdSet,
          workspaceId:
            resolvedMatter.at(0) ??
            panic("resolved matter ref list is unexpectedly empty"),
        });
        const resolvedEntity = yield* refRegistry.resolveEntityRefTargets([
          input.entityRef,
        ]);
        const entityTarget =
          resolvedEntity.at(0) ??
          panic("resolved entity ref list is unexpectedly empty");
        if (entityTarget.workspaceId !== allowedWorkspaceId) {
          return Result.err(
            new ChatToolError({
              kind: "invalid-input",
              message: `Entity "${input.entityRef}" does not belong to matter "${input.matterRef}".`,
            }),
          );
        }
        const entityId = entityTarget.entityId;
        const resolvedProperty = yield* refRegistry.resolvePropertyRefs([
          input.propertyRef,
        ]);
        const propertyId =
          resolvedProperty.at(0) ??
          panic("resolved property ref list is unexpectedly empty");
        return Result.ok({ allowedWorkspaceId, entityId, propertyId });
      });
      if (Result.isError(target)) {
        throw target.error;
      }
      const { allowedWorkspaceId, entityId, propertyId } = target.value;
      // An archived matter stays read-only here as it is over REST and MCP; a
      // matter without a known status is not assumed to be active.
      if (
        fieldWriter.workspaceStatusById.get(allowedWorkspaceId) !== "active"
      ) {
        throw new ChatToolError({
          kind: "unavailable",
          message: `Matter "${input.matterRef}" is not active; its fields cannot be changed.`,
        });
      }
      const { recordAuditEvent } = fieldWriter;
      if (recordAuditEvent === undefined) {
        throw new ChatToolError({
          kind: "unavailable",
          message: "Fields cannot be changed from this conversation.",
        });
      }
      const updated = await (async (): Promise<
        Result<UpdateEntityFieldsOutput, ChatToolError>
      > => {
        const { value } = input;
        const property = await scopedDb((tx) =>
          tx.query.properties.findFirst({
            columns: { id: true, content: true },
            where: {
              id: { eq: propertyId },
              workspaceId: { eq: allowedWorkspaceId },
            },
          }),
        );

        if (!property) {
          return Result.err(
            new ChatToolError({
              kind: "not-found",
              message: `Property "${input.propertyRef}" not found in matter "${input.matterRef}". Discover property refs with external_list_properties.`,
            }),
          );
        }

        const fieldContent = fieldContentForValue({
          content: property.content,
          value,
        });
        if (Result.isError(fieldContent)) {
          return Result.err(fieldContent.error);
        }
        const content = fieldContent.value;

        const written = await Result.gen(() =>
          writeFieldValue({
            safeDb: safeDbFromScoped(scopedDb),
            authority: fieldWriter.authority,
            workspaceId: allowedWorkspaceId,
            userId: fieldWriter.userId,
            recordAuditEvent,
            entityId,
            propertyId,
            expectedFieldId: input.expectedFieldId ?? "empty",
            content,
          }),
        );
        if (Result.isError(written)) {
          return Result.err(
            toChatToolError({
              error: written.error,
              entityRef: input.entityRef,
            }),
          );
        }

        return Result.ok({
          success: true as const,
          entityRef: input.entityRef,
          propertyRef: input.propertyRef,
          newValue: content === null ? "" : formatFieldValue(content),
        });
      })();
      // TanStack AI reports a tool failure by the error its server function
      // throws.
      if (Result.isError(updated)) {
        throw updated.error;
      }
      return updated.value;
    }),
  };
};
