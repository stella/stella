import { useQuery, useQueryClient } from "@tanstack/react-query";

import type { ChatRunTarget } from "@stll/api-contract/chat-run-target";

import { localRunnersOptions } from "@/features/chat/queries";
import { detached } from "@/lib/detached";
import { useCallerFeatureDecision } from "@/lib/organization/feature-access/access";
import { CALLER_FEATURE } from "@/lib/organization/feature-access/surfaces";
import { queryView } from "@/lib/query-view.logic";

/** Everyone but a member known not to run turns on a computer. */
const useMayRunOnComputer = (): boolean =>
  useCallerFeatureDecision(CALLER_FEATURE.localAgents) !== "hidden";

/**
 * The member's computers, for what the composer says about where a chat runs.
 * A member known not to use them is not asked for, unless the chat runs on
 * one: the read then stays pending and the row says nothing. A decision that
 * is not known is no such answer, so the row can still say what it reads.
 */
export const useRunOnRunners = (
  activeOrganizationId: string,
  selected: ChatRunTarget | null = null,
) => {
  const mayRunOnComputer = useMayRunOnComputer();
  return queryView(
    useQuery({
      ...localRunnersOptions(activeOrganizationId),
      enabled: mayRunOnComputer || selected?.kind === "local",
    }),
  );
};

/**
 * Starts that read ahead of a composer that mounts once its messages are in.
 * `usePrefetchQuery` takes no condition, and a suspended page runs no effect.
 */
export const usePrefetchRunOnRunners = (activeOrganizationId: string): void => {
  const queryClient = useQueryClient();
  const mayRunOnComputer = useMayRunOnComputer();
  const options = localRunnersOptions(activeOrganizationId);
  if (
    mayRunOnComputer &&
    queryClient.getQueryState(options.queryKey) === undefined
  ) {
    detached(queryClient.query(options), "chat.prefetch-local-runners");
  }
};
