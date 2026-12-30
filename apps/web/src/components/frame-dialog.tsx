import { createContext, use, useRef, useState } from "react";
import type { FunctionComponent, ReactNode } from "react";
import { createPortal } from "react-dom";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { useLayoutSyncEffect } from "@stll/ui/effects";
import { XIcon } from "@stll/ui/icons";
import { cn } from "@stll/ui/utils";

import { FramePart } from "@/components/frame-part";
import type { TranslationKey } from "@/i18n/types";
import { TOOLBAR_ROW_MIN_HEIGHT } from "@/lib/consts";
import { captureDialogReturnFocus } from "@/lib/workspaces/dialog-return-focus";

/** The frame puts this target after the header and its existing notices. */
export const FrameNoticeTarget = createContext<HTMLElement | null>(null);

type Dismiss = {
  close: () => void;
  finalFocus?: (() => HTMLElement | null | false) | undefined;
};

const DialogNotice = ({
  children,
  dismiss,
}: {
  children: ReactNode;
  dismiss: Dismiss;
}) => {
  const target = use(FrameNoticeTarget);
  const t = useTranslations("common");
  const bar = (
    <div
      className={cn(
        TOOLBAR_ROW_MIN_HEIGHT,
        "bg-background flex w-full items-start border-b pe-3",
      )}
    >
      <div className="min-w-0 flex-1">{children}</div>
      <Button
        aria-label={t("close")}
        className="mt-2 sm:mt-2.5"
        onClick={() => {
          dismiss.close();
          queueMicrotask(() => {
            const opener = dismiss.finalFocus?.();
            if (opener !== false && opener?.isConnected) {
              opener.focus({ preventScroll: true });
            }
          });
        }}
        size="icon-sm"
        variant="ghost"
      >
        <XIcon />
      </Button>
    </div>
  );
  return target ? createPortal(bar, target) : bar;
};

type DialogRequest = Dismiss & { partLabel?: TranslationKey };
type ControlledDialog = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  finalFocus?: Dismiss["finalFocus"];
};

export const controlledDialog =
  (partLabel: TranslationKey) => (props: ControlledDialog) =>
    props.open
      ? {
          partLabel,
          close: () => props.onOpenChange(false),
          finalFocus: props.finalFocus,
        }
      : null;

export const frameDialog = <P extends object>(
  load: () => Promise<{ default: FunctionComponent<P> }>,
  request: (props: P) => DialogRequest | null,
) => {
  const Dialog = (props: P) => {
    const [dismissed, setDismissed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const current = request(props);
    const opener = useRef<HTMLElement | null>(null);
    const open = current !== null;
    useLayoutSyncEffect(() => {
      if (open) {
        opener.current = captureDialogReturnFocus().current;
      }
    }, [open]);
    // Loaded dialogs stay mounted for their exit transition. Only a dismissed
    // failure retires the rejected lazy type before the next request.
    if (dismissed && !current) {
      return null;
    }
    return (
      <FramePart
        key={attempt}
        load={async () => {
          const loaded = await load();
          setDismissed(false);
          return loaded;
        }}
        props={props}
        place={
          current
            ? {
                partLabel: current.partLabel,
                bar: true,
                wrap: (notice) => (
                  <DialogNotice
                    dismiss={{
                      ...current,
                      finalFocus: () =>
                        current.finalFocus?.() ?? opener.current,
                      close: () => {
                        current.close();
                        setDismissed(true);
                        setAttempt((number) => number + 1);
                      },
                    }}
                  >
                    {notice}
                  </DialogNotice>
                ),
              }
            : "quiet"
        }
      />
    );
  };
  return Dialog;
};
