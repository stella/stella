import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { Prose } from "@stll/ui/prose";

import { aiAvailabilityOptions } from "@/lib/organization/ai-config-queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

/**
 * Where the texts of the matter go. The availability is read from the same
 * settings the start picks its model from; without a model it refuses the
 * start itself, so nothing is said here.
 */
export const BlindTestPlaceNote = ({
  organizationId,
  userId,
}: {
  organizationId: string;
  userId: string;
}) => {
  const tTests = useTranslations("knowledge.agentSkills.blindTests");
  const view = queryView(
    useQuery(aiAvailabilityOptions({ organizationId, userId })),
  );
  useQueryViewError(view, "BlindTestPlaceNote:availability");
  if (view.type === "pending") {
    // Holds the sentence's place, so the buttons below stay where they are.
    return (
      <div aria-hidden="true" className="invisible">
        <Prose size="sm">{tTests("runsInCloudStella")}</Prose>
      </div>
    );
  }
  if (view.type !== "items" || !view.items.available) {
    return null;
  }
  return (
    <Prose size="sm" tone="muted">
      {view.items.orgConfigured
        ? tTests("runsInCloudOrganizationKey")
        : tTests("runsInCloudStella")}
    </Prose>
  );
};
