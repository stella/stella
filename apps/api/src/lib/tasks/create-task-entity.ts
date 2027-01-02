import { panic, Result } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import {
  API_CALENDAR_DATE_CHECK,
  apiDateSchema,
} from "@stll/api-contract/api-date";
import { taskNameSchema } from "@stll/api-contract/domain-schemas";
import {
  isClosedTaskStatus,
  LIST_ITEM_TYPE,
  TASK_STATUS,
} from "@stll/api-contract/entity-options";
import { pushEach } from "@stll/collections";

import type { SafeDbOrTx } from "@/api/db/safe-db";
import { withScopedTx } from "@/api/db/safe-db";
import {
  entities,
  legalListFactDetails,
  legalListItems,
  LIST_ITEM_TYPES,
  type WorkObligationSource,
  workspaces,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createErrorCapture, detached } from "@/api/lib/analytics/capture";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { normalizeEntityName } from "@/api/lib/entities/entity-name";
import { lockWorkspacesForEntityCap } from "@/api/lib/entity-cap-lock";
import {
  AGENDA_ITEM_KIND,
  AGENDA_ITEM_KINDS,
  ENTITY_PRIORITIES,
  TASK_STATUSES,
} from "@/api/lib/entity-constants";
import { insertEntityVersion } from "@/api/lib/entity-versions/insert-entity-version";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { afterCommit } from "@/api/lib/idempotency/commit-effects";
import { LIMITS } from "@/api/lib/limits";
import {
  DATED_LIST_ITEM_TYPES,
  occurredOnSchema,
} from "@/api/lib/lists/fact-details";
import { writeItemDate } from "@/api/lib/lists/write-item-details";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { flushEntitySearchRepairs } from "@/api/lib/search/projection-repair-flush";
import { enqueueEntitySearchRepairs } from "@/api/lib/search/projection-repair-queue";
import {
  agendaFieldsBodySchema,
  validateAgendaFields,
} from "@/api/lib/tasks/agenda-fields";
import {
  ASSIGNEE_WITHOUT_ACCESS_MESSAGE,
  lockAssignablePeople,
  writeTaskAssignments,
} from "@/api/lib/tasks/assignment-membership";
import {
  oweTaskAssigned,
  startTaskAssigned,
} from "@/api/lib/tasks/assignment-notifications";
import {
  deployedTaskFeatures,
  type TaskDeploymentFeatures,
} from "@/api/lib/tasks/deployment-features";
import { rejectUnavailableTaskListInput } from "@/api/lib/tasks/legal-list-access";
import { includes } from "@/api/lib/type-guards";
import { createWorkObligation } from "@/api/lib/work-obligations/create-work-obligation";
import { isWorkObligationEligible } from "@/api/lib/work-obligations/eligibility";

export const createTaskBodySchema = v.object({
  name: v.pipe(
    taskNameSchema,
    v.description("Task name; pass an empty string for an unnamed task"),
  ),
  parentId: v.optional(resourceIdSchema("entity")),
  agendaKind: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(32))),
  status: v.optional(
    v.pipe(
      v.string(),
      v.minLength(1),
      v.maxLength(32),
      v.description(
        "Task status (e.g. open, in_progress, done); a subtask without one takes its parent's, or open when the parent is closed",
      ),
    ),
  ),
  priority: v.optional(
    v.pipe(
      v.string(),
      v.minLength(1),
      v.maxLength(16),
      v.description("Task priority (e.g. none, low, medium, high)"),
    ),
  ),
  dueDate: v.optional(
    v.nullable(
      v.pipe(
        v.string(),
        v.isoDate(),
        API_CALENDAR_DATE_CHECK,
        v.description("Due date (ISO YYYY-MM-DD); pass null to clear"),
      ),
    ),
  ),
  listItemType: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(32))),
  listId: v.optional(resourceIdSchema("legalList")),
  listSectionId: v.optional(resourceIdSchema("legalListSection")),
  listPosition: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(64))),
  listDescription: v.optional(
    v.nullable(v.pipe(v.string(), v.maxLength(10_000))),
  ),
  occurredOn: v.optional(
    v.pipe(
      v.nullable(occurredOnSchema),
      v.description(
        "When a `fact` or `event` in listId happened: a date with day, month or year precision",
      ),
    ),
  ),
  ...agendaFieldsBodySchema.entries,
  assigneeIds: v.optional(
    v.pipe(
      v.array(resourceIdSchema("user")),
      v.maxLength(LIMITS.workspaceMembersCount),
    ),
  ),
  ownerUserId: v.optional(resourceIdSchema("user")),
  workingTargetDate: v.optional(v.nullable(apiDateSchema)),
  hardDeadlineDate: v.optional(v.nullable(apiDateSchema)),
  sourceDescription: v.optional(
    v.nullable(v.pipe(v.string(), v.maxLength(1000))),
  ),
});

const toDateOrNull = (value: string | null | undefined): Date | null =>
  value ? new Date(value) : null;

type CreateTaskWorkObligationSource = {
  type: WorkObligationSource;
  description: string | null;
  entityId?: SafeId<"entity">;
};

/** The evidential detail a fact item is created with, in its own transaction. */
export type CreateTaskFactDetails = Pick<
  typeof legalListFactDetails.$inferInsert,
  | "occurredOn"
  | "occurredOnPrecision"
  | "evidenceKind"
  | "medium"
  | "confidence"
  | "interpretationNote"
  | "scoring"
>;

export type CreateTaskEntityHandlerProps = SafeDbOrTx & {
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
  recordAuditEvent: AuditRecorder;
  body: v.InferOutput<typeof createTaskBodySchema>;
  entityId?: SafeId<"entity">;
  features?: TaskDeploymentFeatures;
  workObligationSource?: CreateTaskWorkObligationSource;
  /** Written with a `fact` list item, so it is never read without them. */
  factDetails?: CreateTaskFactDetails;
};

type RefusedItemDateOptions = {
  body: v.InferOutput<typeof createTaskBodySchema>;
  listItemType: string;
};

/** Why an item cannot be created with the date it happened on, if it cannot. */
const refusedItemDate = ({ body, listItemType }: RefusedItemDateOptions) => {
  if (body.listId === undefined) {
    return {
      code: "list_item_date_needs_list",
      message: "The date an item happened on requires a List",
    } as const;
  }
  if (!includes(DATED_LIST_ITEM_TYPES, listItemType)) {
    return {
      code: "list_item_date_type_unsupported",
      message:
        "Only a fact or an event has a date it happened on; use dueDate for any other item",
    } as const;
  }
  // One entry has one date: the calendar's own time would be a second.
  if (body.occurredAt !== undefined && body.occurredAt !== null) {
    return {
      code: "list_item_two_dates",
      message: "Send occurredOn or occurredAt, not both",
    } as const;
  }
  return null;
};

type ReadParentTaskOptions = {
  workspaceId: SafeId<"workspace">;
  parentId: SafeId<"entity"> | undefined;
};

/** The status a task starts in: a subtask joins its parent's. */
const readParentTask = async (
  tx: Transaction,
  { workspaceId, parentId }: ReadParentTaskOptions,
) => {
  if (parentId === undefined) {
    return { type: "ready", initialStatus: TASK_STATUS.OPEN } as const;
  }
  const parent = await tx.query.entities.findFirst({
    where: { id: { eq: parentId }, workspaceId: { eq: workspaceId } },
    columns: { kind: true, status: true },
  });
  if (!parent) {
    return {
      type: "refused",
      message: "Parent entity not found in this workspace",
    } as const;
  }
  if (parent.kind !== "task") {
    return {
      type: "refused",
      message: `Subtasks must belong to a task, not a ${parent.kind}`,
    } as const;
  }
  const { status } = parent;
  // New work under a closed task is still to be done.
  const isInherited =
    status !== null &&
    includes(TASK_STATUSES, status) &&
    !isClosedTaskStatus(status);
  return {
    type: "ready",
    initialStatus: isInherited ? status : TASK_STATUS.OPEN,
  } as const;
};

export const createTaskEntityHandler = async function* ({
  ...props
}: CreateTaskEntityHandlerProps) {
  const {
    workspaceId,
    userId,
    recordAuditEvent,
    body,
    entityId: requestedEntityId,
    features = deployedTaskFeatures(),
    workObligationSource,
    factDetails,
  } = props;
  const agendaKind = body.agendaKind ?? AGENDA_ITEM_KIND.TASK;
  const requestedStatus = body.status;
  const taskPriority = body.priority ?? "none";
  const workingTargetDate = body.workingTargetDate ?? body.dueDate ?? null;
  const hardDeadlineDate =
    body.hardDeadlineDate ??
    (agendaKind === AGENDA_ITEM_KIND.DEADLINE ? (body.dueDate ?? null) : null);
  const listItemType = body.listItemType ?? "task";

  if (
    !features.governedWorkflow &&
    (body.ownerUserId !== undefined ||
      body.workingTargetDate !== undefined ||
      body.hardDeadlineDate !== undefined ||
      body.sourceDescription !== undefined)
  ) {
    return Result.err(
      new HandlerError({
        status: 404,
        message: "Governed Workflow is disabled",
      }),
    );
  }

  if (
    !features.legalLists &&
    (listItemType !== "task" ||
      body.listId !== undefined ||
      body.listSectionId !== undefined ||
      body.listPosition !== undefined ||
      body.listDescription !== undefined ||
      body.occurredOn !== undefined)
  ) {
    return Result.err(
      new HandlerError({ status: 404, message: "Legal Lists are disabled" }),
    );
  }

  if (!includes(AGENDA_ITEM_KINDS, agendaKind)) {
    return Result.err(
      new HandlerError({ status: 400, message: "Invalid agenda item kind" }),
    );
  }
  if (
    requestedStatus !== undefined &&
    !includes(TASK_STATUSES, requestedStatus)
  ) {
    return Result.err(
      new HandlerError({ status: 400, message: "Invalid task status" }),
    );
  }
  if (!includes(ENTITY_PRIORITIES, taskPriority)) {
    return Result.err(
      new HandlerError({ status: 400, message: "Invalid task priority" }),
    );
  }
  if (
    workingTargetDate !== null &&
    hardDeadlineDate !== null &&
    workingTargetDate > hardDeadlineDate
  ) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "Working target cannot be after the hard deadline",
      }),
    );
  }
  if (!includes(LIST_ITEM_TYPES, listItemType)) {
    return Result.err(
      new HandlerError({ status: 400, message: "Invalid list item type" }),
    );
  }
  const governsWork =
    features.governedWorkflow && isWorkObligationEligible(listItemType);
  if (
    !isWorkObligationEligible(listItemType) &&
    (body.ownerUserId !== undefined ||
      body.workingTargetDate !== undefined ||
      body.hardDeadlineDate !== undefined ||
      body.sourceDescription !== undefined)
  ) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: `A ${listItemType} row cannot carry governed work`,
      }),
    );
  }
  if (body.listSectionId !== undefined && body.listId === undefined) {
    return Result.err(
      new HandlerError({
        status: 400,
        message: "A List section requires a List",
      }),
    );
  }
  const occurredOn = body.occurredOn ?? null;
  const dateRefusal =
    occurredOn === null ? null : refusedItemDate({ body, listItemType });
  if (dateRefusal !== null) {
    return Result.err(new HandlerError({ status: 400, ...dateRefusal }));
  }
  const agendaFields = validateAgendaFields({
    attendees: body.attendees,
    availability: body.availability,
    sensitivity: body.sensitivity,
  });
  if (agendaFields.status === "error") {
    return Result.err(agendaFields.error);
  }

  const txResult = yield* Result.await(
    withScopedTx(props, async (tx) => {
      const admission = await rejectUnavailableTaskListInput(tx, body);
      if (admission !== null) {
        return {
          ok: false as const,
          status: 404 as const,
          message: admission.message,
        };
      }
      // See `lockWorkspacesForEntityCap` for the canonical lock
      // order every entity-creating path follows (issue #1139).
      await lockWorkspacesForEntityCap(tx, [workspaceId]);

      const totalEntities = await tx.$count(
        entities,
        eq(entities.workspaceId, workspaceId),
      );
      if (totalEntities >= LIMITS.entitiesCount) {
        return {
          ok: false as const,
          status: 400 as const,
          message: "Entities limit reached",
        };
      }

      const parent = await readParentTask(tx, {
        workspaceId,
        parentId: body.parentId,
      });
      if (parent.type === "refused") {
        return {
          ok: false as const,
          status: 400 as const,
          message: parent.message,
        };
      }
      const taskStatus = requestedStatus ?? parent.initialStatus;

      const requestedAssigneeIds =
        body.assigneeIds === undefined ? [] : [...new Set(body.assigneeIds)];
      const idsToValidate = body.ownerUserId ? [body.ownerUserId] : [];
      pushEach(idsToValidate, requestedAssigneeIds);
      const idsToLoad = [...idsToValidate];
      if (!idsToLoad.includes(userId)) {
        idsToLoad.push(userId);
      }
      const assignable = await lockAssignablePeople({
        tx,
        workspaceId,
        userIds: idsToLoad,
      });
      if (idsToValidate.some((id) => !assignable.has(id))) {
        return {
          ok: false as const,
          status: 400 as const,
          message: ASSIGNEE_WITHOUT_ACCESS_MESSAGE,
        };
      }
      const validAssigneeIds =
        body.assigneeIds === undefined &&
        !features.governedWorkflow &&
        assignable.has(userId)
          ? [userId]
          : requestedAssigneeIds;
      const ownerUserId =
        body.ownerUserId ?? (assignable.has(userId) ? userId : null);

      if (body.listId) {
        const list = await tx.query.legalLists.findFirst({
          where: {
            id: { eq: body.listId },
            workspaceId: { eq: workspaceId },
            status: { eq: "active" },
          },
          columns: { id: true },
        });
        if (!list) {
          return {
            ok: false as const,
            status: 400 as const,
            message: "Active List not found in this workspace",
          };
        }
      }

      if (body.listSectionId && body.listId) {
        const section = await tx.query.legalListSections.findFirst({
          where: {
            id: { eq: body.listSectionId },
            listId: { eq: body.listId },
            workspaceId: { eq: workspaceId },
          },
          columns: { id: true },
        });
        if (!section) {
          return {
            ok: false as const,
            status: 400 as const,
            message: "List section not found in this List",
          };
        }
      }

      const entityId = requestedEntityId ?? createSafeId<"entity">();
      await tx.insert(entities).values({
        id: entityId,
        workspaceId,
        kind: "task",
        listItemType,
        parentId: body.parentId ?? null,
        name: normalizeEntityName(body.name, { allowEmpty: true }),
        createdBy: userId,
        agendaKind,
        status: taskStatus,
        priority: taskPriority,
        dueDate: workingTargetDate,
        startAt: toDateOrNull(body.startAt),
        endAt: toDateOrNull(body.endAt),
        occurredAt: toDateOrNull(body.occurredAt),
        remindAt: toDateOrNull(body.remindAt),
        allDay: body.allDay ?? false,
        timeZone: body.timeZone ?? null,
        location: body.location ?? null,
        onlineMeetingUrl: body.onlineMeetingUrl ?? null,
        availability: agendaFields.availability ?? null,
        sensitivity: agendaFields.sensitivity ?? null,
        organizer: body.organizer ?? null,
        attendees: agendaFields.attendees ?? null,
        recurrence: body.recurrence ?? null,
        agendaSource: "manual",
      });

      const entityVersionId = createSafeId<"entityVersion">();
      await insertEntityVersion(tx, {
        id: entityVersionId,
        workspaceId,
        entityId,
        versionNumber: 1,
      });

      await tx
        .update(entities)
        .set({ currentVersionId: entityVersionId })
        .where(eq(entities.id, entityId));

      if (body.listId) {
        await tx.insert(legalListItems).values({
          entityId,
          workspaceId,
          listId: body.listId,
          sectionId: body.listSectionId ?? null,
          position: body.listPosition ?? entityId,
          description: body.listDescription ?? null,
          addedBy: userId,
        });
        if (
          factDetails !== undefined &&
          body.listItemType === LIST_ITEM_TYPE.FACT
        ) {
          await tx.insert(legalListFactDetails).values({
            ...factDetails,
            itemEntityId: entityId,
            workspaceId,
            listId: body.listId,
            updatedBy: userId,
          });
        }
        if (occurredOn !== null) {
          const dated = await writeItemDate({
            tx,
            workspaceId,
            listId: body.listId,
            itemEntityId: entityId,
            userId,
            recordAuditEvent,
            occurredOn,
          });
          if (dated.type !== "updated") {
            panic(`A new list item refused its date: ${dated.type}`);
          }
        }
      }

      const writtenAssignments = await writeTaskAssignments({
        tx,
        assignable,
        assignments: validAssigneeIds.map((assigneeId) => ({
          entityId,
          userId: assigneeId,
          role: "assignee",
        })),
      });
      const owed = await oweTaskAssigned(tx, {
        actorUserId: userId,
        workspaceId,
        written: writtenAssignments,
      });

      if (governsWork) {
        await createWorkObligation({
          tx,
          entityId,
          workspaceId,
          actorUserId: userId,
          ownerUserId,
          agendaKind,
          taskStatus,
          workingTargetDate,
          hardDeadlineDate,
          ...(workObligationSource === undefined &&
          body.sourceDescription !== undefined
            ? { sourceDescription: body.sourceDescription }
            : {}),
          ...(workObligationSource
            ? {
                sourceType: workObligationSource.type,
                sourceDescription: workObligationSource.description,
              }
            : {}),
          ...(workObligationSource?.entityId
            ? { sourceEntityId: workObligationSource.entityId }
            : {}),
        });
      }

      await tx
        .update(workspaces)
        .set({ lastActivityAt: new Date() })
        .where(eq(workspaces.id, workspaceId));

      await recordAuditEvent(tx, [
        {
          action: AUDIT_ACTION.CREATE,
          resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
          resourceId: entityId,
          metadata: {
            kind: "task",
            listItemType,
            agendaKind,
            ...(body.listId && { listId: body.listId }),
            ...(body.parentId && { parentId: body.parentId }),
          },
        },
        ...(governsWork
          ? [
              {
                action: AUDIT_ACTION.CREATE,
                resourceType: AUDIT_RESOURCE_TYPE.WORK_OBLIGATION,
                resourceId: entityId,
                metadata: { ownerUserId },
              } as const,
            ]
          : []),
      ]);

      await enqueueEntitySearchRepairs(tx, [entityId]);

      return { ok: true as const, entityId, owed };
    }),
  );

  if (!txResult.ok) {
    return Result.err(
      new HandlerError({
        status: txResult.status,
        message: txResult.message,
      }),
    );
  }

  // A caller-provided transaction has not committed yet. Its owner flushes
  // after commit so the repair worker cannot race an invisible entity.
  // The news of an assignment waits for the same commit; under a caller's
  // transaction it is recorded there and `owedWork.run` tells it.
  // Under a replayable request the handler's transaction is a savepoint of the
  // receipt's, so both wait for that commit and never rerun on a replay.
  if (props.tx === undefined) {
    startTaskAssigned(txResult.owed);
    afterCommit(() => {
      // recovered-by: search.repairProjections
      detached(
        async () =>
          flushEntitySearchRepairs([txResult.entityId]).catch(
            createErrorCapture(
              handlerErrorContext(
                "createTaskEntityHandler.flushEntitySearchRepairs",
              ),
            ),
          ),
        "create-task-entity.flush-entity-search-repairs",
      );
    });
  }

  return Result.ok({ entityId: txResult.entityId });
};
