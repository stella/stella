import { panic, Result } from "better-result";

import { isPublicLawReadName } from "@/api/handlers/chat/tools/corpus-scope";
import type { ChatCodeModeToolMap } from "@/api/handlers/chat/tools/execute/chat-code-mode";
import { ENTITY_ID_PARAM } from "@/api/handlers/chat/tools/mentioned-entity-reads";
import type { RegistryReadToolName } from "@/api/handlers/chat/tools/registry-adapter/ref-field-map";
import { getChatToolPolicy } from "@/api/handlers/chat/tools/tool-policy";
import type { ChatToolMap } from "@/api/lib/chat/chat-tool-types";
import type {
  ChatRefRegistry,
  EntityTarget,
} from "@/api/lib/chat/ref-registry";
import { ChatToolError } from "@/api/lib/errors/tagged-errors";

/**
 * What a subagent may read: everything its member can (`all`), or only the
 * listed matter documents plus public law (`listed`). A listed document is
 * one the member could open when the run started or was last continued.
 */
export type SubagentDocumentScope =
  { type: "all" } | { type: "listed"; documents: readonly EntityTarget[] };

export const SUBAGENT_ALL_DOCUMENTS = {
  type: "all",
} as const satisfies SubagentDocumentScope;

/** The refs of a listed scope's documents, as this turn names them. */
export const subagentDocumentRefs = (
  documents: readonly EntityTarget[],
  refRegistry: Pick<ChatRefRegistry, "toEntityRef">,
): string[] => documents.map((document) => refRegistry.toEntityRef(document));

/**
 * The tenant reads a document-scoped subagent may make: each reads the one
 * document its `document_id` names and nothing else (`read_document`'s
 * version ids are that document's own). A read that also takes a matter, a
 * folder, a template or any other item reads more than the document, so it
 * stays off this list (`reformat_into_template_download` reads an
 * organisation template too); a read added later is refused until listed.
 */
export const SUBAGENT_SINGLE_DOCUMENT_READS = [
  "read_document",
  "read_content_across_matters",
] as const satisfies readonly RegistryReadToolName[];

const readsOnlyOneDocument = (toolName: RegistryReadToolName): boolean =>
  SUBAGENT_SINGLE_DOCUMENT_READS.some((name) => name === toolName);

type HoldReadToSubagentDocumentsProps = {
  toolName: RegistryReadToolName;
  /** The read's arguments after ref dehydration and boundary normalization. */
  args: Record<string, unknown>;
  scope: SubagentDocumentScope;
  refRegistry: Pick<ChatRefRegistry, "toEntityRef">;
};

/**
 * Keep a document-scoped subagent to its documents: a read of one document
 * passes only for a listed document, a public-law read always passes, and
 * every other tenant read (searches, listings, other matters) is refused,
 * so a read added later is refused until it is classified.
 */
export const holdReadToSubagentDocuments = ({
  toolName,
  args,
  scope,
  refRegistry,
}: HoldReadToSubagentDocumentsProps): Result<
  Record<string, unknown>,
  ChatToolError
> => {
  switch (scope.type) {
    case "all":
      return Result.ok(args);
    case "listed":
      break;
    default:
      scope satisfies never;
      return panic(`Unhandled subagent document scope: ${String(scope)}`);
  }
  if (isPublicLawReadName(toolName)) {
    return Result.ok(args);
  }
  const requested = args[ENTITY_ID_PARAM];
  if (
    readsOnlyOneDocument(toolName) &&
    scope.documents.some((document) => document.entityId === requested)
  ) {
    return Result.ok(args);
  }
  const refs = subagentDocumentRefs(scope.documents, refRegistry);
  return Result.err(
    new ChatToolError({
      kind: "invalid-input",
      message:
        refs.length === 0
          ? "This subagent may read no matter documents: none it was given can still be opened. Read public law, or answer with what you have."
          : `This subagent may read only the documents it was given (${refs.join(", ")}), one at a time by ${ENTITY_ID_PARAM}, and public law. Read one of those instead.`,
    }),
  );
};

/**
 * The code-mode tools, whose every tenant read passes the gate above
 * (the code-mode module reads this one, so only its type is imported).
 */
const DOCUMENT_SCOPED_EXECUTING_TOOLS = {
  execute_typescript: true,
  discover_tools: true,
} as const satisfies Record<keyof ChatCodeModeToolMap, true>;

/**
 * A document-scoped subagent's projected tool set: the code-mode tools,
 * whose reads `holdReadToSubagentDocuments` gates, and the non-executing
 * write proposals. A direct read tool would bypass that gate, so it goes.
 */
export const holdToolsToSubagentDocuments = (
  tools: ChatToolMap,
  scope: SubagentDocumentScope,
): ChatToolMap => {
  switch (scope.type) {
    case "all":
      return tools;
    case "listed":
      return Object.fromEntries(
        Object.entries(tools).filter(
          ([name, tool]) =>
            Object.hasOwn(DOCUMENT_SCOPED_EXECUTING_TOOLS, name) ||
            (tool !== undefined && getChatToolPolicy(tool).needsApproval),
        ),
      );
    default:
      scope satisfies never;
      return panic(`Unhandled subagent document scope: ${String(scope)}`);
  }
};
