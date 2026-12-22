import { useId } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import {
  CHAT_LOCAL_RUN_APPROVAL_CEILINGS,
  type ChatLocalRunApprovalCeiling,
} from "@stll/api-contract/chat-run-target";
import { Label } from "@stll/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { SettingsRow, SettingsSection } from "@stll/ui/settings";

import { LOCAL_RUN_PERMISSION_KEYS } from "@/components/chat/chat-run-target-menu.logic";
import { chatKeys } from "@/features/chat/chat-query-contract";
import { localRunnersOptions } from "@/features/chat/queries";
import { usePermissions } from "@/hooks/use-permissions";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { isUnconfirmedWriteError, unwrapApiResponse } from "@/lib/errors/api";
import { queryView } from "@/lib/query-view.logic";
import { resourceMutation } from "@/lib/workspace-realtime";
import { organizationSettingsOptions } from "@/queries/organization-settings";
import { SETTINGS_SAVE_ORDER } from "@/routes/_protected.settings/organization/-hooks/settings-save-order.logic";
import { useSettingsMutation } from "@/routes/_protected.settings/organization/-hooks/use-settings-mutation";

const isApprovalCeiling = (
  value: unknown,
): value is ChatLocalRunApprovalCeiling =>
  CHAT_LOCAL_RUN_APPROVAL_CEILINGS.some((mode) => mode === value);

/**
 * The most a coding agent running a chat on a member's computer may do
 * without asking. Shown to an administrator who can run chats on a computer
 * themselves, as the feature is offered per person; the API holds every
 * member's turns to it either way.
 */
export const LocalRunApprovalCeilingCard = () => {
  const t = useTranslations();
  const selectId = useId();
  const queryClient = useQueryClient();
  const user = useAuthenticatedUser();
  const canEdit = usePermissions({ organizationSettings: ["update"] });
  const runnersView = queryView(
    useQuery(localRunnersOptions(user.activeOrganizationId)),
  );
  const settingsQuery = useQuery(
    organizationSettingsOptions({
      organizationId: user.activeOrganizationId,
      userId: user.id,
    }),
  );
  const settingsView = queryView(settingsQuery);
  const saveCeiling = resourceMutation({
    mutation: "updateLocalRunApprovalCeiling",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (maxApprovals: ChatLocalRunApprovalCeiling) =>
      await invokeAppOnlyWrite(
        "organization-settings.local-runs.update",
        async () =>
          unwrapApiResponse(
            await api["organization-settings"]["local-runs"].post({
              maxApprovals,
            }),
          ),
      ),
  });
  const mutation = useSettingsMutation({
    exceptionScope: {
      type: "handler",
      handlerId: "LocalRunApprovalCeilingCard.mutation.useSettingsMutation",
    },
    // An agent must not raise its own limit, so this write has no capability.
    mutationFn: saveCeiling,
    saveOrder: SETTINGS_SAVE_ORDER.organizationSettings,
    onSuccess: () => {
      // The Run on menu reads the ceiling with the member's computers.
      detached(
        queryClient.invalidateQueries({
          queryKey: chatKeys.localRunners(user.activeOrganizationId),
        }),
        "local-run-approval-ceiling.invalidate-runners",
      );
    },
    onError: (error) => {
      // A save another administrator beat is refused; the stored ceiling is
      // read again so the selector shows it before the next choice.
      if (!isUnconfirmedWriteError(error)) {
        detached(
          settingsQuery.refetch(),
          "local-run-approval-ceiling.reread-after-refusal",
        );
      }
    },
    successToast: { title: t("settings.organization.localRuns.updated") },
    errorToast: {
      title: t("errors.actionFailed"),
      description: t("common.somethingWentWrong"),
    },
  });

  if (
    runnersView.type !== "items" ||
    runnersView.items.status !== "enabled" ||
    settingsView.type !== "items"
  ) {
    return null;
  }
  const selected = settingsView.items.localRunMaxApprovalMode;

  return (
    <SettingsSection>
      <SettingsRow
        description={t("settings.organization.localRuns.description")}
        footer={
          <p className="text-muted-foreground text-2xs text-pretty">
            {t(LOCAL_RUN_PERMISSION_KEYS[selected].description)}
          </p>
        }
        title={
          <Label className="text-sm font-medium" htmlFor={selectId}>
            {t("settings.organization.localRuns.title")}
          </Label>
        }
      >
        <Select
          disabled={!canEdit || mutation.isPending}
          onValueChange={(next) => {
            if (isApprovalCeiling(next) && next !== selected) {
              mutation.mutate(next);
            }
          }}
          value={selected}
        >
          <SelectTrigger className="w-56" id={selectId}>
            <SelectValue>
              {t(LOCAL_RUN_PERMISSION_KEYS[selected].label)}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {CHAT_LOCAL_RUN_APPROVAL_CEILINGS.map((mode) => (
              <SelectItem key={mode} value={mode}>
                {t(LOCAL_RUN_PERMISSION_KEYS[mode].label)}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </SettingsRow>
    </SettingsSection>
  );
};
