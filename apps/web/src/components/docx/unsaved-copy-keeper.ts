import { panic, TaggedError } from "better-result";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import type { SafeId } from "@stll/api-contract/safe-id";

import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import type { APIError } from "@/lib/errors/api";
import { toAPIError } from "@/lib/errors/api";
import { toSafeId } from "@/lib/safe-id";
import { createUuid } from "@/lib/uuid";

import { unsavedCopies } from "./unsaved-copy-file";
import type { CopiedEditor, UnsavedCopyFile } from "./unsaved-copy-file";

/** The kept text a stored draft contains, and up to which state of it. */
export type HeldUnsavedCopy = {
  id: SafeId<"unsavedDocumentCopy">;
  revision: number;
};

export type KeepOutcome =
  /** The server has the text beside the document. */
  | { type: "kept"; revision: number }
  /** The server answered no, so waiting changes nothing. */
  | { type: "refused"; error: APIError; copy: UnsavedCopyFile }
  | { type: "unreachable"; error: unknown }
  /** Not even the words of the document could be read. */
  | { type: "unreadable"; error: unknown };

/** The server could not take this form of the text; another may still do. */
const isRefusedForm = (error: APIError): boolean =>
  error.status === 400 || error.status === 413 || error.status === 422;

class CopySessionChanged extends TaggedError("CopySessionChanged")<{
  message: string;
}> {}
type UnsavedCopyKeeperOptions = {
  mayWrite: () => boolean;
  workspaceId: string;
  entityId: string;
  sessionId: string;
  propertyId: string;
  fileName: string;
};

/**
 * Keeps the text of one edit session when its document cannot be written. One
 * keeper belongs to one session: a later one starts from the stored document,
 * does not contain this text, and must never end or replace its copy.
 */
export const createUnsavedCopyKeeper = ({
  mayWrite,
  workspaceId,
  entityId,
  sessionId,
  propertyId,
  fileName,
}: UnsavedCopyKeeperOptions) => {
  const id = toSafeId<"unsavedDocumentCopy">(createUuid());
  // Counted when a state is sent, not when it is confirmed: an answer that got
  // lost does not say that the server has nothing.
  let revision = 0;

  const send = async (copy: UnsavedCopyFile): Promise<KeepOutcome> => {
    // Rebuilding and each earlier upload can outlast the session.
    if (!mayWrite()) {
      return {
        type: "unreachable",
        error: new CopySessionChanged({
          message: "The original session is unavailable",
        }),
      };
    }
    revision += 1;
    const sentRevision = revision;
    const failure = await invokeAppOnlyWrite(
      "documents.unsaved-copies.keep",
      async () => {
        const document = api
          .entities({ workspaceId: toSafeId<"workspace">(workspaceId) })
          .entity({ entityId: toSafeId<"entity">(entityId) });
        const response = await document["unsaved-copies"]({ copyId: id }).put({
          file: copy.file,
          sessionId: toSafeId<"desktopEditSession">(sessionId),
          propertyId: toSafeId<"property">(propertyId),
          format: copy.format,
          revision: sentRevision,
        });
        return response.error;
      },
    );
    if (!failure) {
      return { type: "kept", revision: sentRevision };
    }
    const error = toAPIError(failure);
    return error.status === 0 || error.status === 429 || error.status >= 500
      ? { type: "unreachable", error }
      : { type: "refused", error, copy };
  };

  return {
    id,
    /** What a draft written from now on contains; null when nothing is kept. */
    held: (): HeldUnsavedCopy | null =>
      revision === 0 ? null : { id, revision },
    keep: async (
      editor: CopiedEditor,
      buffer?: ArrayBuffer,
    ): Promise<KeepOutcome> => {
      if (buffer && buffer.byteLength > 0) {
        const file = new File([buffer], fileName, { type: DOCX_MIME_TYPE });
        const sent = await send({ file, download: file, format: "docx" }).catch(
          (error: unknown) => ({ type: "unreachable", error }) as const,
        );
        if (sent.type !== "refused" || !isRefusedForm(sent.error)) {
          return sent;
        }
        // Rebuild from the editor. The refused bytes are not a safe download.
      }
      let outcome: KeepOutcome | null = null;
      for await (const copy of unsavedCopies(editor, fileName)) {
        if (copy.isErr()) {
          return { type: "unreadable", error: copy.error };
        }
        const sent: KeepOutcome = await send(copy.value).catch(
          (error: unknown) => ({ type: "unreachable", error }) as const,
        );
        if (sent.type !== "refused" || !isRefusedForm(sent.error)) {
          return sent;
        }
        // A refused reconstruction cannot be trusted as the only way out.
        outcome = sent;
      }
      return outcome ?? panic("An editor offered no form of its text");
    },
  };
};

export type UnsavedCopyKeeper = ReturnType<typeof createUnsavedCopyKeeper>;
