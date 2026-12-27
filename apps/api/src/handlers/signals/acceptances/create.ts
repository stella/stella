import { panic, Result } from "better-result";
import type { UnhandledException } from "better-result";
import { and, eq, isNotNull } from "drizzle-orm";
import type * as v from "valibot";

import {
  SIGNAL_KIND,
  SIGNAL_STATUS,
  SUGGESTION_KIND,
} from "@stll/api-contract/signals";
import type {
  SignalKind,
  SignalSubject,
  SignalSuggestion,
} from "@stll/api-contract/signals";
import { workspaceAcceptsWrites } from "@stll/api-contract/workspace-status";
import type { WorkspaceStatus } from "@stll/api-contract/workspace-status";

import { resultTx } from "@/api/db/safe-db";
import { entities } from "@/api/db/schema";
import type {
  SignalAcceptedResult,
  WorkObligationSource,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  acceptBodySchema,
  signalParamsSchema,
} from "@/api/handlers/signals/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { lockWorkspaceForEntityCreate } from "@/api/lib/entity-cap-lock";
import {
  AGENDA_ITEM_KIND,
  AGENDA_ITEM_SOURCE,
} from "@/api/lib/entity-constants";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import {
  brandPersistedEntityId,
  brandPersistedWorkspaceId,
} from "@/api/lib/safe-id-boundaries";
import {
  flushEntitySearchRepairs,
  flushSearchRepairsAfterCommit,
} from "@/api/lib/search/projection-repair-flush";
import { withVisibleSignal } from "@/api/lib/signals/proofs/signal-visible-to";
import { loadVisibleSignal, serializeSignal } from "@/api/lib/signals/read";
import { loadResolvableSignal } from "@/api/lib/signals/replay-authorization";
import {
  SIGNAL_EVENT_TYPE,
  transitionSignal,
} from "@/api/lib/signals/transition";
import { createTaskEntityHandler } from "@/api/lib/tasks/create-task-entity";
import { deployedTaskFeatures } from "@/api/lib/tasks/deployment-features";
import { workTask } from "@/api/lib/tasks/work-task";

const config = {
  effect: "write",
  contract: "patch",
  // A repeated request, sent after a lost reply, gets the stored answer.
  idempotency: { type: "replay" },
  description:
    "Accept an inbox signal by taking one of its suggestions. Task and " +
    "deadline suggestions are created here and assigned to the caller, a " +
    "task with the dueDate given; for the others the client performs the " +
    "action and reports what it produced.",
  permissions: { signal: ["resolve"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "write",
  mcp: {
    type: "capability",
    reason: "workflow_orchestration",
    consumesServices: false,
  },
  params: signalParamsSchema,
  body: acceptBodySchema,
} satisfies HandlerConfig;

type AcceptBody = v.InferOutput<typeof acceptBodySchema>;

const offeredSuggestion = (
  suggestions: readonly SignalSuggestion[],
  { suggestionKind }: AcceptBody,
): SignalSuggestion | undefined =>
  suggestions.find(({ kind }) => kind === suggestionKind);

/** The matter an acceptance writes to or reports; null when it names none. */
const targetMatterOf = (
  suggestion: SignalSuggestion,
  { result }: AcceptBody,
): SafeId<"workspace"> | null => {
  switch (suggestion.kind) {
    case SUGGESTION_KIND.CREATE_TASK:
    case SUGGESTION_KIND.CREATE_DEADLINE:
      return brandPersistedWorkspaceId(suggestion.workspaceId);
    case SUGGESTION_KIND.PROMOTE_TO_WORKSPACE:
      return result?.workspaceId ?? null;
    case SUGGESTION_KIND.ASSIGN:
    case SUGGESTION_KIND.OPEN_CHAT:
      return null;
    default: {
      suggestion satisfies never;
      return panic(`Unhandled suggestion: ${String(suggestion)}`);
    }
  }
};

type CheckTargetMatterOptions = {
  getWorkspaceAccess: (
    workspaceId: SafeId<"workspace">,
  ) => Promise<{ status: WorkspaceStatus } | null>;
  suggestion: SignalSuggestion;
  body: AcceptBody;
};

/** A first request and its replay both need the matter the answer names. */
const checkTargetMatter = async ({
  getWorkspaceAccess,
  suggestion,
  body,
}: CheckTargetMatterOptions): Promise<
  Result<undefined, HandlerError<404> | UnhandledException>
> => {
  const workspaceId = targetMatterOf(suggestion, body);
  if (workspaceId === null) {
    return Result.ok(undefined);
  }
  const access = await Result.tryPromise(
    async () => await getWorkspaceAccess(workspaceId),
  );
  if (access.isErr()) {
    return Result.err(access.error);
  }
  return workspaceAcceptsWrites(access.value?.status)
    ? Result.ok(undefined)
    : Result.err(
        new HandlerError({
          status: 404,
          code: "not_found",
          message: "Matter not found",
        }),
      );
};

const toDateOnly = (iso: string): string => iso.slice(0, 10);

type TaskSuggestion = Extract<SignalSuggestion, { dueAt: string | null }>;

/**
 * The day the accepted work is due. Whoever accepts a request sets it; the
 * day of a deadline follows from its source and is not theirs to choose.
 */
const acceptedDueDate = (
  { kind, dueAt }: TaskSuggestion,
  { dueDate }: AcceptBody,
): Result<string | null, HandlerError<400>> => {
  const suggested = dueAt === null ? null : toDateOnly(dueAt);
  if (
    kind === SUGGESTION_KIND.CREATE_DEADLINE &&
    dueDate !== undefined &&
    dueDate !== suggested
  ) {
    return Result.err(
      new HandlerError({
        status: 400,
        code: "signal_deadline_date_fixed",
        message:
          "A suggested deadline keeps its date; accept it, then change the task",
      }),
    );
  }
  return Result.ok(dueDate ?? suggested);
};

type ImportedHearingOptions = {
  tx: Transaction;
  signal: { kind: SignalKind; subject: SignalSubject };
  workspaceId: SafeId<"workspace">;
};

/** The hearing a signal reports, which its import has put into the matter. */
const importedHearing = async ({
  tx,
  signal: { kind, subject },
  workspaceId,
}: ImportedHearingOptions): Promise<SafeId<"entity"> | null> => {
  if (kind !== SIGNAL_KIND.HEARING_CHANGED || subject.type !== "entity") {
    return null;
  }
  const [hearing] = await tx
    .select({ id: entities.id })
    .from(entities)
    .where(
      and(
        eq(entities.id, brandPersistedEntityId(subject.entityId)),
        eq(entities.workspaceId, workspaceId),
        workTask(entities),
        eq(entities.agendaKind, AGENDA_ITEM_KIND.HEARING),
        eq(entities.externalSource, AGENDA_ITEM_SOURCE.INFOSOUD),
        isNotNull(entities.externalId),
      ),
    )
    .limit(1);
  return hearing?.id ?? null;
};

const SIGNAL_WORK_OBLIGATION_SOURCE = {
  [SIGNAL_KIND.LAW_CHANGE]: "manual",
  [SIGNAL_KIND.REQUEST_SUBMITTED]: "manual",
  // Hearings come from the court registry scout, not from a calendar feed.
  [SIGNAL_KIND.HEARING_CHANGED]: "court",
  [SIGNAL_KIND.DEADLINE_DETECTED]: "document",
  [SIGNAL_KIND.CONTRACT_REVIEWED]: "document",
  // The work-attention kinds carry no task or deadline suggestion, so these
  // entries only decide provenance if one is ever added. They report on work
  // a person already created inside Stella, which is `manual`.
  [SIGNAL_KIND.WORK_UNACKNOWLEDGED]: "manual",
  [SIGNAL_KIND.WORK_DEADLINE_AT_RISK]: "manual",
} as const satisfies Record<SignalKind, WorkObligationSource>;

export type AcceptSignalDependencies = {
  flushEntitySearchRepairs: typeof flushEntitySearchRepairs;
  taskFeatures: typeof deployedTaskFeatures;
};

const DEFAULT_ACCEPT_SIGNAL_DEPENDENCIES = {
  flushEntitySearchRepairs,
  taskFeatures: deployedTaskFeatures,
} satisfies AcceptSignalDependencies;

export const createAcceptSignal = (
  dependencies: AcceptSignalDependencies = DEFAULT_ACCEPT_SIGNAL_DEPENDENCIES,
) =>
  createSafeRootHandler(
    config,
    async function* ({
      safeDb,
      session,
      user,
      memberRole,
      params,
      body,
      getWorkspaceAccess,
      recordAuditEvent,
    }) {
      const organizationId = session.activeOrganizationId;
      const existing = yield* yield* loadVisibleSignal({
        safeDb,
        organizationId,
        memberRole,
        signalId: params.signalId,
      });

      const suggestion = offeredSuggestion(existing.suggestions, body);
      if (!suggestion) {
        return Result.err(
          new HandlerError({
            status: 400,
            message: "Suggestion is not offered by this signal",
          }),
        );
      }

      if (
        body.dueDate !== undefined &&
        suggestion.kind !== SUGGESTION_KIND.CREATE_TASK &&
        suggestion.kind !== SUGGESTION_KIND.CREATE_DEADLINE
      ) {
        return Result.err(
          new HandlerError({
            status: 400,
            code: "signal_due_date_not_applicable",
            message:
              "Remove the due date. This action does not create a task or deadline.",
          }),
        );
      }

      yield* Result.await(
        checkTargetMatter({ getWorkspaceAccess, suggestion, body }),
      );

      const targetMatter = targetMatterOf(suggestion, body);
      let acceptedResult: SignalAcceptedResult;

      switch (suggestion.kind) {
        case SUGGESTION_KIND.CREATE_TASK:
        case SUGGESTION_KIND.CREATE_DEADLINE: {
          const workspaceId = brandPersistedWorkspaceId(suggestion.workspaceId);
          const isDeadline =
            suggestion.kind === SUGGESTION_KIND.CREATE_DEADLINE;
          const taskFeatures = dependencies.taskFeatures();
          const dueDate = yield* acceptedDueDate(suggestion, body);

          const created = yield* Result.await(
            resultTx(safeDb, async (transaction) => {
              // Task creation reuses this strongest matter fence after the signal.
              const status = await lockWorkspaceForEntityCreate(
                transaction,
                workspaceId,
              );
              if (!workspaceAcceptsWrites(status)) {
                return Result.err(
                  new HandlerError({
                    status: 404,
                    code: "not_found",
                    message: "Matter not found",
                  }),
                );
              }
              return await withVisibleSignal(
                {
                  tx: transaction,
                  organizationId,
                  actorUserId: user.id,
                  memberRole,
                  signalId: params.signalId,
                  expectedUpdatedAt: existing.updatedAt,
                },
                async ({
                  tx,
                  signal,
                  actor,
                  proof,
                  existing: checkedSignal,
                }) => {
                  const hearingId = await importedHearing({
                    tx: tx.value,
                    signal: checkedSignal,
                    workspaceId,
                  });
                  if (
                    checkedSignal.kind === SIGNAL_KIND.HEARING_CHANGED &&
                    hearingId === null
                  ) {
                    return Result.err(
                      new HandlerError({
                        status: 404,
                        code: "not_found",
                        message: "Hearing not found",
                      }),
                    );
                  }
                  const entityId = hearingId ?? createSafeId<"entity">();
                  const taken: SignalAcceptedResult = {
                    suggestionKind: suggestion.kind,
                    result: { type: "entity", entityId, workspaceId },
                  };
                  const transition = await transitionSignal({
                    tx,
                    visibility: proof,
                    signalId: signal,
                    actorUserId: actor,
                    from: [SIGNAL_STATUS.NEW, SIGNAL_STATUS.SNOOZED],
                    set: {
                      status: SIGNAL_STATUS.ACCEPTED,
                      acceptedResult: taken,
                      snoozedUntil: null,
                      resolvedAt: new Date(),
                    },
                    event: {
                      type: SIGNAL_EVENT_TYPE.ACCEPTED,
                      payload: { ...taken },
                    },
                    audit: {
                      recordAuditEvent,
                      workspaceId: checkedSignal.workspaceId,
                      previousStatus: checkedSignal.status,
                      metadata: {
                        kind: checkedSignal.kind,
                        scoutKey: checkedSignal.scoutKey,
                        suggestionKind: suggestion.kind,
                      },
                    },
                  });
                  if (transition.isErr()) {
                    return Result.err(transition.error);
                  }
                  if (hearingId !== null) {
                    return Result.ok({ entityId: hearingId });
                  }

                  const task = await Result.gen(() =>
                    createTaskEntityHandler({
                      tx: tx.value,
                      workspaceId,
                      userId: user.id,
                      recordAuditEvent,
                      entityId,
                      body: {
                        name: suggestion.name,
                        agendaKind: isDeadline
                          ? AGENDA_ITEM_KIND.DEADLINE
                          : AGENDA_ITEM_KIND.TASK,
                        dueDate,
                        assigneeIds: [user.id],
                      },
                      features: taskFeatures,
                      ...(taskFeatures.governedWorkflow
                        ? {
                            workObligationSource: {
                              type: SIGNAL_WORK_OBLIGATION_SOURCE[
                                checkedSignal.kind
                              ],
                              description: `Inbox signal ${checkedSignal.id}: ${checkedSignal.title}`,
                              ...(checkedSignal.subject.type === "entity"
                                ? {
                                    entityId: brandPersistedEntityId(
                                      checkedSignal.subject.entityId,
                                    ),
                                  }
                                : {}),
                            },
                          }
                        : {}),
                    }),
                  );
                  return task;
                },
              );
            }),
          );
          flushSearchRepairsAfterCommit({
            flush: dependencies.flushEntitySearchRepairs,
            ids: [created.entityId],
            context: handlerErrorContext("createAcceptSignal.rejection"),
          });

          const row = yield* yield* loadVisibleSignal({
            safeDb,
            organizationId,
            memberRole,
            signalId: params.signalId,
          });
          return Result.ok(serializeSignal(row));
        }
        case SUGGESTION_KIND.PROMOTE_TO_WORKSPACE: {
          const reported = body.result;
          if (!reported) {
            return Result.err(
              new HandlerError({
                status: 400,
                message: "Matter promotion must report the created matter",
              }),
            );
          }
          acceptedResult = {
            suggestionKind: suggestion.kind,
            result: { type: "workspace", workspaceId: reported.workspaceId },
          };
          break;
        }
        case SUGGESTION_KIND.ASSIGN:
        case SUGGESTION_KIND.OPEN_CHAT: {
          acceptedResult = {
            suggestionKind: suggestion.kind,
            result: { type: "none" },
          };
          break;
        }
        default: {
          suggestion satisfies never;
          return panic(`Unhandled suggestion: ${String(suggestion)}`);
        }
      }

      yield* Result.await(
        resultTx(safeDb, async (transaction) => {
          // A promoted request has no matter of its own. Lock the reported
          // matter under the caller's current scope before locking the signal.
          if (targetMatter !== null) {
            const status = await lockWorkspaceForEntityCreate(
              transaction,
              targetMatter,
            );
            if (!workspaceAcceptsWrites(status)) {
              return Result.err(
                new HandlerError({
                  status: 404,
                  code: "not_found",
                  message: "Matter not found",
                }),
              );
            }
          }
          return await withVisibleSignal(
            {
              tx: transaction,
              organizationId,
              actorUserId: user.id,
              memberRole,
              signalId: params.signalId,
              expectedUpdatedAt: existing.updatedAt,
            },
            async ({ tx, signal, actor, proof, existing: checkedSignal }) => {
              const result = await transitionSignal({
                tx,
                visibility: proof,
                signalId: signal,
                actorUserId: actor,
                from: [SIGNAL_STATUS.NEW, SIGNAL_STATUS.SNOOZED],
                set: {
                  status: SIGNAL_STATUS.ACCEPTED,
                  acceptedResult,
                  snoozedUntil: null,
                  resolvedAt: new Date(),
                },
                event: {
                  type: SIGNAL_EVENT_TYPE.ACCEPTED,
                  payload: { ...acceptedResult },
                },
                audit: {
                  recordAuditEvent,
                  workspaceId: checkedSignal.workspaceId,
                  previousStatus: checkedSignal.status,
                  metadata: {
                    kind: checkedSignal.kind,
                    scoutKey: checkedSignal.scoutKey,
                    suggestionKind: suggestion.kind,
                  },
                },
              });
              return result;
            },
          );
        }),
      );

      const row = yield* yield* loadVisibleSignal({
        safeDb,
        organizationId,
        memberRole,
        signalId: params.signalId,
      });
      return Result.ok(serializeSignal(row));
    },
    {
      authorize: async (context) => {
        const signal = await loadResolvableSignal(context);
        if (signal.isErr()) {
          return Result.err(signal.error);
        }
        const { body, getWorkspaceAccess } = context;
        const suggestion = offeredSuggestion(signal.value.suggestions, body);
        // The handler refuses a suggestion that the signal does not offer.
        return suggestion === undefined
          ? Result.ok(undefined)
          : await checkTargetMatter({ getWorkspaceAccess, suggestion, body });
      },
    },
  );

const acceptSignal = createAcceptSignal();

export default acceptSignal;
