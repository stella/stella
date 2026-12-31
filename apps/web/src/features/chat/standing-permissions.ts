import { useQuery } from "@tanstack/react-query";

import { agentPermissionsOptions } from "@/features/chat/chat-agent-permissions";
import { standingToolGrantsOptions } from "@/features/chat/chat-tool-grants";
import {
  type StandingPermissions,
  standingPermissions,
} from "@/features/chat/standing-permissions.logic";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

/** The member's standing permissions; asks for them only while `read`, and
 *  otherwise answers from what the app has already loaded. A page whose loader
 *  has just read them passes a `staleTime`, so it does not ask a second time. */
export const useStandingPermissions = ({
  read,
  staleTime = 0,
}: {
  read: boolean;
  staleTime?: number;
}): StandingPermissions => {
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const owner = { activeOrganizationId, userId };
  const programsQuery = useQuery({
    ...agentPermissionsOptions(owner),
    enabled: read,
    staleTime,
  });
  const stepsQuery = useQuery({
    ...standingToolGrantsOptions(owner),
    enabled: read,
    staleTime,
  });
  const programs = queryView(programsQuery);
  const steps = queryView(stepsQuery);
  useQueryViewError(programs, "PermissionList:query");
  useQueryViewError(steps, "PermissionList:query");
  return standingPermissions({
    programs: {
      view: programs,
      fetching: programsQuery.isFetching,
      failedBefore: programsQuery.errorUpdateCount > 0,
      retry: programsQuery.refetch,
    },
    steps: {
      view: steps,
      fetching: stepsQuery.isFetching,
      failedBefore: stepsQuery.errorUpdateCount > 0,
      retry: stepsQuery.refetch,
    },
  });
};
