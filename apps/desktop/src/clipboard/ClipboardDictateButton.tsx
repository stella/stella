import { useId } from "react";

import { useLocale, useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { DictateIcon } from "@stll/ui/icons";
import { cn } from "@stll/ui/utils";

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
  /** Something else in the bar needs the room: on a narrow window the button
   *  gives way to it. */
  crowded: boolean;
  dictationKey: DictationKey;
  onDictate: () => void;
};

/** Starts a dictation in the app under the window, and shows the key that
 *  does it without the window. */
export const ClipboardDictateButton = ({
  crowded,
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
  const hintId = useId();
  const keyLabel = formatHoldKey(options);
  return (
    <Button
      aria-describedby={hintId}
      aria-label={t("tray.dictationStart")}
      className={cn(
        "h-8 shrink-0 gap-1.5 rounded-full px-2",
        crowded && "max-xl:hidden",
      )}
      data-clipboard-dictate=""
      onClick={onDictate}
      tooltip={renderKeyPlaceholder(
        t("tray.dictationHint", { key: KEY_SENTINEL }),
        keyLabel,
      )}
      variant="ghost"
    >
      <DictateIcon aria-hidden="true" className="size-4" />
      <Keycaps caps={holdKeyCaps(options)} />
      <span className="sr-only" id={hintId}>
        {t("tray.dictationHint", { key: keyLabel })}
      </span>
    </Button>
  );
};
