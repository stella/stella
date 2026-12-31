import { panic } from "better-result";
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

/**
 * The answer a deletion carries once the person was asked. Every cloud chat
 * request pays for this text; whose text ends and how to go on is in the
 * refusal, where it is needed.
 */
export const confirmedUnsavedTextSchema = v.optional(
  v.pipe(
    v.string(),
    v.maxLength(64),
    v.description("The value a 409 refusal gives, once the person agrees."),
  ),
);

/**
 * What a request would end: whole documents, one version of one, or the
 * matter with everything in it, drafts of documents deleted before included.
 */
type TextEnding =
  | { type: "documents"; entityIds: readonly SafeId<"entity">[] }
  | { type: "version"; versionId: SafeId<"entityVersion"> }
  | { type: "matter" };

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

/**
 * Said for every matter, whatever was found: text the person cannot see is
 * neither counted nor hinted at.
 */
const MATTER_DELETION_ENDS =
  "Everything in this matter will be deleted for good, unpublished changes included. This cannot be undone.";

/** Names a question lists before it only counts. */
const MAX_NAMED_AUTHORS = 5;

/** Null for somebody whose name the person asking cannot read. */
const readableAuthorName = sql<
  string | null
>`coalesce(nullif(trim(${user.name}), ''), ${user.email})`;

/** The edits whose saved text this act would end. */
const endingEdits = (ending: TextEnding) => {
  switch (ending.type) {
    case "documents":
      return and(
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
      );
    case "version":
      return and(
        eq(desktopEditSessions.baseVersionId, ending.versionId),
        lifecycleIs(desktopEditSessions.status, "open"),
      );
    case "matter":
      return or(
        lifecycleIs(desktopEditSessions.status, "open"),
        retainedRecoveryDraft(),
      );
    default:
      ending satisfies never;
      return panic("Unknown kind of ending");
  }
};

type EditOutcomeOptions = {
  ending: TextEnding;
  gate: (typeof desktopEditSessions.$inferSelect)["entityFeatureGate"];
};

const outcomeOfEdit = ({
  ending,
  gate,
}: EditOutcomeOptions): SavedText["outcome"] => {
  switch (ending.type) {
    case "documents":
      return gate === "open" ? "kept" : "lost";
    case "version":
      return "kept";
    case "matter":
      return "lost";
    default:
      ending satisfies never;
      return panic("Unknown kind of ending");
  }
};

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
 * draft of an item only some people may see. A matter takes everything along.
 * A deletion reads this under its locks, so nothing can be saved between the
 * answer and the act.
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
  // SAFETY: only the edits and kept drafts of what one request ends; one left
  // out by a cap would end without the question.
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
        endingEdits(ending),
        isNotNull(desktopEditSessions.checkpointUpdatedAt),
        isNotNull(desktopEditSessions.checkpointSha256Hex),
        isNotNull(desktopEditSessions.checkpointSizeBytes),
      ),
    );
  const texts: SavedText[] = edits.map(({ gate, ...edit }) => ({
    ...edit,
    outcome: outcomeOfEdit({ ending, gate }),
  }));
  if (ending.type !== "version") {
    // SAFETY: as above, only the copies one request ends.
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
          ending.type === "documents"
            ? inArray(unsavedDocumentCopies.entityId, ending.entityIds)
            : undefined,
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
      ...(options.ending.type === "matter" ? [MATTER_DELETION_ENDS] : []),
    ].join(" "),
    hint: `Ask the person whether to continue. If so, repeat the request with "${confirmation}" as --confirmed-unsaved-text in the CLI, confirmed_unsaved_text in a tool, or confirmedUnsavedText over HTTP. ${
      options.ending.type === "matter"
        ? "If the app or the CLI does not know this, update it or delete the matter in stella on the web."
        : "If the CLI does not know the option, update it or delete in stella."
    }`,
    endingText,
  });
};
