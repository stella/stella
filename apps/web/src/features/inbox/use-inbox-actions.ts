import { useQueryClient } from "@tanstack/react-query";
import { Result, UnhandledException } from "better-result";
import { useTranslations } from "use-intl";

import { INBOX_ITEM_TYPE } from "@stll/api-contract/inbox";
import type { ApiRefusalCode } from "@stll/api-contract/refusal-codes";
import { useIsMobile } from "@stll/ui/use-mobile";

import { endSavedTabDraft, tabDraft } from "@/components/inspector/tab-drafts";
import { closeAnsweredAgendaItem } from "@/features/inbox/agenda-tab";
import { agendaItemTabId } from "@/features/inbox/agenda-tab.logic";
import { useIdempotentSignalActions } from "@/features/inbox/signal-actions";
import { useSharedFlight } from "@/hooks/use-single-flight";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import {
  APIError,
  isVersionConflict,
  unwrapApiResponse,
} from "@/lib/errors/api";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import {
  inboxItemRef,
  inboxKeys,
  inboxSignalOptions,
} from "@/lib/inbox/queries";
import type { InboxItem } from "@/lib/inbox/queries";
import { readUnlessOffline } from "@/lib/react-query";
import { toSafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";
import { entityViewKeys } from "@/lib/workspaces/queries/entity-views";
import { myWorkKeys } from "@/lib/workspaces/queries/my-work";
import { taskKeys } from "@/lib/workspaces/queries/tasks";

type InboxTaskStatus =
  "done" | "open" | NonNullable<InboxItem["restoreStatus"]>;

/** The refusals of an item that no longer waits for the reader. */
const ANSWERED_ELSEWHERE_CODES = [
  "signal_already_decided",
  "inbox_item_not_found",
] as const satisfies readonly ApiRefusalCode[];

const refusalOf = (error: unknown) => {
  const thrown = UnhandledException.is(error) ? error.cause : error;
  return APIError.is(thrown) ? thrown : null;
};
const isAnsweredElsewhere = (error: unknown) => {
  const refusal = refusalOf(error);
  return ANSWERED_ELSEWHERE_CODES.some((code) => code === refusal?.code);
};
const isMissing = (error: unknown) => refusalOf(error)?.status === 404;

/** Whether an answer was refused because its item no longer exists. */
const useIsItemGone = ({ id, type }: InboxItem) => {
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const queryClient = useQueryClient();
  return async (error: unknown) => {
    if (!isMissing(error)) {
      return false;
    }
    if (type === INBOX_ITEM_TYPE.TASK) {
      return true;
    }
    // Accepting names a matter too, so the signal itself says if it is gone.
    const read = await Result.tryPromise(
      async () =>
        await readUnlessOffline(
          async () =>
            await queryClient.query({
              ...inboxSignalOptions(activeOrganizationId, userId, id),
              staleTime: 0,
            }),
        ),
    );
    return Result.isError(read) && isMissing(read.error);
  };
};

export const useInboxActions = (row: InboxItem) => {
  const { activeOrganizationId: organizationId, id: userId } =
    useAuthenticatedUser();
  const t = useTranslations();
  const queryClient = useQueryClient();
  const item = inboxItemRef(row);
  const key = [
    ...inboxKeys.all(organizationId, userId),
    row.type === INBOX_ITEM_TYPE.SIGNAL ? "decideSignal" : "decideTask",
    row.id,
  ];
  const flight = useSharedFlight(key);
  const submit = useIdempotentSubmit(key);
  const acknowledge = resourceMutation({
    mutation: "acknowledgeWorkObligation",
    queryClient,
    mutationFn: async (
      { workspaceId, entityId }: { workspaceId: string; entityId: string },
      request: IdempotentRequest,
    ) =>
      await invokeCapability(
        "work-obligations.acknowledgements.create",
        async (capability) =>
          unwrapApiResponse(
            await api["work-obligations"]({
              workspaceId: toSafeId<"workspace">(workspaceId),
            })({ entityId: toSafeId<"entity">(entityId) }).acknowledge.post(
              {},
              {
                ...capability,
                headers: {
                  "Idempotency-Key": request.headers["Idempotency-Key"],
                  ...capability.headers,
                },
              },
            ),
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
      await invokeCapability("tasks.update", async (request) =>
        unwrapApiResponse(
          await api
            .tasks({ workspaceId: toSafeId<"workspace">(workspaceId) })
            .patch(
              {
                taskId: toSafeId<"entity">(entityId),
                status,
                expectedUpdatedAt: row.updatedAt,
              },
              request,
            ),
        ),
      ),
  });
  const returnToList = useIsMobile();
  const isItemGone = useIsItemGone(row);
  const run = async (operation: () => Promise<Result<unknown, unknown>>) =>
    (await flight.run(async () => {
      const answer = await operation();
      if (Result.isError(answer)) {
        if (
          item.type === INBOX_ITEM_TYPE.TASK &&
          isVersionConflict(answer.error)
        ) {
          notifyUserProblem("expected", t("inbox.personal.taskChanged"));
        } else if (
          isAnsweredElsewhere(answer.error) ||
          (await isItemGone(answer.error))
        ) {
          notifyUserProblem("expected", t("inbox.personal.answeredElsewhere"));
        } else {
          notifyUserError(answer.error, t("inbox.personal.updateFailed"));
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
  /** An answer takes the item off its list, so its tab goes with it. */
  const decide = async (operation: () => Promise<Result<unknown, unknown>>) =>
    await run(async () => {
      const answer = await operation();
      if (Result.isOk(answer)) {
        closeAnsweredAgendaItem({ item: row, returnToList });
      }
      return answer;
    });
  /** Accepting or dismissing uses up the day and the reason given until then. */
  const decideSignal = async (
    operation: () => Promise<Result<unknown, unknown>>,
  ) =>
    await decide(async () => {
      const tabId = agendaItemTabId(row);
      const given = tabDraft(tabId);
      const answer = await operation();
      if (Result.isOk(answer) && given) {
        endSavedTabDraft(tabId, given);
      }
      return answer;
    });
  const write = async (operation: () => Promise<unknown>) =>
    await decide(
      async () =>
        await Result.tryPromise({ try: operation, catch: (error) => error }),
    );
  return {
    busy: flight.pending,
    // Acknowledged work still waits for the reader.
    acknowledge: async (workspaceId: string) =>
      await run(
        async () =>
          await submit.run({
            operation: `inbox-acknowledge:${row.id}`,
            body: { workspaceId, entityId: row.id },
            send: async (
              body: { workspaceId: string; entityId: string },
              request: IdempotentRequest,
            ) =>
              await Result.tryPromise(
                async () => await acknowledge(body, request),
              ),
          }),
      ),
    task: async (workspaceId: string, status: InboxTaskStatus) =>
      await write(
        async () => await saveTask({ workspaceId, entityId: row.id, status }),
      ),
    later: async (laterUntil: string | null) =>
      await write(
        async () =>
          await invokeCapability("inbox.later.update", async (request) =>
            unwrapApiResponse(
              await api.inbox.later.put({ item, laterUntil }, request),
            ),
          ),
      ),
    pass: async (id: string) =>
      await write(
        async () =>
          await invokeCapability("inbox.passed-on.update", async (request) =>
            unwrapApiResponse(
              await api.inbox["passed-on"].put(
                {
                  item,
                  toUserId: toSafeId<"user">(id),
                },
                request,
              ),
            ),
          ),
      ),
    seen: async (seen: boolean) =>
      await write(
        async () =>
          await invokeCapability("inbox.seen.update", async (request) =>
            unwrapApiResponse(
              await api.inbox.seen.put({ item, seen }, request),
            ),
          ),
      ),
    undo: async () =>
      await decide(
        async () => await signals.reopenSignal({ signalId: row.id }),
      ),
    dismiss: async (reason: string | null) =>
      await decideSignal(
        async () => await signals.dismissSignal({ signalId: row.id, reason }),
      ),
    accept: async (
      input: Omit<Parameters<typeof signals.acceptSignal>[0], "signalId">,
    ) =>
      await decideSignal(
        async () => await signals.acceptSignal({ ...input, signalId: row.id }),
      ),
  };
};
export type InboxActions = ReturnType<typeof useInboxActions>;
