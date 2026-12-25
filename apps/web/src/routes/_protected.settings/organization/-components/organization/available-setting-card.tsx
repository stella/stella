import { useId } from "react";

import { useTranslations } from "use-intl";

import { Label } from "@stll/ui/label";
import { Switch } from "@stll/ui/switch";

import {
  AvailableSettingFrame,
  type LAW_SUGGESTIONS_COPY,
  type VERIFICATION_DECISION_MODEL_COPY,
} from "@/routes/_protected.settings/organization/-components/organization/available-setting-card.pending";

import { availableSettingSwitch } from "./available-setting.logic";
import type { AvailableSettingDisabledBy } from "./available-setting.logic";

type AvailableSettingControlProps = {
  copy: typeof LAW_SUGGESTIONS_COPY | typeof VERIFICATION_DECISION_MODEL_COPY;
  setting: { enabled: boolean; available: boolean };
  canEdit: boolean;
  pending: boolean;
  onChange: (enabled: boolean) => void;
};

/** The switch with its title, description and why it cannot be turned on. */
export const AvailableSettingControl = ({
  copy,
  setting,
  canEdit,
  pending,
  onChange,
}: AvailableSettingControlProps) => {
  const t = useTranslations();
  const switchId = useId();
  const view = availableSettingSwitch({ setting, canEdit, pending });
  const disabledReasonKeys = {
    permission: "settings.organization.desktopAIActions.adminOnly",
    saving: "common.saving",
    unavailable: copy.unavailable,
  } as const satisfies Record<AvailableSettingDisabledBy, string>;
  return (
    <AvailableSettingFrame
      control={
        <Switch
          id={switchId}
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
      description={t(copy.description)}
      label={
        <Label className="text-sm font-medium" htmlFor={switchId}>
          {t(copy.title)}
        </Label>
      }
      notice={
        view.unavailable ? (
          <p className="text-muted-foreground text-2xs text-pretty">
            {t(copy.unavailable)}
          </p>
        ) : undefined
      }
    />
  );
};
