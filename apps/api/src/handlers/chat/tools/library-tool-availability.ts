import {
  type ChatToolScope,
  scopeAllowsTool,
} from "@/api/handlers/chat/tools/tool-scope";
import { hasMemberPermission } from "@/api/lib/permission-authorization";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import {
  LIBRARY_READ_PERMISSION,
  SEARCH_LIBRARY_TOOL_NAME,
} from "@/api/mcp/library-tools";

const mayReadLibrary = (memberRole: AuthorizedMemberRole): boolean =>
  hasMemberPermission(memberRole, LIBRARY_READ_PERMISSION);

type OpenLibraryEditionOptions<TEdition> = {
  activeLibraryEdition: TEdition | undefined;
  memberRole: AuthorizedMemberRole;
};

/**
 * The open book, when the turn may hold its text: a credential can grant chat
 * without the library.
 */
export const readableOpenLibraryEdition = <TEdition>({
  activeLibraryEdition,
  memberRole,
}: OpenLibraryEditionOptions<TEdition>): TEdition | undefined =>
  mayReadLibrary(memberRole) ? activeLibraryEdition : undefined;

type LibraryAvailability = {
  libraryReadable: boolean;
  memberRole: AuthorizedMemberRole;
  toolScope: ChatToolScope | undefined;
};

/**
 * Whether a turn on stella's models has the library tools: the organization
 * has a book to read, the member may read it, and the turn's scope keeps the
 * tools. A run on the member's computer has what the stella MCP server serves
 * it (`LocalRunMcpTools`).
 */
export const libraryToolsOffered = ({
  libraryReadable,
  memberRole,
  toolScope,
}: LibraryAvailability): boolean =>
  libraryReadable &&
  mayReadLibrary(memberRole) &&
  (toolScope === undefined ||
    scopeAllowsTool(toolScope, SEARCH_LIBRARY_TOOL_NAME));
