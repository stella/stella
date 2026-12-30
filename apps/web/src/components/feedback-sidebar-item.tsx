import { useState } from "react";

import { useTranslations } from "use-intl";

import { MegaphoneIcon } from "@stll/ui/icons";
import { containedEventHandler } from "@stll/ui/use-contained-handler";

import type { FeedbackChannel } from "@/components/feedback-dialog.logic";
import { framePart } from "@/components/frame-part";
import {
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebarDialogFocus,
} from "@/components/sidebar";
import { getTranslator } from "@/i18n/i18n-store";
import { useAnalytics } from "@/lib/analytics/provider";

// Lazy so the form stack stays out of the shell bundle until someone reports
// something.
const FeedbackDialog = framePart(
  async () => {
    const module = await import("@/components/feedback-dialog");
    return { default: module.FeedbackDialog };
  },
  ({ open }) => (open ? getTranslator()("feedback.trigger") : null),
);

const DIALOG_STATES = {
  idle: "idle",
  open: "open",
  closed: "closed",
} as const;

type DialogState = (typeof DIALOG_STATES)[keyof typeof DIALOG_STATES];

/** The public sidebar owns the form even while its menu is closed. */
export const useSidebarFeedback = (channel: FeedbackChannel | null) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const {
    trigger: feedbackTrigger,
    finalFocus: feedbackFinalFocus,
    popupRef: feedbackPopup,
    rememberItem: feedbackRememberItem,
  } = useSidebarDialogFocus();
  // `idle` until first opened, so the chunk is never fetched for a session
  // that files nothing; `closed` keeps it mounted for the exit transition.
  const [dialogState, setDialogState] = useState<DialogState>(
    DIALOG_STATES.idle,
  );

  const open = dialogState === DIALOG_STATES.open;
  const item = channel !== null && (
    <SidebarMenuItem>
      <SidebarMenuButton
        ref={feedbackTrigger}
        onClick={containedEventHandler(() => {
          feedbackRememberItem();
          analytics.captureFeedbackDialogOpened({ source: "sidebar" });
          setDialogState(DIALOG_STATES.open);
        })}
        size="sm"
        tooltip={t("feedback.trigger")}
      >
        <MegaphoneIcon className="size-4" />
        <span>{t("feedback.trigger")}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
  const dialog = channel !== null && dialogState !== DIALOG_STATES.idle && (
    <FeedbackDialog
      channel={channel}
      finalFocus={feedbackFinalFocus}
      popupRef={feedbackPopup}
      onOpenChange={(nextOpen) =>
        setDialogState(nextOpen ? DIALOG_STATES.open : DIALOG_STATES.closed)
      }
      open={open}
      source="sidebar"
    />
  );
  return { item, dialog, open };
};
