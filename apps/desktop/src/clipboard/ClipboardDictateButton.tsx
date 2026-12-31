import { useLocale, useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DictateIcon } from "@stll/ui/icons";

import {
  KEY_SENTINEL,
  renderKeyPlaceholder,
} from "../dictation/DictationKeycap";
import { formatHoldKey, holdKeyCaps } from "../shared/hold-key";
import { Keycaps } from "../shared/Keycaps";
import {
  DESKTOP_PLATFORM,
  useKeyboardLayout,
} from "../shared/use-clipboard-shortcut";
import type { DictationKey } from "../shared/use-dictation-availability";

type ClipboardDictateButtonProps = {
  dictationKey: DictationKey;
  onDictate: () => void;
};

/** Starts a dictation in the app under the window, and shows the key that
 *  does it without the window. */
export const ClipboardDictateButton = ({
  dictationKey,
  onDictate,
}: ClipboardDictateButtonProps) => {
  const t = useTranslations();
  const layout = useKeyboardLayout();
  const options = {
    ...dictationKey,
    layout,
    locale: useLocale(),
    platform: DESKTOP_PLATFORM,
    right: (key: string) => t("dictation.holdKey.right", { key }),
  };
  return (
    <Button
      aria-label={t("tray.dictationStart")}
      className="h-8 shrink-0 gap-1.5 rounded-full px-2"
      data-clipboard-dictate=""
      onClick={onDictate}
      tooltip={renderKeyPlaceholder(
        t("tray.dictationHint", { key: KEY_SENTINEL }),
        formatHoldKey(options),
      )}
      variant="ghost"
    >
      <DictateIcon aria-hidden="true" className="size-4" />
      <Keycaps caps={holdKeyCaps(options)} />
    </Button>
  );
};
