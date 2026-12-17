import { useId, useState } from "react";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type { SharepointAccessPolicy } from "@stll/api-contract/sharepoint-access";
import { SHAREPOINT_ACCESS_POLICIES } from "@stll/api-contract/sharepoint-access";
import { DestructiveConfirmDialog } from "@stll/ui/destructive-confirm-dialog";
import { Label } from "@stll/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { SettingsPanel, SettingsRow, SettingsSection } from "@stll/ui/settings";
import { Switch } from "@stll/ui/switch";
import { stellaToast } from "@stll/ui/toast";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import {
  isSharepointAccessPolicy,
  SHAREPOINT_ACCESS_POLICY_LABELS,
} from "@/features/sharepoint/sharepoint-access-warning.logic";
import { SHAREPOINT_ACCESS } from "@/features/sharepoint/sharepoint-access.logic";
import {
  type SharepointAccessView,
  useSharepointAccess,
} from "@/features/sharepoint/sharepoint-hooks";
import { sharepointKeys } from "@/features/sharepoint/sharepoint-queries";
import { usePermissions } from "@/hooks/use-permissions";
import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import { resourceMutation } from "@/lib/workspace-realtime";
import { SharepointSectionPending } from "@/routes/_protected.settings/-organization.connections.pending";
import { useSettingsMutation } from "@/routes/_protected.settings/organization/-hooks/use-settings-mutation";

/** The product name typed to confirm turning SharePoint off. */
const DISABLE_CONFIRMATION = "SharePoint";

/**
 * The organization's opt-in for SharePoint and OneDrive. Shown only where the
 * deployment offers SharePoint; turning it off removes every member's stored
 * Microsoft sign-in.
 */
export const SharepointCard = () => {
  const t = useTranslations();
  const access = useSharepointAccess();
  if (access.type === "error") {
    // The admin expects the switch here: say the read failed and offer a
    // retry instead of letting the section vanish.
    return (
      <SettingsSection title={t("sharepoint.title")}>
        <SettingsPanel>
          <QueryViewFeedback view={access} />
        </SettingsPanel>
      </SettingsSection>
    );
  }
  if (access.type === "pending") {
    return <SharepointSectionPending />;
  }
  if (
    access.type !== "items" ||
    access.items.type === SHAREPOINT_ACCESS.unavailable
  ) {
    return (
      <SettingsSection>
        <SettingsPanel>
          <p className="text-muted-foreground text-sm">
            {t("settings.organization.connections.noneOffered")}
          </p>
        </SettingsPanel>
      </SettingsSection>
    );
  }
  return (
    <SharepointEnablement
      access={access}
      accessPolicy={
        access.items.type === SHAREPOINT_ACCESS.enabled
          ? access.items.accessPolicy
          : null
      }
      enabled={access.items.type === SHAREPOINT_ACCESS.enabled}
    />
  );
};

const SharepointEnablement = ({
  access,
  accessPolicy,
  enabled,
}: {
  /** Shown when a refetch failed; the switch keeps the last known state. */
  access: SharepointAccessView;
  /** Read only while SharePoint is on; `null` hides the choice. */
  accessPolicy: SharepointAccessPolicy | null;
  enabled: boolean;
}) => {
  const t = useTranslations();
  const switchId = useId();
  const canEdit = usePermissions({ organizationSettings: ["update"] });
  const [confirmingDisable, setConfirmingDisable] = useState(false);
  const mutation = useSettingsMutation({
    exceptionScope: {
      type: "handler",
      handlerId: "SharepointEnablement.update:failure",
    },
    mutationFn: async (next: boolean) =>
      await invokeAppOnlyWrite("sharepoint.enablement.update", async () =>
        unwrapApiResponse(
          await api.sharepoint.enablement.put({ enabled: next }),
        ),
      ),
    invalidate: sharepointKeys.root(),
    errorToast: { title: t("errors.actionFailed") },
    onSuccess: (_data, next) => {
      stellaToast.add({
        title: t(
          next
            ? "sharepoint.admin.enabledToast"
            : "sharepoint.admin.disabledToast",
        ),
        type: "success",
      });
    },
  });
  // The dialog awaits this and stays open when the write fails.
  const confirmDisable = async () => await mutation.mutateAsync(false);

  return (
    <>
      <SettingsSection title={t("sharepoint.title")}>
        <SettingsRow
          description={t("sharepoint.admin.description")}
          title={
            <Label className="text-sm font-medium" htmlFor={switchId}>
              {t("sharepoint.admin.toggleLabel")}
            </Label>
          }
        >
          <Switch
            checked={enabled}
            disabled={!canEdit || mutation.isPending}
            disabledReason={
              canEdit
                ? t("common.saving")
                : t("settings.organization.desktopAIActions.adminOnly")
            }
            id={switchId}
            onCheckedChange={(next) => {
              if (next) {
                mutation.mutate(true);
              } else {
                setConfirmingDisable(true);
              }
            }}
          />
        </SettingsRow>
        {accessPolicy !== null && (
          <SharepointAccessPolicyRow canEdit={canEdit} policy={accessPolicy} />
        )}
      </SettingsSection>
      <QueryViewFeedback view={access} />
      <DestructiveConfirmDialog
        cancelLabel={t("common.cancel")}
        confirmLabel={t("sharepoint.admin.disableConfirm")}
        confirmation={DISABLE_CONFIRMATION}
        description={t("sharepoint.admin.disableDescription")}
        inputLabel={t("sharepoint.admin.disableInputLabel", {
          confirmation: DISABLE_CONFIRMATION,
        })}
        loading={mutation.isPending}
        onConfirm={confirmDisable}
        onOpenChange={setConfirmingDisable}
        open={confirmingDisable}
        title={t("sharepoint.admin.disableTitle")}
      />
    </>
  );
};

/**
 * Whether members confirm who will be able to read a file they import from
 * SharePoint, or start keeping up to date, when others can open the matter.
 */
const SharepointAccessPolicyRow = ({
  canEdit,
  policy,
}: {
  canEdit: boolean;
  policy: SharepointAccessPolicy;
}) => {
  const t = useTranslations();
  const selectId = useId();
  const queryClient = useQueryClient();
  const mutation = useMutation({
    // Saves reach the server in the order they were chosen.
    scope: { id: "settings:sharepoint-access-policy" },
    // A committed save refreshes the SharePoint settings read through the
    // contract, so the select shows what was stored.
    mutationFn: resourceMutation({
      mutation: "setSharepointAccessPolicy",
      queryClient,
      scope: { type: "organization" },
      // An agent that could turn the confirmation off could skip it.
      mutationFn: async (next: SharepointAccessPolicy) =>
        await invokeAppOnlyWrite("sharepoint.access-policy.update", async () =>
          unwrapApiResponse(
            await api.sharepoint["access-policy"].put({ policy: next }),
          ),
        ),
    }),
    onSuccess: () => {
      stellaToast.add({
        title: t("sharepoint.admin.accessPolicy.updated"),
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
    <SettingsRow
      description={t("sharepoint.admin.accessPolicy.description")}
      title={
        <Label className="text-sm font-medium" htmlFor={selectId}>
          {t("sharepoint.admin.accessPolicy.title")}
        </Label>
      }
    >
      <Select
        disabled={!canEdit || mutation.isPending}
        onValueChange={(next) => {
          if (isSharepointAccessPolicy(next) && next !== policy) {
            mutation.mutate(next);
          }
        }}
        value={policy}
      >
        <SelectTrigger className="w-56" id={selectId}>
          <SelectValue>
            {t(SHAREPOINT_ACCESS_POLICY_LABELS[policy])}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {SHAREPOINT_ACCESS_POLICIES.map((option) => (
            <SelectItem key={option} value={option}>
              {t(SHAREPOINT_ACCESS_POLICY_LABELS[option])}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </SettingsRow>
  );
};
