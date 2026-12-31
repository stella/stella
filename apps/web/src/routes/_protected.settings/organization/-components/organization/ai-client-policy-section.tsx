import { useState } from "react";

import { useTranslations } from "use-intl";

import { ORGANIZATION_AI_CLIENT_ACCESS_MODES } from "@stll/api-contract/ai-client-access";
import type { OrganizationAiClientAccessMode } from "@stll/api-contract/ai-client-access";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "@stll/ui/alert-dialog";
import { Button } from "@stll/ui/button";
import { FaceLabelPending } from "@stll/ui/control-face";
import { DecisionBar } from "@stll/ui/decision-bar";
import { DottedDetail } from "@stll/ui/dotted-detail";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { SettingsRow, settingsRowIds } from "@stll/ui/settings";
import { stellaToast } from "@stll/ui/toast";

import { LoadingAnnouncement } from "@/components/query-view-feedback";
import type { TranslationKey } from "@/i18n/types";
import { useUpdateAiClientPolicy } from "@/lib/organization/ai-client-access";

const ROW_ID = "ai-client-policy";

const MODE_LABELS = {
  all_members: "settings.organization.aiClientsAllMembers",
  allowed_members: "settings.organization.aiClientsAllowedMembers",
} as const satisfies Record<OrganizationAiClientAccessMode, TranslationKey>;

const isMode = (value: unknown): value is OrganizationAiClientAccessMode =>
  ORGANIZATION_AI_CLIENT_ACCESS_MODES.some((mode) => mode === value);

/** The setting's row before its value: the groups below keep their place. */
export const AiClientPolicyPlaceholder = () => {
  const t = useTranslations();
  return (
    <>
      <LoadingAnnouncement />
      <ul aria-hidden="true" className="-ms-3">
        <SettingsRow
          control="value"
          title={t("settings.organization.aiClientsPolicy")}
        >
          <FaceLabelPending className="w-28" />
        </SettingsRow>
      </ul>
    </>
  );
};

/**
 * Who may connect AI assistants (Claude, ChatGPT, Claude Code, Codex, the
 * stella CLI and API keys) to the organization's data; stella's own apps
 * are not affected. Owners and admins see it. The member list allows
 * members one by one in either mode, so an admin can allow members before
 * limiting access; limiting it first asks, naming how many members lose
 * their connections.
 */
export const AiClientPolicySection = ({
  settings,
}: {
  settings: {
    mode: OrganizationAiClientAccessMode;
    membersToDisconnect: number;
  };
}) => {
  const t = useTranslations();
  const ids = settingsRowIds(ROW_ID);
  const policyHelp = t("settings.organization.aiClientsPolicyDescription");
  const policy = useUpdateAiClientPolicy();
  const [confirmingLimit, setConfirmingLimit] = useState(false);
  const modes = ORGANIZATION_AI_CLIENT_ACCESS_MODES.map((value) => ({
    value,
    label: t(MODE_LABELS[value]),
  }));

  const applyMode = (mode: OrganizationAiClientAccessMode) => {
    policy.mutate(mode, {
      onSuccess: ({ disconnectedConnections }) => {
        if (disconnectedConnections > 0) {
          stellaToast.add({
            title: t("settings.organization.aiClientsDisconnected", {
              count: disconnectedConnections,
            }),
            type: "success",
          });
        }
      },
    });
  };

  return (
    <>
      <ul className="-ms-3">
        <SettingsRow
          control="value"
          id={ROW_ID}
          title={
            <DottedDetail
              title={t("settings.organization.aiClientsPolicy")}
              detail={policyHelp}
            >
              {t("settings.organization.aiClientsPolicy")}
            </DottedDetail>
          }
        >
          <Select
            disabled={policy.isPending}
            items={modes}
            onValueChange={(value) => {
              if (!isMode(value) || value === settings.mode) {
                return;
              }
              if (value === "allowed_members") {
                setConfirmingLimit(true);
                return;
              }
              applyMode(value);
            }}
            value={settings.mode}
          >
            <SelectTrigger aria-labelledby={ids.label} variant="row">
              <SelectValue />
            </SelectTrigger>
            <SelectPopup>
              {modes.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </SettingsRow>
      </ul>
      <AlertDialog onOpenChange={setConfirmingLimit} open={confirmingLimit}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("settings.organization.aiClientsLimitTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("settings.organization.aiClientsLimitDescription", {
                count: settings.membersToDisconnect,
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <DecisionBar
              footer
              cancel={
                <AlertDialogClose render={<Button variant="outline" />}>
                  {t("settings.organization.aiClientsLimitGoBack")}
                </AlertDialogClose>
              }
              main={
                <AlertDialogClose
                  render={
                    <Button
                      onClick={() => applyMode("allowed_members")}
                      variant={
                        settings.membersToDisconnect > 0
                          ? "destructive"
                          : "default"
                      }
                    />
                  }
                >
                  {t("settings.organization.aiClientsLimitConfirm")}
                </AlertDialogClose>
              }
            />
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
};
