import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { COMPOSER_CONTROL_BUTTON_SIZE } from "@stll/ui/composer";
import { ArrowUpIcon } from "@stll/ui/icons";

type ChatComposerSendWhileWorkingButtonProps = {
  /** A turn runs, so the primary button stops it instead of sending. */
  isGenerating: boolean;
  /** The draft holds nothing to send. */
  isBlank: boolean;
  canSend: boolean;
  sendDisabledReason: string | undefined;
  /**
   * This draft, sent plainly now, goes to the running turn; else it waits
   * for the turn's end (a turn that takes no message, files, anonymized).
   */
  steers: boolean;
  /** The surface's plain send, as Enter reaches it. */
  onSend: () => void;
};

/**
 * The send a pointer or a thumb reaches while a turn runs and the primary
 * button stops it. It is the plain send Enter does: it steers the turn when
 * the turn takes the draft, else the draft waits for the turn's end, and its
 * name says which. Shown only while there is a draft, so a bar waiting on an
 * answer keeps its room.
 */
export const ChatComposerSendWhileWorkingButton = ({
  isGenerating,
  isBlank,
  canSend,
  sendDisabledReason,
  steers,
  onSend,
}: ChatComposerSendWhileWorkingButtonProps) => {
  const t = useTranslations();
  if (!isGenerating || isBlank) {
    return null;
  }
  return (
    <Button
      aria-label={steers ? t("chat.steerPrompt") : t("chat.queuePrompt")}
      disabled={!canSend}
      disabledReason={sendDisabledReason}
      enterSends
      onClick={onSend}
      size={COMPOSER_CONTROL_BUTTON_SIZE}
      tooltip={false}
      type="button"
      variant="ghost"
    >
      <ArrowUpIcon aria-hidden="true" className="size-3.5" />
    </Button>
  );
};
