import { lazy, Suspense, useRef, useState } from "react";

import { useTranslations } from "use-intl";

import { MegaphoneIcon } from "@stll/ui/icons";
import { containedEventHandler } from "@stll/ui/use-contained-handler";

import type { FeedbackChannel } from "@/components/feedback-dialog.logic";
import { SidebarMenuButton, SidebarMenuItem } from "@/components/sidebar";
import { useAnalytics } from "@/lib/analytics/provider";

// Lazy so the form stack stays out of the shell bundle until someone reports
// something.
const FeedbackDialog = lazy(async () => {
  const module = await import("@/components/feedback-dialog");
  return { default: module.FeedbackDialog };
});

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
  const trigger = useRef<HTMLButtonElement>(null);
  // `idle` until first opened, so the chunk is never fetched for a session
  // that files nothing; `closed` keeps it mounted for the exit transition.
  const [dialogState, setDialogState] = useState<DialogState>(
    DIALOG_STATES.idle,
  );

  const open = dialogState === DIALOG_STATES.open;
  const item = channel !== null && (
    <SidebarMenuItem>
      <SidebarMenuButton
        ref={trigger}
        onClick={containedEventHandler(() => {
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
    <Suspense fallback={null}>
      <FeedbackDialog
        channel={channel}
        // Rotation can replace both the menu item and the button that opened the sheet.
        finalFocus={() =>
          trigger.current ??
          document.querySelector<HTMLElement>('[data-sidebar="trigger"]')
        }
        onOpenChange={(nextOpen) =>
          setDialogState(nextOpen ? DIALOG_STATES.open : DIALOG_STATES.closed)
        }
        open={open}
        source="sidebar"
      />
    </Suspense>
  );
  return { item, dialog, open };
};
