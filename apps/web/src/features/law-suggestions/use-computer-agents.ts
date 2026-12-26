import { useQuery } from "@tanstack/react-query";

import { computerAgents } from "@stll/api-contract/law-suggestion-computer";
import type { ComputerAgents } from "@stll/api-contract/law-suggestion-computer";

import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { useMemberComputer } from "@/lib/organization/feature-access/capability-actions";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { featureEnrolmentsOptions } from "@/queries/feature-enrolments";

/** Whether agents may run on the member's own computers. */
export const useComputerAgents = (): ComputerAgents => {
  const user = useAuthenticatedUser();
  const computer = useMemberComputer();
  const enrolments = queryView(
    useQuery(
      featureEnrolmentsOptions({
        userId: user.id,
        organizationId: user.activeOrganizationId,
      }),
    ),
  );
  useQueryViewError(enrolments, "useComputerAgents:query");
  return computerAgents({
    enrolled:
      enrolments.type === "items"
        ? enrolments.items.features.some(
            ({ featureId, enrolled }) =>
              featureId === "local-agents" && enrolled,
          )
        : undefined,
    computer,
  });
};
