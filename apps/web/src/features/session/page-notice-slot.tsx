import { useState } from "react";
import type { ReactElement } from "react";
import { createPortal } from "react-dom";

import { useStore } from "zustand";

import {
  useDialogNoticePlace,
  useDialogNoticeTarget,
} from "@stll/ui/dialog-context";
import { useMountEffect } from "@stll/ui/effects";
import { ScrollArea } from "@stll/ui/scroll-area";

import { offerNoticePlace } from "@/lib/account/held-step";
import { type PageNotice, pageNotices } from "@/lib/account/page-notices";

import { NoticeContent } from "./page-notice-content";

/** Session recovery comes before subscription and update notices. */
export const PageNoticeSlot = ({
  children,
}: {
  children?: ReactElement | undefined;
}) => {
  useMountEffect(offerNoticePlace);
  const { expired, held, sso, step, twoFactor, heldBusy } =
    useStore(pageNotices);
  const notice = expired ?? held ?? sso ?? step ?? twoFactor;
  if (!notice) {
    return children ?? null;
  }
  return (
    <ActiveNotice
      notice={notice}
      held={held === notice}
      busy={notice === held && heldBusy}
    />
  );
};

type ActiveNoticeProps = {
  notice: PageNotice;
  held: boolean;
  busy: boolean;
};

const ActiveNotice = ({ notice, held, busy }: ActiveNoticeProps) => {
  const target = useDialogNoticeTarget();
  const place = useDialogNoticePlace();
  const [chosenIn, setChosenIn] = useState<HTMLElement | null>(null);
  // A question about the chosen action opens above it. The notice would only
  // repeat there what the person has just answered.
  const isAskedAbove = busy && target !== chosenIn;
  const run = (onClick: () => void) => {
    if (held) {
      if (pageNotices.getState().heldBusy) {
        return;
      }
      setChosenIn(target);
      pageNotices.setState({ heldBusy: true });
    }
    onClick();
  };
  return (
    <>
      <ScrollArea
        axis="vertical"
        className="h-auto shrink-0 max-md:max-h-[40dvh]"
      >
        <NoticeContent
          announce={target === null}
          busy={busy}
          notice={notice}
          place="page"
          run={run}
        />
      </ScrollArea>
      {target &&
        !isAskedAbove &&
        createPortal(
          <ScrollArea axis="vertical" className="h-auto max-h-[40dvh] shrink-0">
            <NoticeContent
              announce
              busy={busy}
              notice={notice}
              place={place}
              run={run}
            />
          </ScrollArea>,
          target,
        )}
    </>
  );
};
