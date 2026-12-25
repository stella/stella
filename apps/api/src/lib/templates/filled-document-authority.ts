import type { SafeId } from "@/api/lib/branded-types";
import {
  CurrentWorkspaceMemberPermissionError,
  requireCurrentActiveWorkspaceMemberPermission,
} from "@/api/lib/db/member-authority";
import type { BufferWriteAuthority } from "@/api/lib/entities/buffer-write-authority";

type FilledDocumentAuthorityOptions = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
  /** What storing the document does in the matter. */
  writes: "create" | "update";
};

/**
 * The authority a filled template is stored under: the member's own, read when
 * the document is written. Its AI fields can take as long as the request, so
 * what the member held when it began says nothing about now.
 */
export const filledDocumentAuthority = ({
  writes,
  ...member
}: FilledDocumentAuthorityOptions): BufferWriteAuthority => ({
  type: "current-member",
  authorize: async (tx) => {
    await requireCurrentActiveWorkspaceMemberPermission({
      ...member,
      db: tx,
      permissions: { entity: [writes] },
    });
  },
});

/** Whether a document was not stored because its member may no longer do so. */
export const lostDocumentAuthority = (error: unknown): boolean =>
  CurrentWorkspaceMemberPermissionError.is(error) ||
  (error instanceof Error &&
    error.cause !== undefined &&
    lostDocumentAuthority(error.cause));
