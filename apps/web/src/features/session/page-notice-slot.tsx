import type { ReactElement } from "react";
import { createPortal } from "react-dom";

import { useStore } from "zustand";

import { useDialogNoticeTarget } from "@stll/ui/dialog-context";
import { ScrollArea } from "@stll/ui/scroll-area";
import { TruncatedTextFace } from "@stll/ui/truncated-text-face";
import { cn } from "@stll/ui/utils";

import { type PageNotice, pageNotices } from "@/lib/account/page-notices";

import { NoticeContent } from "./page-notice-content";

/** Session recovery comes before subscription and update notices. */
export const PageNoticeSlot = ({
  children,
  Text = TruncatedTextFace,
}: {
  children?: ReactElement | undefined;
  Text?: typeof TruncatedTextFace;
}) => {
  const { expired, held, sso, twoFactor, heldBusy } = useStore(pageNotices);
  const notice = expired ?? held ?? sso ?? twoFactor;
  if (!notice) {
    return children ?? null;
  }
  return (
    <ActiveNotice
      notice={notice}
      held={held === notice}
      busy={notice === held && heldBusy}
      Text={Text}
    />
  );
};
const ActiveNotice = ({
  notice,
  held,
  busy,
  Text,
}: {
  notice: PageNotice;
  held: boolean;
  busy: boolean;
  Text: typeof TruncatedTextFace;
}) => {
  const target = useDialogNoticeTarget();
  const run = (onClick: () => void) => {
    if (held) {
      if (pageNotices.getState().heldBusy) {
        return;
      }
      pageNotices.setState({ heldBusy: true });
    }
    onClick();
  };
  const row = (modal: boolean) => {
    const props = { notice, busy, run, modal, announce: modal || !target };
    return (
      <ScrollArea
        axis="vertical"
        className={cn(
          "h-auto shrink-0 max-md:max-h-[40dvh]",
          modal && "max-h-[40dvh]",
        )}
      >
        <NoticeContent {...props} Text={Text} />
      </ScrollArea>
    );
  };
  return (
    <>
      {row(false)}
      {target && createPortal(row(true), target)}
    </>
  );
};
