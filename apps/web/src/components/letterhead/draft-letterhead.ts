import type { QueryClient } from "@tanstack/react-query";
import { Result } from "better-result";

import { sha256Hex } from "@stll/sha256/browser";

import { getCoreTranslator } from "@/i18n/translator";
import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import {
  ClientOperationError,
  USER_SAFE_CLIENT_OPERATIONS,
} from "@/lib/errors/client";
import { letterheadOptions } from "@/queries/organization-settings";

type DraftLetterheadOptions = {
  queryClient: QueryClient;
  organizationId: string;
  userId: string;
  revision: string | null;
};

export type DraftLetterhead =
  | ((
      buffer: ArrayBuffer,
    ) => Promise<Result<ArrayBuffer, ClientOperationError>>)
  | null;

/** One draft card, caller and donor revision. Never rewrite the editable draft
 * or run a second packaging pass on an unchanged download or upload retry. */
export const createDraftLetterhead = ({
  queryClient,
  organizationId,
  userId,
  revision,
}: DraftLetterheadOptions): DraftLetterhead => {
  if (revision === null) {
    return null;
  }
  let previous: { hash: string; buffer: ArrayBuffer } | undefined;
  return async (buffer) => {
    const hash = await sha256Hex(buffer);
    if (previous?.hash === hash) {
      return Result.ok(previous.buffer);
    }
    const response = await api["organization-settings"].letterhead.content.get({
      query: { revision },
    });
    if (response.error?.status === 409) {
      await queryClient.invalidateQueries({
        queryKey: letterheadOptions({ organizationId, userId }).queryKey,
      });
    }
    const { docxBase64 } = unwrapApiResponse(response);
    if (docxBase64 === null) {
      return Result.err(
        new ClientOperationError({
          action: USER_SAFE_CLIENT_OPERATIONS.applyDraftLetterhead,
          message: getCoreTranslator()("errors.apiCodes.versionConflict"),
        }),
      );
    }
    const { applyDocumentLetterhead } =
      await import("@stll/docx-authoring/letterhead");
    const result = await applyDocumentLetterhead({
      document: new Uint8Array(buffer),
      letterhead: Uint8Array.from(
        atob(docxBase64),
        (character) => character.codePointAt(0) ?? 0,
      ),
      kind: "generated",
    });
    if (Result.isError(result)) {
      return Result.err(
        new ClientOperationError({
          action: USER_SAFE_CLIENT_OPERATIONS.applyDraftLetterhead,
          message: getCoreTranslator()("errors.apiCodes.letterheadNotApplied"),
          cause: result.error,
        }),
      );
    }
    previous = { hash, buffer: new Uint8Array(result.value).buffer };
    return Result.ok(previous.buffer);
  };
};
