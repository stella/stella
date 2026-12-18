import { Result } from "better-result";

import { normalizeUnicode } from "@stll/text-normalize";

import type { SafeDbError } from "@/api/db/safe-db-types";
import type { MentionedEntity } from "@/api/handlers/chat/mentioned-entities";
import {
  type InputRefParam,
  READ_TOOL_REF_FIELD_MAP,
  type RegistryReadToolName,
} from "@/api/handlers/chat/tools/registry-adapter/ref-field-map";
import type { SafeId } from "@/api/lib/branded-types";
import type { ChatRefRegistry } from "@/api/lib/chat/ref-registry";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";
import { brandPersistedEntityId } from "@/api/lib/safe-id-boundaries";
import type { McpRequestResources } from "@/api/mcp/context";

/** The parameter a single-item read names its item by. */
export const ENTITY_ID_PARAM = "document_id";

/**
 * Whether `toolName` reads one matter item named by `document_id`, as its chat
 * ref declaration says, so a read added later is held without a list to
 * update.
 */
const readsOneEntity = (toolName: RegistryReadToolName): boolean => {
  const entry = READ_TOOL_REF_FIELD_MAP[toolName];
  return entry.chatProjectable && namesEntityById(entry.inputRefs);
};

const namesEntityById = (inputRefs: readonly InputRefParam[]): boolean =>
  inputRefs.some(
    (ref) => ref.kind === "entity" && ref.param === ENTITY_ID_PARAM,
  );

/**
 * How two item names compare when deciding whether one stands in for the
 * other: Unicode-normalized, case-folded, whitespace-collapsed.
 */
const nameKey = (name: string): string =>
  normalizeUnicode(name, "NFKC").replaceAll(/\s+/gu, " ").trim().toLowerCase();

/**
 * The name of a matter item the read context can reach, or null when there is
 * none; the read itself then answers "not found".
 */
export type EntityNameLookup = (
  entityId: SafeId<"entity">,
) => Promise<Result<string | null, SafeDbError>>;

export const entityNameLookupOf =
  (
    context: Pick<McpRequestResources, "accessibleWorkspaceIds" | "safeDb">,
  ): EntityNameLookup =>
  async (entityId) => {
    if (context.accessibleWorkspaceIds.length === 0) {
      return Result.ok(null);
    }
    const row = await context.safeDb((tx) =>
      tx.query.entities.findFirst({
        where: {
          id: { eq: entityId },
          workspaceId: { in: context.accessibleWorkspaceIds },
        },
        columns: { name: true },
      }),
    );
    return row.map((found) => found?.name ?? null);
  };

type HoldReadToMentionedEntitiesProps = {
  toolName: RegistryReadToolName;
  /** The read's arguments after ref dehydration and boundary normalization. */
  args: Record<string, unknown>;
  mentionedEntities: readonly MentionedEntity[];
  refRegistry: ChatRefRegistry;
  entityNameOf: EntityNameLookup;
};

/**
 * Keep a turn whose user linked matter items from reading a different item
 * that only shares a linked item's name: the same file name in another matter
 * is not the document the person pointed at. The refusal names the linked
 * item's ref, so the model reads that one instead. Reads of a linked item,
 * of an item with another name, and every read in a turn without links pass
 * unchanged.
 */
export const holdReadToMentionedEntities = async ({
  toolName,
  args,
  mentionedEntities,
  refRegistry,
  entityNameOf,
}: HoldReadToMentionedEntitiesProps): Promise<
  Result<Record<string, unknown>, ChatToolError>
> => {
  if (mentionedEntities.length === 0 || !readsOneEntity(toolName)) {
    return Result.ok(args);
  }
  const requested = args[ENTITY_ID_PARAM];
  if (
    typeof requested !== "string" ||
    mentionedEntities.some((entity) => entity.entityId === requested)
  ) {
    return Result.ok(args);
  }
  const name = await entityNameOf(brandPersistedEntityId(requested));
  if (Result.isError(name)) {
    return Result.err(
      new ChatToolError({
        kind: "transient",
        message:
          "This read could not be checked against the documents the user linked. Try again.",
        cause: name.error,
      }),
    );
  }
  if (name.value === null) {
    return Result.ok(args);
  }
  const requestedKey = nameKey(name.value);
  const linked = mentionedEntities.find(
    (entity) => nameKey(entity.name) === requestedKey,
  );
  if (linked === undefined) {
    return Result.ok(args);
  }
  const linkedRef = refRegistry.toEntityRef(linked);
  return Result.err(
    new ChatToolError({
      kind: "invalid-input",
      message:
        `This is not the document the user linked: it only shares the name of ${linkedRef}. ` +
        `Read ${linkedRef} by passing it as ${ENTITY_ID_PARAM}. If the user also wants this ` +
        "other document, ask them to link it.",
    }),
  );
};
