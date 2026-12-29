import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import {
  CHAT_LOCAL_RUN_APPROVAL_CEILINGS,
  type ChatLocalRunApprovalCeiling,
} from "@stll/api-contract/chat-run-target";
import { DottedDetail } from "@stll/ui/dotted-detail";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { SettingsRow, settingsRowIds } from "@stll/ui/settings";

import { LOCAL_RUN_PERMISSION_KEYS } from "@/components/chat/chat-run-target-menu.logic";
import { localRunnersOptions } from "@/features/chat/queries";
import { usePermissions } from "@/hooks/use-permissions";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { isUnconfirmedWriteError, unwrapApiResponse } from "@/lib/errors/api";
import { SETTINGS_SAVE_ORDER } from "@/lib/organization/settings-save-order.logic";
import { useSettingsMutation } from "@/lib/organization/use-settings-mutation";
import { queryView } from "@/lib/query-view.logic";
import { resourceMutation } from "@/lib/workspace-realtime";
import { organizationSettingsOptions } from "@/queries/organization-settings";
import { offersLocalRuns } from "@/routes/_protected.settings/-components/settings-availability.logic";

/** Names the row's title, line and select (`settingsRowIds`). */
const LOCAL_RUN_CEILING_ROW_ID = "ai-local-run-ceiling";

const isApprovalCeiling = (
  value: unknown,
): value is ChatLocalRunApprovalCeiling =>
  CHAT_LOCAL_RUN_APPROVAL_CEILINGS.some((mode) => mode === value);

type LocalRunApprovalCeilingState =
  | { status: "absent" }
  | {
      status: "offered";
      selected: ChatLocalRunApprovalCeiling;
      /** Reads the stored ceiling again. */
      reread: () => Promise<unknown>;
    };

/**
 * The organization's ceiling, for an administrator who can run chats on a
 * computer themselves, as the feature is offered per person; the API holds
 * every member's turns to it either way.
 */
export const useLocalRunApprovalCeiling = (): LocalRunApprovalCeilingState => {
  const user = useAuthenticatedUser();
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
  if (!offersLocalRuns(runnersView) || settingsView.type !== "items") {
    return { status: "absent" };
  }
  return {
    status: "offered",
    selected: settingsView.items.localRunMaxApprovalMode,
    reread: settingsQuery.refetch,
  };
};

/**
 * The most a coding agent running a chat on a member's computer may do
 * without asking.
 */
export const LocalRunApprovalCeilingCard = ({
  reread,
  selected,
}: {
  reread: () => Promise<unknown>;
  selected: ChatLocalRunApprovalCeiling;
}) => {
  const t = useTranslations();
  const ids = settingsRowIds(LOCAL_RUN_CEILING_ROW_ID);
  const queryClient = useQueryClient();
  const canEdit = usePermissions({ organizationSettings: ["update"] });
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
    onError: (error) => {
      // A save another administrator beat is refused; the stored ceiling is
      // read again so the selector shows it before the next choice.
      if (!isUnconfirmedWriteError(error)) {
        detached(reread(), "local-run-approval-ceiling.reread-after-refusal");
      }
    },
    successToast: { title: t("settings.organization.localRuns.updated") },
    errorToast: {
      title: t("errors.actionFailed"),
      description: t("common.somethingWentWrong"),
    },
  });

  const detail = t("settings.organization.localRuns.description");
  return (
    <SettingsRow
      control="fill"
      description={t(LOCAL_RUN_PERMISSION_KEYS[selected].description)}
      id={LOCAL_RUN_CEILING_ROW_ID}
      title={
        <DottedDetail
          title={t("settings.organization.localRuns.title")}
          detail={detail}
        >
          {t("settings.organization.localRuns.title")}
        </DottedDetail>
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
        <SelectTrigger
          aria-describedby={ids.description}
          aria-labelledby={ids.label}
          className="w-56"
          id={ids.control}
        >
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
  );
};
