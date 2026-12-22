import { useMutation, useQueryClient } from "@tanstack/react-query";
import { panic } from "better-result";

import { timeTimersKeys } from "@/features/time-timers/queries";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { unwrapApiResponse } from "@/lib/errors/api";
import { toSafeId } from "@/lib/safe-id";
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

export const useTimerMutation = () => {
  const user = useAuthenticatedUser();
  const queryClient = useQueryClient();
  const analytics = useAnalytics();
  return useMutation({
    mutationFn: async (command: TimerCommand) => {
      switch (command.type) {
        case "start":
          unwrapApiResponse(
            await api["time-timers"].start.post({
              matterId:
                command.matterId === null
                  ? null
                  : toSafeId<"workspace">(command.matterId),
              description: command.description,
            }),
          );
          return;
        case "pause":
          unwrapApiResponse(
            await api["time-timers"]({ id: command.id }).pause.post(),
          );
          return;
        case "resume":
          unwrapApiResponse(
            await api["time-timers"]({ id: command.id }).resume.post(),
          );
          return;
        case "discard":
          unwrapApiResponse(
            await api["time-timers"]({ id: command.id }).delete(),
          );
          return;
        case "confirm":
          if (command.preparation.type === "update") {
            unwrapApiResponse(
              await api["time-timers"]({ id: command.id }).patch({
                matterId: toSafeId<"workspace">(command.preparation.matterId),
                description: command.preparation.description,
              }),
            );
            command.preparation.onPrepared();
          }
          unwrapApiResponse(
            await api["time-timers"]({ id: command.id }).confirm.post({
              timezoneId: user.timezoneId,
              ...(command.billable === undefined
                ? {}
                : { billable: command.billable }),
            }),
          );
          return;
        default:
          command satisfies never;
          panic("Unknown timer command");
      }
    },
    onSettled: async (_, _error, command) => {
      const timers = queryClient.invalidateQueries({
        queryKey: timeTimersKeys.all(user.activeOrganizationId, user.id),
      });
      if (command.type !== "confirm") {
        await timers;
        return;
      }
      // Confirmation can move a timer into the timesheet even if its reply is lost.
      await Promise.all([
        timers,
        queryClient.invalidateQueries({
          queryKey: myTimeEntriesKeys.all(user.activeOrganizationId),
        }),
        queryClient.invalidateQueries({ queryKey: timeEntriesKeys.root() }),
      ]);
    },
    onError: (error, command) =>
      analytics.captureError(error, {
        fingerprintKey: "useTimerMutation:failure",
        scope: { type: "handler", handlerId: `timer.${command.type}` },
      }),
  });
};
