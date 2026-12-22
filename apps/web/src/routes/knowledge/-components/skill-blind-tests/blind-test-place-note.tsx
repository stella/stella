import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type { OrganizationAIAvailability } from "@stll/api-contract/organization-ai-availability";
import { Prose } from "@stll/ui/prose";

import { rememberedRunTarget } from "@/features/chat/run-on-preference-store";
import { aiAvailabilityOptions } from "@/lib/organization/ai-config-queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

/** Whose model answers; `cloud` while that is not known, or no model does. */
const modelSource = (
  availability: OrganizationAIAvailability | undefined,
): "cloud" | "organization" | "stella" => {
  if (!availability?.available) {
    return "cloud";
  }
  return availability.orgConfigured ? "organization" : "stella";
};

/**
 * For a member who last chose their own computer to answer: a blind test does
 * not run there, and the texts of the matter go where this note says.
 */
export const BlindTestPlaceNote = ({
  organizationId,
}: {
  organizationId: string;
}) => {
  const tTests = useTranslations("knowledge.agentSkills.blindTests");
  const isOnComputer = rememberedRunTarget(organizationId)?.kind === "local";
  const view = queryView(
    useQuery({
      ...aiAvailabilityOptions({ organizationId }),
      enabled: isOnComputer,
    }),
  );
  useQueryViewError(view, "BlindTestPlaceNote:availability");
  return isOnComputer ? (
    <Prose size="sm">
      {tTests("notOnComputer", {
        source: modelSource(view.type === "items" ? view.items : undefined),
      })}
    </Prose>
  ) : null;
};
