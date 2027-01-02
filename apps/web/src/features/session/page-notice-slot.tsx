import { useState } from "react";
import type { ReactElement } from "react";
import { createPortal } from "react-dom";

import { useStore } from "zustand";

import {
  useDialogNoticePlace,
  useDialogNoticeTarget,
} from "@stll/ui/dialog-context";
import { useMountEffect } from "@stll/ui/effects";
import { Loader } from "@stll/ui/loader";
import { ScrollArea } from "@stll/ui/scroll-area";

import { useHydrated } from "@/hooks/use-hydrated";
import {
  offerNoticePlace,
  type PageNotice,
  pageNotices,
} from "@/lib/account/page-notices";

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
  // A slow check keeps the previous page interactive. Only a step that
  // needs an answer takes the banner slot and moves the page content.
  const waiting =
    step && !step.action && step.description === undefined ? step : null;
  const notice = expired ?? held ?? sso ?? (waiting ? null : step) ?? twoFactor;
  return (
    <>
      {notice ? (
        <ActiveNotice
          notice={notice}
          held={held === notice}
          busy={notice === held && heldBusy}
        />
      ) : (
        children
      )}
      <StepProgress title={waiting?.title} />
    </>
  );
};

const StepProgress = ({ title }: { title: string | undefined }) => {
  const target = useDialogNoticeTarget();
  const hydrated = useHydrated();
  if (!hydrated) {
    return null;
  }
  return createPortal(
    <div
      aria-live="polite"
      role={title ? "status" : undefined}
      className="pointer-events-none fixed inset-x-0 top-2 z-50 mx-auto w-fit"
      style={
        target ? undefined : { top: "calc(var(--safe-area-top, 0px) + 0.5rem)" }
      }
    >
      {title && (
        <div className="bg-popover text-popover-foreground flex items-center gap-2 rounded-full border px-3 py-1.5 text-sm shadow-sm">
          <Loader variant="decorative" size="sm" />
          {title}
        </div>
      )}
    </div>,
    target ?? document.body,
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
