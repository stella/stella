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
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import {
  SettingsRow,
  settingsRowIds,
  SettingsSection,
} from "@stll/ui/settings";
import { stellaToast } from "@stll/ui/toast";

import type { TranslationKey } from "@/i18n/types";
import { useUpdateAiClientPolicy } from "@/lib/organization/ai-client-access";

const ROW_ID = "ai-client-policy";

const MODE_LABELS = {
  all_members: "settings.organization.aiClientsAllMembers",
  allowed_members: "settings.organization.aiClientsAllowedMembers",
} as const satisfies Record<OrganizationAiClientAccessMode, TranslationKey>;

const MODE_HINTS = {
  all_members: "settings.organization.aiClientsAllMembersHint",
  allowed_members: "settings.organization.aiClientsAllowedMembersHint",
} as const satisfies Record<OrganizationAiClientAccessMode, TranslationKey>;

const COMPACT_MODE_HINTS = {
  all_members: "settings.organization.aiClientsAllMembersMenuHint",
  allowed_members: "settings.organization.aiClientsAllowedMembersMenuHint",
} as const satisfies Record<OrganizationAiClientAccessMode, TranslationKey>;

const isMode = (value: unknown): value is OrganizationAiClientAccessMode =>
  ORGANIZATION_AI_CLIENT_ACCESS_MODES.some((mode) => mode === value);

/**
 * Who may connect AI assistants (Claude, ChatGPT, Claude Code, Codex, the
 * stella CLI and API keys) to the organization's data; stella's own apps
 * are not affected. Owners and admins see it. The members table allows
 * members one by one in either mode, so an admin can allow members before
 * limiting access; limiting it first asks, naming how many members lose
 * their connections.
 */
export const AiClientPolicySection = ({
  settings,
  compact,
}: {
  compact: boolean;
  settings: {
    mode: OrganizationAiClientAccessMode;
    membersToDisconnect: number;
  };
}) => {
  const t = useTranslations();
  const ids = settingsRowIds(ROW_ID);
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
    <SettingsSection title={t("organization.members.aiClients")}>
      <SettingsRow
        control="fill"
        description={t("settings.organization.aiClientsPolicyDescription")}
        footer={
          <p className="text-muted-foreground text-xs text-pretty">
            {t((compact ? COMPACT_MODE_HINTS : MODE_HINTS)[settings.mode])}
          </p>
        }
        id={ROW_ID}
        title={t("settings.organization.aiClientsPolicy")}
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
          <SelectTrigger
            aria-describedby={ids.description}
            aria-labelledby={ids.label}
            className="w-56"
          >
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
            <AlertDialogClose render={<Button variant="ghost" />}>
              {t("settings.organization.aiClientsLimitGoBack")}
            </AlertDialogClose>
            <AlertDialogClose
              render={
                <Button
                  onClick={() => applyMode("allowed_members")}
                  variant={
                    settings.membersToDisconnect > 0 ? "destructive" : "default"
                  }
                />
              }
            >
              {t("settings.organization.aiClientsLimitConfirm")}
            </AlertDialogClose>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </SettingsSection>
  );
};
