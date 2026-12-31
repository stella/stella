import { useId, useState } from "react";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { panic, Result, TaggedError } from "better-result";
import { useTranslations } from "use-intl";

import type { Microsoft365Capability } from "@stll/api-contract/microsoft365";
import { SHAREPOINT_SYNC_AVAILABILITY } from "@stll/api-contract/sharepoint";
import type { SharepointAccessPolicy } from "@stll/api-contract/sharepoint-access";
import { SHAREPOINT_ACCESS_POLICIES } from "@stll/api-contract/sharepoint-access";
import { DestructiveConfirmDialog } from "@stll/ui/destructive-confirm-dialog";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";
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
import {
  SHAREPOINT_ACCESS,
  sharepointCapabilitiesOnTurningOn,
  sharepointCapabilitiesWithFileWrite,
  sharepointWriteAllowed,
} from "@/features/sharepoint/sharepoint-access.logic";
import {
  type SharepointAccessView,
  useSharepointAccess,
  useSharepointViewer,
} from "@/features/sharepoint/sharepoint-hooks";
import { sharepointAccessOptions } from "@/features/sharepoint/sharepoint-queries";
import { usePermissions } from "@/hooks/use-permissions";
import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { readQueryResult } from "@/lib/errors/query-result";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { describeUserError, notifyUserError } from "@/lib/errors/user-toast";
import { SETTINGS_SAVE_ORDER } from "@/lib/organization/settings-save-order.logic";
import { useSettingsMutation } from "@/lib/organization/use-settings-mutation";
import { readUnlessOffline } from "@/lib/react-query";
import { resourceMutation } from "@/lib/workspace-realtime";
import { SharepointSectionPending } from "@/routes/_protected.settings/-organization.sharepoint.pending";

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
      fileWriteCapabilities={
        access.items.type === SHAREPOINT_ACCESS.enabled &&
        access.items.sync === SHAREPOINT_SYNC_AVAILABILITY.available
          ? access.items.enabledCapabilities
          : null
      }
    />
  );
};

const SharepointEnablement = ({
  access,
  accessPolicy,
  enabled,
  fileWriteCapabilities,
}: {
  /** Shown when a refetch failed; the switch keeps the last known state. */
  access: SharepointAccessView;
  /** Read only while SharePoint is on; `null` hides the choice. */
  accessPolicy: SharepointAccessPolicy | null;
  enabled: boolean;
  /**
   * What the organization lets members grant, while SharePoint is on where
   * the deployment keeps linked files up to date; `null` hides the choice.
   */
  fileWriteCapabilities: readonly Microsoft365Capability[] | null;
}) => {
  const t = useTranslations();
  const switchId = useId();
  const canEdit = usePermissions({ organizationSettings: ["update"] });
  const [confirmingDisable, setConfirmingDisable] = useState(false);
  const queryClient = useQueryClient();
  const viewer = useSharepointViewer();
  // Whether the deployment keeps files up to date is known only once
  // SharePoint is on, so the gate is read again after the switch.
  const turnOnFileWrite = async () => {
    const current = await readUnlessOffline(
      async () =>
        await queryClient.query(
          sharepointAccessOptions({ ...viewer, staleTime: 0 }),
        ),
    );
    const capabilities = sharepointCapabilitiesOnTurningOn(current);
    if (
      current.type !== SHAREPOINT_ACCESS.enabled ||
      !current.enabledCapabilities.includes("files.read") ||
      capabilities === null
    ) {
      return;
    }
    await invokeAppOnlyWrite("sharepoint.capabilities.update", async () =>
      unwrapApiResponse(
        await api.sharepoint.capabilities.put({
          expectedCapabilities: [...current.enabledCapabilities],
          capabilities: [...capabilities],
        }),
      ),
    );
  };
  const saveEnablement = resourceMutation({
    mutation: "setSharepointEnablement",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (next: boolean) => {
      const stored = await invokeAppOnlyWrite(
        "sharepoint.enablement.update",
        async () =>
          unwrapApiResponse(
            await api.sharepoint.enablement.put({ enabled: next }),
          ),
      );
      // SharePoint is on even when saving files fails to follow it, so that
      // failure is handed back: the stored switch refreshes either way.
      const fileWrite = await Result.tryPromise({
        try: async () => {
          if (next) {
            await turnOnFileWrite();
          }
        },
        catch: (error) =>
          error instanceof Error
            ? error
            : panic("SharePoint write failed without an error", error),
      });
      return { stored, fileWrite };
    },
  });
  const mutation = useSettingsMutation({
    exceptionScope: {
      type: "handler",
      handlerId: "SharepointEnablement.update:failure",
    },
    mutationFn: async (next: boolean) => {
      const { stored, fileWrite } = await saveEnablement(next);
      readQueryResult(fileWrite);
      return stored;
    },
    saveOrder: SETTINGS_SAVE_ORDER.sharepoint,
    onError: (error, next) => {
      // Turning it off asks first, and the dialog shows its failure.
      if (next) {
        notifyUserError(error, t("errors.actionFailed"));
      }
    },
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
  const confirmDisable = async (): Promise<DestructiveConfirmOutcome> => {
    await mutation.mutateAsync(false);
    return "done";
  };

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
        {fileWriteCapabilities !== null && (
          <SharepointFileWriteRow
            canEdit={canEdit}
            enabledCapabilities={fileWriteCapabilities}
          />
        )}
        {accessPolicy !== null && (
          <SharepointAccessPolicyRow canEdit={canEdit} policy={accessPolicy} />
        )}
      </SettingsSection>
      <QueryViewFeedback view={access} />
      <DestructiveConfirmDialog
        cancelLabel={t("common.cancel")}
        confirmLabel={t("common.turnOff")}
        confirmation={DISABLE_CONFIRMATION}
        description={t("sharepoint.admin.disableDescription")}
        describeFailure={(error) =>
          describeUserError(error, t("errors.actionFailed"))
        }
        inputLabel={t("sharepoint.admin.disableInputLabel", {
          confirmation: DISABLE_CONFIRMATION,
        })}
        loading={mutation.isPending}
        onConfirm={confirmDisable}
        onOpenChange={setConfirmingDisable}
        open={confirmingDisable}
        phrase="in-label"
        title={t("sharepoint.admin.disableTitle")}
      />
    </>
  );
};

class SharepointSavingUnavailableError extends TaggedError(
  "SharepointSavingUnavailableError",
)<{ message: string }> {}

/**
 * Whether members may save files to SharePoint and OneDrive: new files, and
 * their edits to files kept up to date. Each member then gives Microsoft the
 * grant once.
 */
const SharepointFileWriteRow = ({
  canEdit,
  enabledCapabilities,
}: {
  canEdit: boolean;
  enabledCapabilities: readonly Microsoft365Capability[];
}) => {
  const t = useTranslations();
  const switchId = useId();
  const queryClient = useQueryClient();
  const viewer = useSharepointViewer();
  const saveCapabilities = resourceMutation({
    mutation: "setSharepointCapabilities",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (fileWrite: boolean) => {
      // The endpoint replaces all capabilities. Preserve changes made in
      // another tab and bind the write to the policy we just read.
      const current = await readUnlessOffline(
        async () =>
          await queryClient.query(
            sharepointAccessOptions({ ...viewer, staleTime: 0 }),
          ),
      );
      if (
        current.type !== SHAREPOINT_ACCESS.enabled ||
        current.sync !== SHAREPOINT_SYNC_AVAILABILITY.available ||
        !current.enabledCapabilities.includes("files.read")
      ) {
        return readQueryResult(
          Result.err(
            new SharepointSavingUnavailableError({
              message: "SharePoint saving is no longer available",
            }),
          ),
        );
      }
      const capabilities = sharepointCapabilitiesWithFileWrite({
        enabledCapabilities: current.enabledCapabilities,
        fileWrite,
      });
      return await invokeAppOnlyWrite(
        "sharepoint.capabilities.update",
        async () =>
          unwrapApiResponse(
            await api.sharepoint.capabilities.put({
              expectedCapabilities: [...current.enabledCapabilities],
              capabilities: [...capabilities],
            }),
          ),
      );
    },
  });
  const mutation = useSettingsMutation({
    exceptionScope: {
      type: "handler",
      handlerId: "SharepointFileWrite.update:failure",
    },
    mutationFn: saveCapabilities,
    saveOrder: SETTINGS_SAVE_ORDER.sharepoint,
    successToast: { title: t("common.saved") },
    errorToast: { title: t("errors.actionFailed") },
  });
  return (
    <SettingsRow
      description={t("sharepoint.admin.fileWrite.description")}
      title={
        <Label className="text-sm font-medium" htmlFor={switchId}>
          {t("sharepoint.admin.fileWrite.title")}
        </Label>
      }
    >
      <Switch
        checked={sharepointWriteAllowed(enabledCapabilities)}
        disabled={!canEdit || mutation.isPending}
        disabledReason={
          canEdit
            ? t("common.saving")
            : t("settings.organization.desktopAIActions.adminOnly")
        }
        id={switchId}
        onCheckedChange={(next) => mutation.mutate(next)}
      />
    </SettingsRow>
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
      control="fill"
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
