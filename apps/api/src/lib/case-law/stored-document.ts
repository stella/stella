import { Result } from "better-result";

import type { DocumentAst } from "@stll/legal-ast/document-ast";
import type { DecisionSection, EmptyAst } from "@stll/legal-ast/document-types";

import {
  type CaseLawPayloadOwner,
  readAdmittedCaseLawAst,
  readAdmittedCaseLawPayload,
  readAdmittedCaseLawSections,
  readAdmittedCaseLawText,
} from "@/api/lib/case-law/payload-read-admission";
import type { CorpusByteSourceSeams } from "@/api/lib/legal-search/corpus-storage";
import type { CorpusTombstoneReader } from "@/api/lib/legal-search/corpus-tombstones";
import type { S3CredentialRefreshOptions } from "@/api/lib/s3/credential-guard";

/** A part of a stored document: its value, or why it could not be read. */
export type StoredDocumentPart<T> =
  { type: "read"; value: T } | { type: "unreadable"; cause: unknown };

/** Where a decision row keeps its document: object keys, or its own columns. */
type StoredDocumentColumns = {
  fulltext: string | null;
  sections: DecisionSection[] | null;
  documentAst: DocumentAst | EmptyAst | null;
  textS3Key: string | null;
  normalizedS3Key: string | null;
  astS3Key: string | null;
};

export type StoredDocumentReadOptions = {
  owner: CaseLawPayloadOwner;
  readBytes?: Pick<CorpusByteSourceSeams, "readObject" | "readRange">;
  readTombstones: CorpusTombstoneReader;
  signal?: AbortSignal;
  s3Policy?: S3CredentialRefreshOptions;
  /**
   * Runs each object read under the caller's load brake. A refusal of the
   * brake itself is thrown, never read as an unreadable part.
   */
  underBrake?: <T>(read: () => Promise<T>) => Promise<T>;
};

const unbraked = async <T>(read: () => Promise<T>): Promise<T> => await read();

/**
 * The parts of a decision's stored document, each read where the row keeps
 * it: from object storage when its key is set, from the row's own column
 * otherwise, and only when asked for. The one reader of a stored row's
 * document: replay's preview and its stored re-derivation read through it.
 */
export const storedDocumentParts = (
  columns: StoredDocumentColumns,
  {
    owner,
    readBytes,
    readTombstones,
    signal,
    s3Policy,
    underBrake = unbraked,
  }: StoredDocumentReadOptions,
) => {
  const seams = {
    ...readBytes,
    ...(signal === undefined ? {} : { signal }),
    ...(s3Policy === undefined ? {} : { s3Policy }),
    readTombstones,
  };
  const part = async <T>(
    key: string | null,
    column: T,
    read: (key: string) => Promise<T>,
  ): Promise<StoredDocumentPart<T>> => {
    const readPart = async () =>
      await Result.tryPromise(
        async () =>
          await readAdmittedCaseLawPayload(owner, async () =>
            key === null ? column : await read(key),
          ),
      );
    const value = key === null ? await readPart() : await underBrake(readPart);
    if (key !== null) {
      signal?.throwIfAborted();
    }
    return Result.isOk(value)
      ? { type: "read", value: value.value }
      : { type: "unreadable", cause: value.error };
  };
  return {
    text: async () =>
      await part(
        columns.textS3Key,
        columns.fulltext,
        async (key) => await readAdmittedCaseLawText(owner, key, seams),
      ),
    sections: async () =>
      await part(
        columns.normalizedS3Key,
        columns.sections,
        async (key) => await readAdmittedCaseLawSections(owner, key, seams),
      ),
    tree: async () =>
      await part(
        columns.astS3Key,
        columns.documentAst,
        async (key) =>
          await readAdmittedCaseLawAst(owner, key, {
            ...seams,
            report: { documentId: owner.decisionId },
          }),
      ),
  };
};
