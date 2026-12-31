import { useTranslations } from "use-intl";

import { MAX_NEW_LAW_SUGGESTIONS_PER_DAY } from "@stll/api-contract/organization-ai-config";
import { DottedDetail } from "@stll/ui/dotted-detail";
import { settingsRowIds } from "@stll/ui/settings";
import { Switch } from "@stll/ui/switch";

import {
  AvailableSettingFrame,
  type LAW_SUGGESTIONS_COPY,
  type VERIFICATION_DECISION_MODEL_COPY,
} from "@/routes/_protected.settings/organization/-components/organization/available-setting-card.pending";

import { AIFirmRule, useRuleValue } from "./ai-firm-rule";
import {
  availableSettingSwitch,
  offersAvailableSetting,
} from "./available-setting.logic";
import type { AvailableSettingDisabledBy } from "./available-setting.logic";

type AvailableSettingControlProps = {
  copy: typeof LAW_SUGGESTIONS_COPY | typeof VERIFICATION_DECISION_MODEL_COPY;
  setting: { enabled: boolean; available: boolean };
  canEdit: boolean;
  pending: boolean;
  /** A line of the setting's own, shown while it has what it needs. */
  notice?: string | undefined;
  onChange: (enabled: boolean) => void;
};

/** The switch with its title, quiet line and why it cannot be turned on. */
export const AvailableSettingControl = ({
  copy,
  setting,
  canEdit,
  pending,
  notice,
  onChange,
}: AvailableSettingControlProps) => {
  const t = useTranslations();
  const value = useRuleValue();
  const ids = settingsRowIds(copy.id);
  if (copy.whileUnavailable === "leftOut" && !offersAvailableSetting(setting)) {
    return null;
  }
  const view = availableSettingSwitch({ setting, canEdit, pending });
  const line = view.unavailable ? t(copy.unavailable) : notice;
  const disabledReasonKeys = {
    permission: "settings.organization.desktopAIActions.adminOnly",
    saving: "common.saving",
    unavailable: copy.unavailable,
  } as const satisfies Record<AvailableSettingDisabledBy, string>;
  const reason =
    line === undefined ? undefined : (
      <p className="text-muted-foreground text-xs text-pretty">{line}</p>
    );
  const showWhileClosed =
    copy.section === null && view.checked && reason !== undefined;
  const row = (
    <AvailableSettingFrame
      detail={
        copy.section !== null ? (
          <span className="ms-1">
            <DottedDetail
              title={t(copy.title)}
              detail={t(
                "settings.organization.verificationDecisionModel.description",
              )}
            >
              {t("common.details")}
            </DottedDetail>
          </span>
        ) : undefined
      }
      control={
        <Switch
          aria-describedby={ids.description}
          aria-labelledby={ids.label}
          id={ids.control}
          checked={view.checked}
          disabled={view.disabledBy !== null}
          disabledReason={
            view.disabledBy === null
              ? undefined
              : t(disabledReasonKeys[view.disabledBy])
          }
          onCheckedChange={onChange}
        />
      }
      id={copy.id}
      notice={showWhileClosed ? undefined : reason}
      titleInTrigger={copy.section === null}
      section={copy.section}
      summary={copy.summary}
      title={copy.title}
    />
  );
  if (copy.section !== null) {
    return row;
  }
  return (
    <AIFirmRule
      title={t(copy.title)}
      detail={t("settings.organization.lawSuggestions.description", {
        limit: MAX_NEW_LAW_SUGGESTIONS_PER_DAY,
      })}
      status={value(view.checked)}
      notice={
        showWhileClosed ? <div className="px-4 pb-3">{reason}</div> : undefined
      }
    >
      <ul>{row}</ul>
    </AIFirmRule>
  );
};
