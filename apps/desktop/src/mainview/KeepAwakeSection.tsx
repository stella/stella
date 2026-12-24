import { invoke } from "@tauri-apps/api/core";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  SettingsRow,
  settingsRowIds,
  SettingsSection,
} from "@stll/ui/settings";
import { Switch } from "@stll/ui/switch";

import { useSettingChanges } from "../shared/use-setting-changes";
import { useNativeStatus } from "./AgentSubscriptionsSection";

/**
 * Whether this computer stays awake while agents work on it. It renders
 * nothing unless the local agents feature is on: the read command refuses
 * otherwise.
 */
export const KeepAwakeSection = () => {
  const [stored, refresh] = useNativeStatus({
    read: readSettings,
    event: RUNNER_STATE_EVENT,
    isStatus: isKeepAwakeSettings,
  });
  if (stored === null) {
    return null;
  }
  return <KeepAwakeRows refresh={refresh} stored={stored} />;
};

const KeepAwakeRows = ({
  refresh,
  stored,
}: {
  refresh: () => void;
  stored: KeepAwakeSettings;
}) => {
  const t = useTranslations("keepAwake");
  const {
    change,
    failed,
    values: settings,
  } = useSettingChanges<KeepAwakeSettings, keyof KeepAwakeSettings>(stored, {
    queueOf: () => "keep-awake",
  });

  // Each save writes both choices, as shown when it is sent, so the two
  // switches share one queue: a write never lands after a newer one.
  const save = async (shown: KeepAwakeSettings) => {
    const result = await Result.tryPromise(async () =>
      invoke("keep_awake_set_settings", { settings: shown }),
    );
    refresh();
    return Result.isOk(result);
  };

  const enabledIds = settingsRowIds("keep-awake");
  const batteryIds = settingsRowIds("keep-awake-on-battery");
  return (
    <SettingsSection title={t("title")}>
      <SettingsRow
        description={t("description")}
        footer={
          failed === null ? null : (
            <p className="text-destructive-foreground text-xs" role="alert">
              {t("errorSave")}
            </p>
          )
        }
        id="keep-awake"
        title={t("enabled")}
      >
        <Switch
          aria-describedby={enabledIds.description}
          aria-labelledby={enabledIds.label}
          checked={settings.enabled}
          id="keep-awake"
          onCheckedChange={(enabled) => {
            change("enabled", (shown) => ({ ...shown, enabled }), save);
          }}
        />
      </SettingsRow>
      <SettingsRow
        depth="nested"
        description={t("onBatteryDescription")}
        disabled={!settings.enabled}
        id="keep-awake-on-battery"
        title={t("onBattery")}
      >
        <Switch
          aria-describedby={batteryIds.description}
          aria-labelledby={batteryIds.label}
          checked={settings.onBattery}
          disabled={!settings.enabled}
          id="keep-awake-on-battery"
          onCheckedChange={(onBattery) => {
            change("onBattery", (shown) => ({ ...shown, onBattery }), save);
          }}
        />
      </SettingsRow>
    </SettingsSection>
  );
};

/** Sent whenever the runner starts or stops, as the local agents feature
 *  turns on or off (`desktop_runner::STATE_EVENT`). */
const RUNNER_STATE_EVENT = "desktop-runner-state-changed";

/** The native side's settings (`keep_awake::KeepAwakeSettings`). */
export type KeepAwakeSettings = {
  enabled: boolean;
  onBattery: boolean;
};

const isKeepAwakeSettings = (value: unknown): value is KeepAwakeSettings =>
  typeof value === "object" &&
  value !== null &&
  "enabled" in value &&
  typeof value.enabled === "boolean" &&
  "onBattery" in value &&
  typeof value.onBattery === "boolean";

const readSettings = async () => invoke<unknown>("keep_awake_get_settings");
