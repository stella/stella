import { useTranslations } from "use-intl";

import { ORGANIZATION_AI_CLIENT_ACCESS_MODES } from "@stll/api-contract/ai-client-access";
import type { OrganizationAiClientAccessMode } from "@stll/api-contract/ai-client-access";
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

const isMode = (value: unknown): value is OrganizationAiClientAccessMode =>
  ORGANIZATION_AI_CLIENT_ACCESS_MODES.some((mode) => mode === value);

/**
 * Who may connect AI assistants such as Claude or ChatGPT to the
 * organization's data. Owners and admins see it; while only allowed members
 * may, the members table allows them one by one.
 */
export const AiClientPolicySection = ({
  mode,
}: {
  mode: OrganizationAiClientAccessMode;
}) => {
  const t = useTranslations();
  const ids = settingsRowIds(ROW_ID);
  const policy = useUpdateAiClientPolicy();
  const modes = ORGANIZATION_AI_CLIENT_ACCESS_MODES.map((value) => ({
    value,
    label: t(MODE_LABELS[value]),
  }));

  return (
    <SettingsSection title={t("organization.members.aiClients")}>
      <SettingsRow
        description={t("settings.organization.aiClientsPolicyDescription")}
        footer={
          mode === "allowed_members" ? (
            <p className="text-muted-foreground text-xs text-pretty">
              {t("settings.organization.aiClientsAllowedMembersHint")}
            </p>
          ) : undefined
        }
        id={ROW_ID}
        title={t("settings.organization.aiClientsPolicy")}
      >
        <Select
          disabled={policy.isPending}
          items={modes}
          onValueChange={(value) => {
            if (!isMode(value) || value === mode) {
              return;
            }
            policy.mutate(value, {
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
          }}
          value={mode}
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
    </SettingsSection>
  );
};
