import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { stellaToast } from "@stll/ui/toast";

import { usePermissions } from "@/hooks/use-permissions";
import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import type { OrganizationAIConfig } from "@/lib/organization/ai-config-queries";
import { resourceMutation } from "@/lib/workspace-realtime";
import { VERIFICATION_DECISION_MODEL_COPY } from "@/routes/_protected.settings/organization/-components/organization/available-setting-card.pending";

import { AvailableSettingControl } from "./available-setting-card";

type VerificationDecisionModelCardProps = {
  setting: OrganizationAIConfig["verificationDecisionModel"];
};

/**
 * Whether Anchor Verification asks the decision model for each claim's
 * verdict. Saved as soon as it is flipped. It can be turned on only when the
 * organization has a decision model it can reach, so the section is left out
 * without one; a switch left on stays, and can be turned off, after its model
 * is gone.
 */
export const VerificationDecisionModelCard = ({
  setting,
}: VerificationDecisionModelCardProps) => {
  const t = useTranslations();
  const canEdit = usePermissions({ organizationSettings: ["update"] });
  const queryClient = useQueryClient();
  const mutation = useMutation({
    // Saves reach the server in the order they were flipped.
    scope: { id: "settings:verification-decision-model" },
    // A committed save refreshes the AI configuration read through the
    // contract, so the switch shows what was stored.
    mutationFn: resourceMutation({
      mutation: "updateVerificationDecisionModel",
      queryClient,
      scope: { type: "organization" },
      // The organization's AI policy is an administrator's click, never an
      // agent's, so this write has no capability.
      mutationFn: async (enabled: boolean) =>
        await invokeAppOnlyWrite(
          "organization-settings.verification-decision-model.update",
          async () =>
            unwrapApiResponse(
              await api["organization-settings"][
                "verification-decision-model"
              ].post({
                enabled,
              }),
            ),
        ),
    }),
    onSuccess: () => {
      stellaToast.add({
        title: t("settings.organization.verificationDecisionModel.updated"),
        type: "success",
      });
    },
    onError: (error) => {
      notifyUserError(error, t("errors.actionFailed"), {
        description: userErrorFromThrown(error, t("common.somethingWentWrong")),
      });
    },
  });
  return (
    <AvailableSettingControl
      copy={VERIFICATION_DECISION_MODEL_COPY}
      setting={setting}
      canEdit={canEdit}
      pending={mutation.isPending}
      onChange={(enabled) => mutation.mutate(enabled)}
    />
  );
};
