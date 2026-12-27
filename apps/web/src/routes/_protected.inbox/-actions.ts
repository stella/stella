import { useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { INBOX_ITEM_TYPE } from "@stll/api-contract/inbox";

import { useIdempotentSignalActions } from "@/components/inbox/signal-actions";
import { useSharedFlight } from "@/hooks/use-single-flight";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { isVersionConflict, unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import { inboxKeys } from "@/lib/inbox/queries";
import type { InboxItem } from "@/lib/inbox/queries";
import { toSafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";
import { entityViewKeys } from "@/lib/workspaces/queries/entity-views";
import { myWorkKeys } from "@/lib/workspaces/queries/my-work";
import { taskKeys } from "@/lib/workspaces/queries/tasks";

type InboxTaskStatus =
  "done" | "open" | NonNullable<InboxItem["restoreStatus"]>;

const itemRef = (row: InboxItem) =>
  row.type === INBOX_ITEM_TYPE.TASK
    ? { type: INBOX_ITEM_TYPE.TASK, taskId: toSafeId<"entity">(row.id) }
    : { type: INBOX_ITEM_TYPE.SIGNAL, signalId: toSafeId<"signal">(row.id) };

export const useInboxActions = (row: InboxItem) => {
  const { activeOrganizationId: organizationId, id: userId } =
    useAuthenticatedUser();
  const t = useTranslations();
  const queryClient = useQueryClient();
  const item = itemRef(row);
  const key = [
    ...inboxKeys.all(organizationId, userId),
    row.type === INBOX_ITEM_TYPE.SIGNAL ? "decideSignal" : "decideTask",
    row.id,
  ];
  const flight = useSharedFlight(key);
  const submit = useIdempotentSubmit(key);
  const acknowledge = resourceMutation({
    mutation: "advanceWorkObligation",
    queryClient,
    mutationFn: async (
      { workspaceId, entityId }: { workspaceId: string; entityId: string },
      request: IdempotentRequest,
    ) =>
      unwrapApiResponse(
        await api["work-obligations"]({
          workspaceId: toSafeId<"workspace">(workspaceId),
        })({ entityId: toSafeId<"entity">(entityId) }).acknowledge.post(
          {},
          request,
        ),
      ),
  });
  const signals = useIdempotentSignalActions(key);
  const saveTask = resourceMutation({
    mutation: "updateTask",
    queryClient,
    mutationFn: async ({
      workspaceId,
      entityId,
      status,
    }: {
      workspaceId: string;
      entityId: string;
      status: InboxTaskStatus;
    }) =>
      unwrapApiResponse(
        await api
          .tasks({ workspaceId: toSafeId<"workspace">(workspaceId) })
          .patch({
            taskId: toSafeId<"entity">(entityId),
            status,
            expectedUpdatedAt: row.updatedAt,
          }),
      ),
  });
  const decide = async (operation: () => Promise<Result<unknown, unknown>>) =>
    (await flight.run(async () => {
      const answer = await operation();
      if (Result.isError(answer)) {
        if (
          item.type === INBOX_ITEM_TYPE.TASK &&
          isVersionConflict(answer.error)
        ) {
          notifyUserProblem("expected", t("inbox.personal.taskChanged"));
        } else {
          notifyUserError(answer.error, t("common.unexpectedError"));
        }
      }
      // A lost reply can still mean the write committed. Read all views back.
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: myWorkKeys.all }),
        queryClient.invalidateQueries({
          queryKey: entityViewKeys.all(organizationId, userId),
        }),
        ...(row.workspaceId && item.type === INBOX_ITEM_TYPE.TASK
          ? [
              queryClient.invalidateQueries({
                queryKey: taskKeys.detail(row.workspaceId, row.id),
              }),
            ]
          : []),
      ]);
      return Result.isOk(answer);
    })) ?? false;
  const write = (operation: () => Promise<unknown>) =>
    decide(() =>
      Result.tryPromise({ try: operation, catch: (error) => error }),
    );
  return {
    busy: flight.pending,
    acknowledge: (workspaceId: string) =>
      decide(() =>
        submit.run({
          operation: `inbox-acknowledge:${row.id}`,
          body: { workspaceId, entityId: row.id },
          send: (
            body: { workspaceId: string; entityId: string },
            request: IdempotentRequest,
          ) => Result.tryPromise(() => acknowledge(body, request)),
        }),
      ),
    task: (workspaceId: string, status: InboxTaskStatus) =>
      write(() => saveTask({ workspaceId, entityId: row.id, status })),
    later: (laterUntil: string | null) =>
      write(async () =>
        unwrapApiResponse(await api.inbox.later.put({ item, laterUntil })),
      ),
    pass: (id: string) =>
      write(async () =>
        unwrapApiResponse(
          await api.inbox["passed-on"].put({
            item,
            toUserId: toSafeId<"user">(id),
          }),
        ),
      ),
    seen: (seen: boolean) =>
      write(async () =>
        unwrapApiResponse(await api.inbox.seen.put({ item, seen })),
      ),
    undo: () => decide(() => signals.reopenSignal({ signalId: row.id })),
    dismiss: (reason: string | null) =>
      decide(() => signals.dismissSignal({ signalId: row.id, reason })),
    accept: (
      input: Omit<Parameters<typeof signals.acceptSignal>[0], "signalId">,
    ) => decide(() => signals.acceptSignal({ ...input, signalId: row.id })),
  };
};
export type InboxActions = ReturnType<typeof useInboxActions>;
