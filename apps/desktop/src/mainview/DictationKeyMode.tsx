import { useTranslations } from "use-intl";

import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { SettingsRow, settingsRowIds } from "@stll/ui/settings";

import { isKeyMode } from "../shared/hold-key";
import type { KeyMode, LockGestures } from "../shared/hold-key";
import { DictationDetail } from "./DictationDetail";

/** Whether a press of the key twice, or held with Space, keeps a dictation
 *  going without holding the key. */
export const DictationKeyModeRow = ({
  keyMode,
  keyModes,
  lockGestures,
  onChange,
  shortcut,
}: {
  keyMode: KeyMode;
  keyModes: readonly KeyMode[];
  lockGestures: LockGestures;
  onChange: (keyMode: KeyMode) => void;
  /** The hold key as the page names it. */
  shortcut: string;
}) => {
  const t = useTranslations("dictation.keyMode");
  const ids = settingsRowIds("dictation-key-mode");
  const label = (value: KeyMode) => t(`choices.${value}`);
  return (
    <SettingsRow
      title={
        <DictationDetail
          title={t("title")}
          detail={
            lockGestures === "doubleTapOrSpace"
              ? t("descriptionSpace", { shortcut })
              : t("description", { shortcut })
          }
        />
      }
      id="dictation-key-mode"
    >
      <Select
        onValueChange={(value) => {
          if (isKeyMode(value) && value !== keyMode) {
            onChange(value);
          }
        }}
        value={keyMode}
      >
        <SelectTrigger aria-labelledby={ids.label} className="w-44">
          <SelectValue>
            {(value: unknown) => (isKeyMode(value) ? label(value) : null)}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup>
          {keyModes.map((value) => (
            <SelectItem key={value} value={value}>
              {label(value)}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </SettingsRow>
  );
};
