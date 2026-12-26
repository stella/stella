import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { stellaToast } from "@stll/ui/toast";

import { usePermissions } from "@/hooks/use-permissions";
import { useFormatter } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import type { OrganizationAIConfig } from "@/lib/organization/ai-config-queries";
import { resourceMutation } from "@/lib/workspace-realtime";
import { LAW_SUGGESTIONS_COPY } from "@/routes/_protected.settings/organization/-components/organization/available-setting-card.pending";

import { AvailableSettingControl } from "./available-setting-card";

type LawSuggestionsCardProps = {
  setting: OrganizationAIConfig["lawSuggestions"];
};

/**
 * Whether skills get suggested wording when a provision they cite changes.
 * Saved as soon as it is flipped. It can be turned on with the organization's
 * own AI key, or while AI actions may run on members' computers; one that was
 * on stays switchable off without either.
 */
export const LawSuggestionsCard = ({ setting }: LawSuggestionsCardProps) => {
  const t = useTranslations();
  const canEdit = usePermissions({ organizationSettings: ["update"] });
  const queryClient = useQueryClient();
  const mutation = useMutation({
    // Saves reach the server in the order they were flipped.
    scope: { id: "settings:law-suggestions" },
    // A committed save refreshes the AI configuration read through the
    // contract, so the switch shows what was stored.
    mutationFn: resourceMutation({
      mutation: "updateLawSuggestions",
      queryClient,
      scope: { type: "organization" },
      // The organization's AI policy is an administrator's click, never an
      // agent's, so this write has no capability.
      mutationFn: async (enabled: boolean) =>
        await invokeAppOnlyWrite(
          "organization-settings.law-suggestions.update",
          async () =>
            unwrapApiResponse(
              await api["organization-settings"]["law-suggestions"].post({
                enabled,
              }),
            ),
        ),
    }),
    onSuccess: () => {
      stellaToast.add({
        title: t("common.saved"),
        type: "success",
      });
    },
    onError: (error) => {
      notifyUserError(error, t("avt.save.failedTitle"), {
        description: userErrorFromThrown(error, t("common.somethingWentWrong")),
      });
    },
  });
  return (
    <LawSuggestionsControl
      setting={setting}
      canEdit={canEdit}
      pending={mutation.isPending}
      onChange={(enabled) => mutation.mutate(enabled)}
    />
  );
};

type LawSuggestionsControlProps = LawSuggestionsCardProps & {
  canEdit: boolean;
  pending: boolean;
  onChange: (enabled: boolean) => void;
};

/**
 * The switch, and while it is on what keeps suggestions from being written:
 * nobody to write them, or the day's suggestions used up.
 */
export const LawSuggestionsControl = ({
  setting,
  ...control
}: LawSuggestionsControlProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const notice = (): string | undefined => {
    if (!setting.enabled) {
      return undefined;
    }
    if (setting.writer === "nothing") {
      return t("settings.organization.lawSuggestions.nobodyAgreed");
    }
    return setting.usedUpToday === null
      ? undefined
      : t("settings.organization.lawSuggestions.usedUpToday", {
          limit: format.number(setting.usedUpToday),
        });
  };
  return (
    <AvailableSettingControl
      {...control}
      copy={LAW_SUGGESTIONS_COPY}
      setting={setting}
      notice={notice()}
    />
  );
};
