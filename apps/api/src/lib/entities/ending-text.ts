import { and, eq, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import * as v from "valibot";

import type {
  EndingText,
  TextAuthors,
} from "@stll/api-contract/handler-refusal";
import { pushEach } from "@stll/collections";
import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";
import { DAY_IN_MS } from "@stll/time";

import { member, user } from "@/api/db/auth-schema";
import { lifecycleIs } from "@/api/db/literal-comparison";
import { desktopEditSessions, unsavedDocumentCopies } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { retainedRecoveryDraft } from "@/api/lib/entities/retained-drafts";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { UNLANDED_DESKTOP_CHECKPOINT_RETENTION_MS } from "@/api/lib/scheduler/tasks/desktop-edit-session-expiry-cleanup";

/** The answer a deletion carries once the person was asked. */
export const confirmedUnsavedTextSchema = v.optional(
  v.pipe(
    v.string(),
    v.maxLength(64),
    v.description(
      "The confirmation from an unsaved_text_would_end refusal. Set it only " +
        "after the person was told whose unpublished text would end and chose " +
        "to continue.",
    ),
  ),
);

/** What a request would end: whole documents, or one version of one. */
export type TextEnding =
  | { type: "documents"; entityIds: readonly SafeId<"entity">[] }
  | { type: "version"; versionId: SafeId<"entityVersion"> };

type ReadEndingTextOptions = {
  tx: Transaction;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  /** Who asks; names they may not read are only counted. */
  userId: SafeId<"user">;
  ending: TextEnding;
};

type SavedText = {
  /** Which edit or copy it is; newer text of the same one is no news. */
  id: string;
  entityId: SafeId<"entity"> | null;
  createdBy: string;
  authorName: string | null;
  outcome: "kept" | "lost";
};

const KEPT_DAYS = UNLANDED_DESKTOP_CHECKPOINT_RETENTION_MS / DAY_IN_MS;

/** Names a question lists before it only counts. */
const MAX_NAMED_AUTHORS = 5;

/** Null for somebody whose name the person asking cannot read. */
const readableAuthorName = sql<
  string | null
>`coalesce(nullif(trim(${user.name}), ''), ${user.email})`;

const authorsOf = (
  texts: readonly SavedText[],
  userId: SafeId<"user">,
): TextAuthors => {
  // Ids are ordered by time, so the names always come in the same order.
  const nameByAuthor = new Map(
    texts
      .toSorted((a, b) => (a.id < b.id ? -1 : 1))
      .map(({ createdBy, authorName }) => [createdBy, authorName]),
  );
  const own = nameByAuthor.delete(userId);
  const names = [...nameByAuthor.values()]
    .filter((name) => name !== null)
    .slice(0, MAX_NAMED_AUTHORS);
  return { own, names, others: nameByAuthor.size - names.length };
};

/**
 * Text people saved that no version holds and that this act would end, or
 * null. Saved text of an edit is kept for a while and offered to its author;
 * a copy the editor could not save goes with its document, and so does a
 * draft of an item only some people may see. A deletion reads this under its
 * locks, so nothing can be saved between the answer and the act.
 */
export const readEndingText = async ({
  tx,
  organizationId,
  workspaceId,
  userId,
  ending,
}: ReadEndingTextOptions): Promise<EndingText | null> => {
  if (ending.type === "documents" && ending.entityIds.length === 0) {
    return null;
  }
  // SAFETY: only the edits and kept drafts of the documents or the version one request
  // names; one left out by a cap would end without the question.
  const edits = await tx
    .select({
      id: desktopEditSessions.id,
      entityId: desktopEditSessions.entityId,
      createdBy: desktopEditSessions.createdBy,
      gate: desktopEditSessions.entityFeatureGate,
      authorName: readableAuthorName,
    })
    .from(desktopEditSessions)
    .leftJoin(
      member,
      and(
        eq(member.userId, desktopEditSessions.createdBy),
        eq(member.organizationId, organizationId),
      ),
    )
    .leftJoin(user, eq(user.id, member.userId))
    .where(
      and(
        eq(desktopEditSessions.workspaceId, workspaceId),
        ending.type === "documents"
          ? and(
              inArray(desktopEditSessions.entityId, ending.entityIds),
              // A draft kept before outlives its document, unless only some
              // people may see the item: then it goes along.
              or(
                lifecycleIs(desktopEditSessions.status, "open"),
                and(
                  retainedRecoveryDraft(),
                  ne(desktopEditSessions.entityFeatureGate, "open"),
                ),
              ),
            )
          : and(
              eq(desktopEditSessions.baseVersionId, ending.versionId),
              lifecycleIs(desktopEditSessions.status, "open"),
            ),
        isNotNull(desktopEditSessions.checkpointUpdatedAt),
        isNotNull(desktopEditSessions.checkpointSha256Hex),
        isNotNull(desktopEditSessions.checkpointSizeBytes),
      ),
    );
  const texts: SavedText[] = edits.map(({ gate, ...edit }) => ({
    ...edit,
    outcome: ending.type === "version" || gate === "open" ? "kept" : "lost",
  }));
  if (ending.type === "documents") {
    // SAFETY: as above, only the copies of the documents one request names.
    const copies = await tx
      .select({
        id: unsavedDocumentCopies.id,
        entityId: unsavedDocumentCopies.entityId,
        createdBy: unsavedDocumentCopies.createdBy,
        authorName: readableAuthorName,
      })
      .from(unsavedDocumentCopies)
      .leftJoin(
        member,
        and(
          eq(member.userId, unsavedDocumentCopies.createdBy),
          eq(member.organizationId, organizationId),
        ),
      )
      .leftJoin(user, eq(user.id, member.userId))
      .where(
        and(
          eq(unsavedDocumentCopies.workspaceId, workspaceId),
          inArray(unsavedDocumentCopies.entityId, ending.entityIds),
        ),
      );
    pushEach(
      texts,
      copies.map((copy) => ({ ...copy, outcome: "lost" })),
    );
  }
  if (texts.length === 0) {
    return null;
  }
  return {
    // Names the texts and nothing else: neither a secret nor a permission.
    confirmation: hashSha256Hex(
      texts
        .map(({ id, outcome }) => `${outcome}:${id}`)
        .toSorted()
        .join("\n"),
    ),
    documents: new Set(texts.map(({ entityId }) => entityId)).size,
    kept: authorsOf(
      texts.filter(({ outcome }) => outcome === "kept"),
      userId,
    ),
    keptDays: KEPT_DAYS,
    lost: authorsOf(
      texts.filter(({ outcome }) => outcome === "lost"),
      userId,
    ),
  };
};

const describeAuthors = ({ own, names, others }: TextAuthors): string =>
  [
    ...(own ? ["you"] : []),
    ...names,
    ...(others > 0 ? [`${others} not named here`] : []),
  ].join(", ");

type RefuseEndingTextOptions = ReadEndingTextOptions & {
  /** The value of the question the person said yes to. */
  confirmedUnsavedText: string | undefined;
};

/** Refuses the act until the person was asked about exactly this text. */
export const refuseEndingText = async ({
  confirmedUnsavedText,
  ...options
}: RefuseEndingTextOptions): Promise<HandlerError<409> | null> => {
  const endingText = await readEndingText(options);
  if (endingText === null || endingText.confirmation === confirmedUnsavedText) {
    return null;
  }
  const { confirmation, kept, keptDays, lost } = endingText;
  const keptBy = describeAuthors(kept);
  const lostBy = describeAuthors(lost);
  return new HandlerError({
    status: 409,
    code: "unsaved_text_would_end",
    retryable: false,
    message: [
      "Nothing was deleted: people saved text here that is in no version.",
      ...(keptBy === ""
        ? []
        : [
            `Would be kept for ${keptDays} days as saved drafts, text by: ${keptBy}.`,
          ]),
      ...(lostBy === ""
        ? []
        : [`Would be deleted for good, text by: ${lostBy}.`]),
    ].join(" "),
    hint: `Ask the person whether to continue. If so, repeat the request with "${confirmation}" as --confirmed-unsaved-text in the CLI, confirmed_unsaved_text in a tool, or confirmedUnsavedText over HTTP. If the CLI does not know the option, update it or delete in stella.`,
    endingText,
  });
};
