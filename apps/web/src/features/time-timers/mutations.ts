import {
  useIsMutating,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { panic } from "better-result";

import { timeTimersKeys } from "@/features/time-timers/queries";
import { timerDraft } from "@/features/time-timers/timer-draft";
import type { TimeTimer } from "@/features/time-timers/timer.logic";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import {
  deletedOrGone,
  isUnconfirmedWriteError,
  unwrapApiResponse,
} from "@/lib/errors/api";
import { toSafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";
import { invoicesKeys } from "@/lib/workspaces/queries/invoices";
import { myTimeEntriesKeys } from "@/lib/workspaces/queries/my-time-entries";
import { timeEntriesKeys } from "@/lib/workspaces/queries/time-entries";

type TimerCommand =
  | { type: "start"; matterId: string | null; description: string }
  | { type: "pause" | "resume" | "discard"; id: string }
  | {
      type: "confirm";
      id: string;
      billable?: boolean;
      preparation:
        | {
            type: "update";
            matterId: string;
            description: string;
            onPrepared: () => void;
          }
        | { type: "prepared" };
    };

/** Each write of a timer, refreshing the person's timers once it lands. */
const timerWrites = (queryClient: QueryClient, timezoneId: string) => ({
  start: resourceMutation({
    mutation: "startTimer",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async ({
      matterId,
      description,
    }: {
      matterId: string | null;
      description: string;
    }) =>
      unwrapApiResponse(
        await api["time-timers"].start.post({
          matterId: matterId === null ? null : toSafeId<"workspace">(matterId),
          description,
        }),
      ),
  }),
  pause: resourceMutation({
    mutation: "pauseTimer",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (id: string) =>
      unwrapApiResponse(await api["time-timers"]({ id }).pause.post()),
  }),
  resume: resourceMutation({
    mutation: "resumeTimer",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (id: string) =>
      unwrapApiResponse(await api["time-timers"]({ id }).resume.post()),
  }),
  discard: resourceMutation({
    mutation: "discardTimer",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (id: string) =>
      await deletedOrGone("time_timer_not_found", async () =>
        unwrapApiResponse(await api["time-timers"]({ id }).delete()),
      ),
  }),
  update: resourceMutation({
    mutation: "updateTimer",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async ({
      id,
      matterId,
      description,
    }: {
      id: string;
      matterId: string;
      description: string;
    }) =>
      unwrapApiResponse(
        await api["time-timers"]({ id }).patch({
          matterId: toSafeId<"workspace">(matterId),
          description,
        }),
      ),
  }),
  confirm: resourceMutation({
    mutation: "confirmTimer",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async ({
      id,
      billable,
    }: {
      id: string;
      billable: boolean | undefined;
    }) =>
      unwrapApiResponse(
        await api["time-timers"]({ id }).confirm.post({
          timezoneId,
          ...(billable === undefined ? {} : { billable }),
        }),
      ),
  }),
});

const timerCommandsKey = (organizationId: string, userId: string) => [
  "time-timers",
  organizationId,
  userId,
];

/** Whether a timer command of this person, from any control, is under way. */
export const useTimerCommandPending = () => {
  const { activeOrganizationId, id } = useAuthenticatedUser();
  return (
    useIsMutating({ mutationKey: timerCommandsKey(activeOrganizationId, id) }) >
    0
  );
};

export const useTimerMutation = () => {
  const user = useAuthenticatedUser();
  const queryClient = useQueryClient();
  const analytics = useAnalytics();
  const writes = timerWrites(queryClient, user.timezoneId);
  const mutationKey = timerCommandsKey(user.activeOrganizationId, user.id);
  return useMutation({
    mutationKey,
    // Starting or resuming one timer pauses another, so a person's commands
    // reach the server in the order they were given.
    scope: { id: mutationKey.join(":") },
    mutationFn: async (command: TimerCommand) => {
      switch (command.type) {
        case "start":
          await writes.start({
            matterId: command.matterId,
            description: command.description,
          });
          return;
        case "pause":
          await writes.pause(command.id);
          return;
        case "resume":
          await writes.resume(command.id);
          return;
        case "discard":
          await writes.discard(command.id);
          return;
        case "confirm":
          if (command.preparation.type === "update") {
            await writes.update({
              id: command.id,
              matterId: command.preparation.matterId,
              description: command.preparation.description,
            });
            command.preparation.onPrepared();
          }
          await writes.confirm({ id: command.id, billable: command.billable });
          return;
        default:
          command satisfies never;
          panic("Unknown timer command");
      }
    },
    onSuccess: (_, command) => {
      if (
        command.type === "start" ||
        command.type === "confirm" ||
        command.type === "discard"
      ) {
        timerDraft(
          queryClient,
          user,
          command.type === "start" ? null : toSafeId<"timeTimer">(command.id),
        ).clear();
      }
    },
    // The buttons stay locked until the timers are read back, so the next
    // press acts on what the server holds. A refusal reads them too: it is
    // often another device that changed the timer first. Otherwise the write
    // already started the read, which this joins.
    onSettled: async (_, error, command) => {
      const refused = error !== null && !isUnconfirmedWriteError(error);
      const readBack = async (queryKey: QueryKey) =>
        await queryClient.invalidateQueries(
          { queryKey },
          { cancelRefetch: refused },
        );
      const timers = readBack(
        timeTimersKeys.all(user.activeOrganizationId, user.id),
      );
      if (command.type !== "confirm") {
        await timers;
        return;
      }
      // Confirmation can move a timer into the timesheet even if its reply is
      // lost, and a migrated timer's draft can sit in another matter.
      await Promise.all([
        timers,
        readBack(myTimeEntriesKeys.all(user.activeOrganizationId)),
        queryClient.invalidateQueries({ queryKey: timeEntriesKeys.root() }),
        queryClient.invalidateQueries({ queryKey: invoicesKeys.root() }),
      ]);
    },
    onError: (error, command) =>
      analytics.captureError(error, {
        fingerprintKey: "useTimerMutation:failure",
        scope: { type: "handler", handlerId: `timer.${command.type}` },
      }),
  });
};

type ToggleOptions = Parameters<
  ReturnType<typeof useTimerMutation>["mutate"]
>[1];

/**
 * Pauses a running timer or resumes a paused one, for every control that does.
 * One command at a time: a second press, before the first renders as pending,
 * would queue a command for a state the first has already changed.
 */
export const useTimerToggle = (
  mutation: ReturnType<typeof useTimerMutation>,
) => {
  const user = useAuthenticatedUser();
  const queryClient = useQueryClient();
  const mutationKey = timerCommandsKey(user.activeOrganizationId, user.id);
  return (timer: TimeTimer, options?: ToggleOptions) => {
    // The cache counts a command from its press, before any render.
    if (queryClient.isMutating({ mutationKey }) > 0) {
      return;
    }
    mutation.mutate(
      { type: timer.state === "running" ? "pause" : "resume", id: timer.id },
      options,
    );
  };
};
