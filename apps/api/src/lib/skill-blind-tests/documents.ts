import { Result } from "better-result";

import {
  DOCX_MIME_TYPE,
  MARKDOWN_MIME_TYPE,
  PDF_MIME_TYPE,
  PLAIN_TEXT_MIME_TYPE,
} from "@stll/api-contract/mime-types";
import {
  SKILL_BLIND_TEST_LIMITS,
  type SkillBlindTestDocumentProblem,
} from "@stll/api-contract/skill-blind-test";
import { sha256Hex } from "@stll/sha256/bun";

import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import type { SafeId } from "@/api/lib/branded-types";
import { loadCurrentExtractedContents } from "@/api/lib/document-content-provenance";
import { loadDocxArchive } from "@/api/lib/docx-archive";
import { createFileKey } from "@/api/lib/file-key";
import { readStoredFile } from "@/api/lib/file-scan/stored-file";
import type {
  StoredOutcome,
  StoredPacket,
} from "@/api/lib/skill-blind-tests/contract";
import { outcomeOverlap } from "@/api/lib/skill-blind-tests/overlap";
import { authorizedWorkspaceIds } from "@/api/lib/workspaces/authorized-workspace-ids";

/**
 * The text a blind test works from. It is the stored text of the current
 * version: comments are never part of it, and a pending tracked change is
 * counted as accepted. Nothing in it says who changed what and when, so a
 * document with pending changes is refused rather than guessed at.
 */

const TEXT_MIME_TYPES: ReadonlySet<string> = new Set([
  DOCX_MIME_TYPE,
  PDF_MIME_TYPE,
  PLAIN_TEXT_MIME_TYPE,
  MARKDOWN_MIME_TYPE,
]);
const FILE_READ_TIMEOUT_MS = 30_000;

const WORD_PART = /^word\/[^/]+\.xml$/u;
/** Insertions, deletions and moves, whatever prefix the file gives them. */
const REVISION_TAG = /<(?:[\w.-]+:)?(?:ins|del|moveFrom|moveTo)[\s/>]/u;

export const docxHasTrackedChanges = async (
  bytes: ArrayBuffer | Uint8Array,
): Promise<boolean> => {
  const archive = await loadDocxArchive(bytes);
  for (const part of archive.zip
    .paths()
    .filter((path) => WORD_PART.test(path))) {
    const xml = await archive.readEntryString(part);
    if (xml !== null && REVISION_TAG.test(xml)) {
      return true;
    }
  }
  return false;
};

type BlindDocumentProblem = {
  entityId: SafeId<"entity">;
  problem: SkillBlindTestDocumentProblem;
};

type LoadBlindDocumentsArgs = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  outcomeEntityId: SafeId<"entity">;
  documentEntityIds: readonly SafeId<"entity">[];
  safeDb: SafeDb;
  signal: AbortSignal;
  /** Reads the stored file; replaced where a test has no object storage. */
  readFile?: typeof readStoredFile;
};

export type BlindDocuments =
  | { type: "problems"; problems: BlindDocumentProblem[] }
  | {
      type: "too_long";
      what: "documents" | "outcome";
    }
  | {
      type: "ready";
      outcome: Omit<StoredOutcome, "skillPassage">;
      packet: StoredPacket;
    };

type ReadDocument = {
  /** Null where the text was stored before files were hashed. */
  fileSha256: string | null;
  document: StoredPacket["documents"][number];
};

/** The same file gives the outcome away even where its text was read twice
 *  with different results. */
const sharedWithOutcome = (outcome: ReadDocument, read: ReadDocument) =>
  outcome.fileSha256 !== null && outcome.fileSha256 === read.fileSha256
    ? "near_duplicate"
    : outcomeOverlap(outcome.document.text, read.document.text);

export const loadBlindDocuments = async ({
  documentEntityIds,
  organizationId,
  outcomeEntityId,
  readFile = readStoredFile,
  safeDb,
  signal,
  workspaceId,
}: LoadBlindDocumentsArgs): Promise<Result<BlindDocuments, SafeDbError>> => {
  const entityIds = [...new Set([outcomeEntityId, ...documentEntityIds])];
  const loaded = await safeDb(async (tx) => {
    const readable = (
      await authorizedWorkspaceIds(tx, {
        organizationId,
        workspaceIds: [workspaceId],
      })
    ).unwrap("The matter authorization read must succeed");
    return await loadCurrentExtractedContents(tx, {
      entityIds,
      organizationId,
      workspaceIds: readable,
    });
  });
  if (Result.isError(loaded)) {
    return Result.err(loaded.error);
  }
  const contents = new Map(
    loaded.value
      .filter((content) => content.workspaceId === workspaceId)
      .map((content) => [content.entityId, content]),
  );

  const readDocument = async (entityId: SafeId<"entity">) => {
    const content = contents.get(entityId);
    if (content === undefined) {
      return Result.err<never, SkillBlindTestDocumentProblem>("not_found");
    }
    const {
      currentVersionId,
      name,
      sourceFileId,
      sourceMimeType,
      sourceSha256Hex,
      text,
    } = content;
    if (
      sourceMimeType === null ||
      sourceFileId === null ||
      !TEXT_MIME_TYPES.has(sourceMimeType)
    ) {
      return Result.err<never, SkillBlindTestDocumentProblem>(
        "unsupported_format",
      );
    }
    if (text.trim().length === 0) {
      return Result.err<never, SkillBlindTestDocumentProblem>("no_text");
    }
    if (sourceMimeType === DOCX_MIME_TYPE) {
      const changed = await Result.tryPromise(async () => {
        const file = await readFile({
          key: createFileKey({
            organizationId,
            workspaceId,
            fileId: sourceFileId,
            mimeType: DOCX_MIME_TYPE,
          }),
          mimeType: DOCX_MIME_TYPE,
          signal: AbortSignal.any([
            signal,
            AbortSignal.timeout(FILE_READ_TIMEOUT_MS),
          ]),
        });
        return await docxHasTrackedChanges(file.bytes);
      });
      if (Result.isError(changed)) {
        return Result.err<never, SkillBlindTestDocumentProblem>("unreadable");
      }
      if (changed.value) {
        return Result.err<never, SkillBlindTestDocumentProblem>(
          "tracked_changes",
        );
      }
    }
    return Result.ok({
      fileSha256: sourceSha256Hex,
      document: {
        entityId,
        entityVersionId: currentVersionId,
        name,
        text,
        sha256: sha256Hex(text),
      },
    });
  };

  const [outcome, ...documents] = await Promise.all(
    [outcomeEntityId, ...documentEntityIds].map(async (entityId, index) => ({
      entityId,
      read:
        index > 0 && entityId === outcomeEntityId
          ? Result.err<never, SkillBlindTestDocumentProblem>("is_outcome")
          : await readDocument(entityId),
    })),
  );
  if (outcome === undefined) {
    return Result.ok({ type: "problems", problems: [] });
  }

  const problems: BlindDocumentProblem[] = [];
  const packet: StoredPacket = { documents: [] };
  if (Result.isError(outcome.read)) {
    problems.push({ entityId: outcome.entityId, problem: outcome.read.error });
  }
  for (const { entityId, read } of documents) {
    if (Result.isError(read)) {
      problems.push({ entityId, problem: read.error });
      continue;
    }
    const overlap = Result.isOk(outcome.read)
      ? sharedWithOutcome(outcome.read.value, read.value)
      : null;
    if (overlap === null) {
      packet.documents.push(read.value.document);
    } else {
      problems.push({ entityId, problem: overlap });
    }
  }
  if (problems.length > 0 || Result.isError(outcome.read)) {
    return Result.ok({ type: "problems", problems });
  }
  const outcomeDocument = outcome.read.value.document;
  if (outcomeDocument.text.length > SKILL_BLIND_TEST_LIMITS.outcomeChars) {
    return Result.ok({ type: "too_long", what: "outcome" });
  }
  const packetChars = packet.documents.reduce(
    (total, { text }) => total + text.length,
    0,
  );
  return Result.ok(
    packetChars > SKILL_BLIND_TEST_LIMITS.packetChars
      ? { type: "too_long", what: "documents" }
      : { type: "ready", outcome: outcomeDocument, packet },
  );
};
