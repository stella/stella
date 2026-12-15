import { panic, Result } from "better-result";
import { and, asc, eq, getColumns, isNull } from "drizzle-orm";

import {
  READER_ANSWER_ANCHOR_MISMATCH_CODE,
  READER_ANSWER_DEADLINE_MS,
  READER_ANSWER_MAX_MESSAGES,
} from "@stll/api-contract/reader-answers";
import type {
  CreateReaderAnswer,
  ReaderAnswerFollowUp,
  ReaderAnswerRegenerate,
  ReaderAnswerSpan,
  ReaderAnswerSpans,
} from "@stll/api-contract/reader-answers";
import { readerSelectionMatches } from "@stll/legal-ast/case-law-reader";

import type { Transaction } from "@/api/db/root";
import { abortableTx, abortTransaction } from "@/api/db/safe-db";
import { legalReaderAnswerMessages, legalReaderAnswers } from "@/api/db/schema";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { readReaderAnswerDecision } from "@/api/lib/case-law/reader-answer-corpus";
import type {
  ReaderAnswerDecision,
  ReaderAnswerSubject,
} from "@/api/lib/case-law/reader-answer-corpus";
import { storedMarkAddress } from "@/api/lib/case-law/saved-decision-addresses";
import { decisionReferencesIn } from "@/api/lib/case-law/withdrawn-copy-projection";
import type { WithdrawnCopyProjection } from "@/api/lib/case-law/withdrawn-copy-projection";
import { readWithdrawnCopyProjection } from "@/api/lib/case-law/withdrawn-copy-read";
import { readReaderAnswerLocale } from "@/api/lib/db/account-row";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";
import { readBounded } from "@/api/lib/db/read-bounded";
import { timestampCasToken } from "@/api/lib/db/timestamp-cas";
import { TRANSITIONS } from "@/api/lib/db/transition-specs";
import { transitionScopedCount } from "@/api/lib/db/transitions";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { AnnotationAuthorScope } from "@/api/lib/legal-search/reader-annotations/target";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";

/** Streaming updatedAt is the claim time; it never renews during admission or generation. */
export const readerAnswerDeadlineAt = (claimedAt: Date) =>
  claimedAt.getTime() + READER_ANSWER_DEADLINE_MS;

export const answerOwnerPredicate = ({
  answerId,
  organizationId,
  userId,
}: AnnotationAuthorScope & { answerId: SafeId<"legalReaderAnswer"> }) =>
  and(
    eq(legalReaderAnswers.id, answerId),
    eq(legalReaderAnswers.organizationId, organizationId),
    eq(legalReaderAnswers.userId, userId),
    isNull(legalReaderAnswers.deletedAt),
  );

export type ReaderAnswerCommand =
  | { type: "create"; body: CreateReaderAnswer }
  | {
      type: "follow-up";
      answerId: SafeId<"legalReaderAnswer">;
      body: ReaderAnswerFollowUp;
    }
  | {
      type: "regenerate";
      answerId: SafeId<"legalReaderAnswer">;
      body: ReaderAnswerRegenerate;
    };

export type PrepareReaderAnswerOptions = AnnotationAuthorScope & {
  command: ReaderAnswerCommand;
  readDecision?: typeof readReaderAnswerDecision;
};

type AnswerAnchorRow = typeof legalReaderAnswers.$inferSelect;
type AnswerAnchorColumns = Pick<
  AnswerAnchorRow,
  "paragraphId" | "quote" | "startOffset" | "endOffset" | "continuationSpans"
>;
/** The row stores the first span flat and the rest as JSON. */
const anchorColumnsOf = (answer: AnswerAnchorColumns) => ({
  paragraphId: answer.paragraphId,
  quote: answer.quote,
  startOffset: answer.startOffset,
  endOffset: answer.endOffset,
  continuationSpans: answer.continuationSpans,
});
const anchorColumnsFor = ([first, ...rest]: ReaderAnswerSpans) =>
  ({
    paragraphId: first.paragraphId,
    quote: first.quote,
    startOffset: first.startOffset,
    endOffset: first.endOffset,
    continuationSpans: rest,
  }) satisfies ReturnType<typeof anchorColumnsOf>;
/** The spans with each paragraph id rewritten. */
const spansMapped = (
  [first, ...rest]: ReaderAnswerSpans,
  paragraphOf: (paragraphId: string) => string,
): ReaderAnswerSpans => [
  { ...first, paragraphId: paragraphOf(first.paragraphId) },
  ...rest.map((span) => ({
    ...span,
    paragraphId: paragraphOf(span.paragraphId),
  })),
];
const spansWithPrefix = (spans: ReaderAnswerSpans, prefix: string) =>
  prefix === ""
    ? spans
    : spansMapped(spans, (paragraphId) => `${prefix}${paragraphId}`);
export const readerAnswerSpansOf = (
  answer: AnswerAnchorColumns,
): ReaderAnswerSpans => {
  const { continuationSpans, ...first } = anchorColumnsOf(answer);
  return [first, ...continuationSpans];
};
const UNPROJECTED_ANCHOR_COLUMNS = [
  // Thread identity is returned separately in the stream's started event.
  "id",
  // Session-bound authorization belongs to the thread, not its passage.
  "organizationId",
  "userId",
  // The decision context is resolved separately from the passage coordinates.
  "decisionId",
  // Thread mode and sharing do not describe the selected characters.
  "kind",
  "visibility",
  // Thread lifecycle is carried by its row and checked before generation.
  "createdAt",
  "updatedAt",
  "deletedAt",
] as const satisfies readonly (keyof AnswerAnchorRow)[];

type MissingAnchorColumn = UnprojectedColumns<
  AnswerAnchorRow,
  ReturnType<typeof anchorColumnsOf>,
  (typeof UNPROJECTED_ANCHOR_COLUMNS)[number]
>;
type UnexpectedAnchorColumn = UnbackedProjectionKeys<
  AnswerAnchorRow,
  ReturnType<typeof anchorColumnsOf>,
  (typeof UNPROJECTED_ANCHOR_COLUMNS)[number]
>;
true satisfies MissingAnchorColumn extends never ? true : never;
true satisfies UnexpectedAnchorColumn extends never ? true : never;

/**
 * The spans as a selection when the reader offers them; otherwise undefined.
 * The reader runs the same check before sending, so both refuse alike.
 */
const selectionIn = (
  paragraphs: ReaderAnswerDecision["paragraphs"],
  spans: readonly ReaderAnswerSpan[],
): ReaderAnswerSpans | undefined => {
  const [first, ...rest] = spans;
  return first !== undefined &&
    readerSelectionMatches(
      paragraphs.map(({ paragraphId, text }) => ({
        anchorId: paragraphId,
        text,
      })),
      spans.map((span) => ({ ...span, anchorId: span.paragraphId })),
    )
    ? [first, ...rest]
    : undefined;
};

type RegenerateLastReaderAnswerOptions = {
  tx: Transaction;
  scope: AnnotationAuthorScope;
  answer: typeof legalReaderAnswers.$inferSelect;
  messages: (typeof legalReaderAnswerMessages.$inferSelect)[];
  now: Date;
  locale: string | undefined;
};
const regenerateLastReaderAnswer = async ({
  tx,
  scope,
  answer,
  messages,
  now,
  locale,
}: RegenerateLastReaderAnswerOptions) => {
  const answerId = answer.id;
  const last = messages.at(-1);
  if (last?.role !== "assistant") {
    return abortTransaction(
      new HandlerError({
        status: 409,
        message: "There is no assistant answer to regenerate",
      }),
    );
  }
  const messageId = createSafeId<"legalReaderAnswerMessage">();
  await tx
    .delete(legalReaderAnswerMessages)
    .where(
      and(
        eq(legalReaderAnswerMessages.answerId, answerId),
        eq(legalReaderAnswerMessages.id, last.id),
      ),
    );
  const inserted =
    (
      await tx
        .insert(legalReaderAnswerMessages)
        .values({
          id: messageId,
          answerId,
          sequence: last.sequence,
          role: "assistant",
          content: "",
          status: "streaming",
          createdAt: last.createdAt,
          updatedAt: now,
        })
        .returning({
          claimToken: timestampCasToken(legalReaderAnswerMessages.updatedAt),
          updatedAt: legalReaderAnswerMessages.updatedAt,
        })
    ).at(0) ??
    panic("Reader answer regeneration did not create its claimed message");
  await tx
    .update(legalReaderAnswers)
    .set({ updatedAt: now })
    .where(answerOwnerPredicate({ ...scope, answerId }));
  await scope.recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.CASE_LAW_READER_ANSWER,
    resourceId: answerId,
  });
  return {
    answer,
    messageId,
    history: messages.slice(0, -1),
    deadlineAt: readerAnswerDeadlineAt(inserted.updatedAt),
    claimToken: inserted.claimToken,
    locale,
  };
};

/** The request's language, else the one the person saved: the session
 *  carries only who they are, so the account row is read here. */
const answerLocale = async (
  tx: Transaction,
  command: ReaderAnswerCommand,
  userId: SafeId<"user">,
) => command.body.locale ?? (await readReaderAnswerLocale(tx, userId));

/** Corpus I/O precedes the short parent-locked transaction claiming a turn. */
const readReaderAnswerContext = async ({
  command,
  readDecision = readReaderAnswerDecision,
  readCopies = readWithdrawnCopyProjection,
  ...scope
}: PrepareReaderAnswerOptions) =>
  await Result.gen(async function* () {
    const existing =
      command.type === "create"
        ? undefined
        : yield* Result.await(
            scope.safeDb(async (tx) =>
              (
                await tx
                  .select()
                  .from(legalReaderAnswers)
                  .where(
                    answerOwnerPredicate({
                      ...scope,
                      answerId: command.answerId,
                    }),
                  )
                  .limit(1)
              ).at(0),
            ),
          );
    if (command.type !== "create" && existing === undefined) {
      return Result.err(
        new HandlerError({ status: 404, message: "Reader answer not found" }),
      );
    }
    const decisionId =
      command.type === "create"
        ? command.body.decisionId
        : existing?.decisionId;
    if (decisionId === undefined) {
      return Result.err(
        new HandlerError({ status: 404, message: "Reader answer not found" }),
      );
    }
    const decision = yield* Result.await(
      readDecision(decisionId).then((read) =>
        read.mapError(
          (cause) =>
            new HandlerError({
              status: 503,
              code: "internal_error",
              message: "Decision reader is unavailable",
              cause,
            }),
        ),
      ),
    );
    if (decision === null) {
      return Result.err(
        new HandlerError({
          status: 404,
          message: "Decision unavailable for explanation",
        }),
      );
    }
    // A thread stored under the absorbed row whose address opened the
    // decision holds its spans in the row's numbering; they read in the
    // decision under the row's prefix.
    const storedPrefix =
      existing !== undefined &&
      decision.openedThrough?.id === existing.decisionId
        ? decision.openedThrough.anchorPrefix
        : "";
    const spans =
      command.type === "create"
        ? command.body.anchor.spans
        : existing &&
          spansWithPrefix(readerAnswerSpansOf(existing), storedPrefix);
    const anchor = spans && selectionIn(decision.paragraphs, spans);
    if (anchor === undefined) {
      return Result.err(
        new HandlerError({
          status: 400,
          code: READER_ANSWER_ANCHOR_MISMATCH_CODE,
          message: "Selection does not match the decision paragraph",
          hint: "Select the text again from the decision as it is shown now.",
        }),
      );
    }
    const answerId =
      command.type === "create"
        ? createSafeId<"legalReaderAnswer">()
        : command.answerId;
    const history =
      command.type === "create"
        ? []
        : yield* Result.await(
            abortableTx(
              scope.safeDb,
              async (tx) => await readReaderAnswerThread(tx, answerId),
            ),
          );
    const projection = yield* Result.await(
      Result.tryPromise(
        async () =>
          await readCopies({ values: history, decisionIds: [decisionId] }),
      ),
    );
    const marker = projection.marker(null, decisionId);
    if (marker !== null) {
      return Result.err(new HandlerError({ status: 404, message: marker }));
    }
    return Result.ok({
      decision,
      anchor,
      answerId,
      projection,
      references: decisionReferencesIn({ decisionId, history }),
    });
  });

/** A thread past the message cap is refused rather than read truncated. */
const readReaderAnswerThread = async (
  tx: Transaction,
  answerId: SafeId<"legalReaderAnswer">,
) => {
  const thread = await readBounded(
    tx
      .select()
      .from(legalReaderAnswerMessages)
      .where(eq(legalReaderAnswerMessages.answerId, answerId))
      .orderBy(asc(legalReaderAnswerMessages.sequence)),
    READER_ANSWER_MAX_MESSAGES,
  );
  if (thread.type === "overflow") {
    return abortTransaction(
      new HandlerError({
        status: 409,
        message: "Reader answer thread has reached its message limit",
      }),
    );
  }
  return thread.rows;
};

type ProjectCheckedReaderHistoryOptions = {
  messages: (typeof legalReaderAnswerMessages.$inferSelect)[];
  decisionId: SafeId<"caseLawDecision">;
  projection: WithdrawnCopyProjection;
  references: ReadonlySet<string>;
};
const projectCheckedReaderHistory = ({
  messages,
  decisionId,
  projection,
  references,
}: ProjectCheckedReaderHistoryOptions) => {
  if ([...decisionReferencesIn(messages)].some((id) => !references.has(id))) {
    return abortTransaction(
      new HandlerError({
        status: 409,
        message: "Reader answer changed; reload and try again",
      }),
    );
  }
  return messages.map((row) => projection.answerMessage(row, decisionId));
};

/**
 * Where a new thread asked of the decision the id opened is stored: under
 * the id when that is an absorbed row the selection lies in, in the row's
 * numbering, so it names the row again should the row be released
 * (`storedMarkAddress`).
 */
const newAnswerAddress = (
  decision: ReaderAnswerSubject,
  anchor: ReaderAnswerSpans,
) => {
  const stored = storedMarkAddress(
    decision.openedThrough,
    decision.decisionId,
    anchor.map(({ paragraphId }) => paragraphId),
  );
  return {
    decisionId: stored.id,
    ...anchorColumnsFor(spansMapped(anchor, stored.anchorOf)),
  };
};

/** Validation and corpus I/O finish before the locked turn transaction. */
export const prepareReaderAnswer = async (
  options: PrepareReaderAnswerOptions,
) => {
  const {
    command,
    readDecision: _readDecision,
    readCopies: _readCopies,
    ...scope
  } = options;
  const context = await readReaderAnswerContext(options);
  if (Result.isError(context)) {
    return Result.err(context.error);
  }
  const { decision, anchor, answerId } = context.value;
  const decisionId = decision.decisionId;
  const claimed = await abortableTx(scope.safeDb, async (tx) => {
    const locale = await answerLocale(tx, command, scope.userId);
    let answer;
    if (command.type === "create") {
      answer = (
        await tx
          .insert(legalReaderAnswers)
          .values({
            id: answerId,
            organizationId: scope.organizationId,
            userId: scope.userId,
            kind: command.body.kind,
            visibility: "private",
            ...newAnswerAddress(decision, anchor),
          })
          .returning()
      ).at(0);
    } else {
      await withAggregateLock({
        tx,
        aggregate: "readerAnswer",
        id: {
          id: answerId,
          organizationId: scope.organizationId,
          userId: scope.userId,
        },
        mode: "update",
      });
      answer = (
        await tx
          .select()
          .from(legalReaderAnswers)
          .where(answerOwnerPredicate({ ...scope, answerId }))
          .limit(1)
      ).at(0);
    }
    if (answer === undefined) {
      return abortTransaction(
        new HandlerError({
          status: 404,
          message: "Reader answer not found",
        }),
      );
    }
    const messages = projectCheckedReaderHistory({
      messages: await readReaderAnswerThread(tx, answerId),
      decisionId,
      projection: context.value.projection,
      references: context.value.references,
    });
    const streaming = messages.find(({ status }) => status === "streaming");
    const now = new Date();
    if (
      streaming !== undefined &&
      now.getTime() < readerAnswerDeadlineAt(streaming.updatedAt)
    ) {
      return abortTransaction(
        new HandlerError({
          status: 409,
          message: "A reader answer is already streaming",
        }),
      );
    }
    if (streaming !== undefined) {
      await transitionScopedCount({
        tx,
        spec: TRANSITIONS.legalReaderAnswerMessages,
        where:
          and(
            eq(legalReaderAnswerMessages.answerId, answerId),
            eq(legalReaderAnswerMessages.status, "streaming"),
          ) ?? panic("Reader answer transition requires its owner predicate"),
        options: {
          from: ["streaming"],
          to: "failed",
          set: { errorCode: "owner-lost", updatedAt: now },
        },
        recordTransitionAuditEvent: async (auditTx) =>
          await scope.recordAuditEvent(auditTx, {
            action: AUDIT_ACTION.UPDATE,
            resourceType: AUDIT_RESOURCE_TYPE.CASE_LAW_READER_ANSWER,
            resourceId: answerId,
          }),
      });
    }
    if (command.type === "regenerate") {
      return await regenerateLastReaderAnswer({
        tx,
        scope,
        answer,
        messages,
        now,
        locale,
      });
    }
    if (messages.length + 2 > READER_ANSWER_MAX_MESSAGES) {
      return abortTransaction(
        new HandlerError({
          status: 409,
          message: "Reader answer thread has reached its message limit",
        }),
      );
    }
    let question;
    if (command.type === "follow-up") {
      question = command.body.question;
    } else if (command.body.kind === "ask") {
      question = command.body.question;
    } else {
      question = "Explain the selected passage.";
    }
    if (question.trim().length === 0) {
      return abortTransaction(
        new HandlerError({
          status: 400,
          message: "A question must contain text",
        }),
      );
    }
    const messageId = createSafeId<"legalReaderAnswerMessage">();
    // The parent lock serializes sequence allocation across turn claims.
    let nextSequence = 1;
    for (const { sequence } of messages) {
      nextSequence = Math.max(nextSequence, sequence + 1);
    }
    const inserted = await tx
      .insert(legalReaderAnswerMessages)
      .values([
        {
          id: createSafeId<"legalReaderAnswerMessage">(),
          answerId,
          sequence: nextSequence,
          role: "user",
          content: question,
          status: "complete",
          createdAt: now,
          updatedAt: now,
        },
        {
          id: messageId,
          answerId,
          sequence: nextSequence + 1,
          role: "assistant",
          content: "",
          status: "streaming",
          createdAt: now,
          updatedAt: now,
        },
      ])
      .returning({
        ...getColumns(legalReaderAnswerMessages),
        claimToken: timestampCasToken(legalReaderAnswerMessages.updatedAt),
      });
    const assistant =
      inserted.find(({ id }) => id === messageId) ??
      panic("Reader answer did not create its claimed message");
    await tx
      .update(legalReaderAnswers)
      .set({ updatedAt: now })
      .where(answerOwnerPredicate({ ...scope, answerId }));
    await scope.recordAuditEvent(tx, {
      action:
        command.type === "create" ? AUDIT_ACTION.CREATE : AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.CASE_LAW_READER_ANSWER,
      resourceId: answerId,
    });
    return {
      answer,
      messageId,
      deadlineAt: readerAnswerDeadlineAt(assistant.updatedAt),
      claimToken: assistant.claimToken,
      history: [...messages, ...inserted.filter(({ role }) => role === "user")],
      locale,
    };
  });
  if (Result.isError(claimed)) {
    return Result.err(claimed.error);
  }
  return Result.ok({
    ...claimed.value,
    decision,
    anchor,
    modelId: command.body.modelId,
  });
};

export type PreparedReaderAnswer = Extract<
  Awaited<ReturnType<typeof prepareReaderAnswer>>,
  { status: "ok" }
>["value"];
