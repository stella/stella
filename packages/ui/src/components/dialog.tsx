"use client";

import { createContext, useContext, useRef, useState } from "react";
import type * as React from "react";

import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";

import { XIcon } from "../icons";
import { dialogViewportRef } from "../lib/dialog-viewport";
import {
  NOTICE_ROOM_BOTTOM_SHEET_CLASS_NAME,
  NOTICE_ROOM_CENTERED_CLASS_NAME,
  NOTICE_ROOM_FULLSCREEN_CLASS_NAME,
  NOTICE_ROOM_FULLSCREEN_POPUP_CLASS_NAME,
} from "../lib/notice-room";
import {
  OVERLAY_LAYER_CLASS_NAMES,
  type OverlayLayer,
} from "../lib/overlay-layer";
import {
  DIALOG_MOTION,
  MODAL_BACKDROP_CLASS_NAME,
} from "../lib/overlay-motion-dialog";
import { SAFE_AREA_OVERLAY_GUTTER_CLASS_NAME } from "../lib/safe-area";
import { cn } from "../lib/utils";
import { Button } from "./button";
import {
  type DialogLabels,
  DialogProvider,
  useDialogLabels,
} from "./dialog-context";
import { DialogFormContext } from "./dialog-form-state";
import type { DialogFormSource } from "./dialog-form-state";
import { FooterDecisions } from "./footer-decisions";
import { ScrollArea } from "./scroll-area";
import { renderTooltipTrigger } from "./tooltip-trigger-helper";

const DialogCreateHandle = DialogPrimitive.createHandle;

/**
 * Where a dismissal of unsaved changes stands. The first request to close
 * (Escape, a click outside, a close button) is held back with a hint; the
 * next one discards. The hint names the gesture that asked, so a pointer
 * user is not told to press a key.
 */
type DialogDismissal = "idle" | "confirm-escape" | "confirm-close";

const DialogDismissalContext = createContext<DialogDismissal>("idle");

/**
 * The close requests the guard holds back. A programmatic close
 * (`imperative-action`, or a controlled `open` set to false after a save) is
 * the owner's decision and passes straight through.
 */
const GUARDED_CLOSE_REASONS: ReadonlySet<string> = new Set([
  "close-press",
  "escape-key",
  "focus-out",
  "outside-press",
  "trigger-press",
]);

const Dialog = <Payload,>({
  dirty = false,
  onOpenChange,
  onOpenChangeComplete,
  ...props
}: DialogPrimitive.Root.Props<Payload> & { dirty?: boolean }) => {
  const [dismissal, setDismissal] = useState<DialogDismissal>("idle");
  const pendingDiscard = useRef<(() => void)[]>([]);
  const [forms] = useState(() => ({
    sources: new Map<string, DialogFormSource>(),
    clearConfirmation: () => setDismissal("idle"),
  }));
  return (
    <DialogFormContext value={props.open === false ? null : forms}>
      <DialogDismissalContext value={dismissal}>
        <DialogPrimitive.Root
          {...props}
          onOpenChange={(open, details) => {
            const sources = [...forms.sources.values()];
            // Keep the submitting owner mounted until it can close on success
            // or give back its unchanged inputs on failure.
            if (
              !open &&
              GUARDED_CLOSE_REASONS.has(details.reason) &&
              sources.some((source) => source.submitting)
            ) {
              details.cancel();
              return;
            }
            const hasChanges = dirty || sources.some((source) => source.dirty);
            const isEscape = details.reason === "escape-key";
            // Keydowns repeated by one held Escape are one request, so holding
            // the key never runs through the hint into a discard.
            const isRepeat =
              isEscape &&
              details.event instanceof KeyboardEvent &&
              details.event.repeat;
            if (
              !open &&
              hasChanges &&
              GUARDED_CLOSE_REASONS.has(details.reason) &&
              (dismissal === "idle" || isRepeat)
            ) {
              details.cancel();
              setDismissal(isEscape ? "confirm-escape" : "confirm-close");
              return;
            }
            onOpenChange?.(open, details);
            if (details.isCanceled) {
              return;
            }
            pendingDiscard.current = [];
            if (!open) {
              for (const source of forms.sources.values()) {
                if (source.dirty && source.onDiscard !== undefined) {
                  pendingDiscard.current.push(source.onDiscard);
                }
              }
            }
            setDismissal("idle");
          }}
          onOpenChangeComplete={(open) => {
            if (!open) {
              const callbacks = pendingDiscard.current;
              pendingDiscard.current = [];
              for (const discard of callbacks) {
                discard();
              }
              setDismissal("idle");
            }
            onOpenChangeComplete?.(open);
          }}
        />
      </DialogDismissalContext>
    </DialogFormContext>
  );
};

const DialogPortal = DialogPrimitive.Portal;
// For compound dialogs whose host already supplies the portal and backdrop.
const DialogPopupSurface = DialogPrimitive.Popup;

function DialogTrigger({
  tooltip,
  ...props
}: DialogPrimitive.Trigger.Props & { tooltip?: React.ReactNode }) {
  return renderTooltipTrigger({
    tooltip,
    trigger: <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />,
  });
}

function DialogClose({
  tooltip,
  ...props
}: DialogPrimitive.Close.Props & { tooltip?: React.ReactNode }) {
  return renderTooltipTrigger({
    tooltip,
    trigger: <DialogPrimitive.Close data-slot="dialog-close" {...props} />,
  });
}

const DialogBackdrop = ({
  className,
  layer = "default",
  ...props
}: DialogPrimitive.Backdrop.Props & { layer?: OverlayLayer }) => (
  <DialogPrimitive.Backdrop
    className={cn(
      MODAL_BACKDROP_CLASS_NAME,
      OVERLAY_LAYER_CLASS_NAMES[layer],
      className,
    )}
    data-slot="dialog-backdrop"
    {...props}
  />
);

const DialogViewport = ({
  className,
  layer = "default",
  ...props
}: DialogPrimitive.Viewport.Props & { layer?: OverlayLayer }) => (
  <DialogPrimitive.Viewport
    className={cn(
      "fixed inset-0 grid justify-items-center",
      NOTICE_ROOM_CENTERED_CLASS_NAME,
      SAFE_AREA_OVERLAY_GUTTER_CLASS_NAME,
      OVERLAY_LAYER_CLASS_NAMES[layer],
      className,
    )}
    data-slot="dialog-viewport"
    {...props}
  />
);

/** How the popup sits below `sm`; from `sm` up it is always centred. */
const DIALOG_MOBILE_LAYOUT = {
  /** Pinned to the bottom edge, leaving the page visible above it. */
  bottomSheet: "bottom-sheet",
  /** Centred like the wide layout. */
  centered: "centered",
  /** The whole viewport, inset by the safe areas; for search-like surfaces
   * that need the height and have no backdrop left to tap. */
  fullscreen: "fullscreen",
} as const;
type DialogMobileLayout =
  (typeof DIALOG_MOBILE_LAYOUT)[keyof typeof DIALOG_MOBILE_LAYOUT];

const DIALOG_MOBILE_VIEWPORT_CLASS_NAMES = {
  "bottom-sheet": NOTICE_ROOM_BOTTOM_SHEET_CLASS_NAME,
  centered: undefined,
  fullscreen: NOTICE_ROOM_FULLSCREEN_CLASS_NAME,
} as const satisfies Record<DialogMobileLayout, string | undefined>;

const DIALOG_MOBILE_POPUP_CLASS_NAMES = {
  "bottom-sheet": `max-sm:max-w-none max-sm:rounded-none max-sm:border-x-0 max-sm:border-t max-sm:border-b-0 max-sm:pb-(--safe-area-bottom) max-sm:opacity-[calc(1-min(var(--nested-dialogs),1))] max-sm:before:hidden max-sm:before:rounded-none ${DIALOG_MOTION.bottomSheet}`,
  centered: undefined,
  fullscreen: `max-sm:h-full max-sm:max-w-none max-sm:rounded-none max-sm:border-0 max-sm:ps-(--safe-area-inline-start) max-sm:pe-(--safe-area-inline-end) ${NOTICE_ROOM_FULLSCREEN_POPUP_CLASS_NAME} max-sm:pb-(--safe-area-bottom) max-sm:opacity-[calc(1-min(var(--nested-dialogs),1))] max-sm:before:hidden ${DIALOG_MOTION.fullscreen}`,
} as const satisfies Record<DialogMobileLayout, string | undefined>;

/**
 * How wide the popup may grow. `sm` is a confirmation or a single field,
 * `default` a short form, `lg` a form with two columns or a table, `xl` a
 * review or a document picker. Unprefixed like the width it replaces, so a
 * caller's own `max-w-*` still wins; below `sm` the bottom-sheet and
 * fullscreen layouts lift the cap and a centred popup keeps it.
 */
type DialogSize = "sm" | "default" | "lg" | "xl";

const DIALOG_SIZE_CLASS_NAMES = {
  sm: "max-w-sm",
  default: "max-w-lg",
  lg: "max-w-2xl",
  xl: "max-w-4xl",
} as const satisfies Record<DialogSize, string>;

const DialogPopup = ({
  backdropClassName,
  className,
  children,
  showCloseButton = true,
  mobileLayout = DIALOG_MOBILE_LAYOUT.bottomSheet,
  layer = "default",
  size = "default",
  viewportClassName,
  ...props
}: DialogPrimitive.Popup.Props & {
  size?: DialogSize | undefined;
  backdropClassName?: string;
  showCloseButton?: boolean;
  mobileLayout?: DialogMobileLayout;
  layer?: OverlayLayer;
  viewportClassName?: string;
}) => {
  const dismissal = useContext(DialogDismissalContext);
  const labels = useDialogLabels();
  return (
    <DialogPortal>
      <DialogBackdrop className={backdropClassName} layer={layer} />
      <DialogViewport
        className={cn(
          DIALOG_MOBILE_VIEWPORT_CLASS_NAMES[mobileLayout],
          viewportClassName,
        )}
        layer={layer}
        ref={dialogViewportRef}
      >
        <DialogPrimitive.Popup
          className={cn(
            "bg-popover text-popover-foreground relative row-start-2 flex max-h-full min-h-0 w-full min-w-0 -translate-y-[calc(1.25rem*var(--nested-dialogs))] scale-[calc(1-0.1*var(--nested-dialogs))] flex-col rounded-2xl border opacity-[calc(1-0.1*var(--nested-dialogs))] shadow-lg/5 transition-[scale,opacity,translate] duration-200 ease-out will-change-transform not-dark:bg-clip-padding before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-2xl)-1px)] before:shadow-[0_1px_--theme(--color-black/4%)] data-ending-style:opacity-0 data-ending-style:duration-150 data-nested-dialog-open:origin-top data-starting-style:opacity-0 dark:before:shadow-[0_-1px_--theme(--color-white/6%)]",
            DIALOG_MOTION.popup,
            DIALOG_SIZE_CLASS_NAMES[size],
            DIALOG_MOBILE_POPUP_CLASS_NAMES[mobileLayout],
            className,
          )}
          data-size={size}
          data-slot="dialog-popup"
          {...props}
        >
          {dismissal !== "idle" && (
            <div className="flex shrink-0 justify-end ps-2 pe-12 pt-2">
              <span
                className="text-muted-foreground max-w-64 px-2 py-1 text-xs"
                role="status"
              >
                {dismissal === "confirm-escape"
                  ? labels.unsavedChanges
                  : labels.unsavedChangesClose}
              </span>
            </div>
          )}
          {children}
          {(showCloseButton || dismissal !== "idle") && (
            <DialogPrimitive.Close
              aria-label={labels.close}
              className="absolute end-2 top-2"
              data-slot="dialog-corner-close"
              render={<Button size="icon" variant="ghost" />}
            >
              <XIcon />
            </DialogPrimitive.Close>
          )}
        </DialogPrimitive.Popup>
      </DialogViewport>
    </DialogPortal>
  );
};

const DialogHeader = ({ className, ...props }: React.ComponentProps<"div">) => (
  <div
    className={cn(
      "flex flex-col gap-2 p-6 in-[[data-slot=dialog-popup]:has([data-slot=dialog-panel])]:pb-3 max-sm:pb-4",
      className,
    )}
    data-slot="dialog-header"
    {...props}
  />
);

const DialogFooter = ({
  children,
  className,
  variant = "default",
  ...props
}: React.ComponentProps<"div"> & {
  variant?: "default" | "bare";
}) => (
  <div
    className={cn(
      "flex flex-col-reverse gap-2 px-6 sm:flex-row sm:justify-end sm:rounded-b-[calc(var(--radius-2xl)-1px)]",
      variant === "default" && "bg-muted/72 border-t py-4",
      variant === "bare" &&
        "pt-4 pb-6 in-[[data-slot=dialog-popup]:has([data-slot=dialog-panel])]:pt-3",
      className,
    )}
    data-slot="dialog-footer"
    {...props}
  >
    <FooterDecisions close={DialogClose}>{children}</FooterDecisions>
  </div>
);

/** `sm` heads a dialog whose form starts right under its title. */
type DialogTitleSize = "default" | "sm";

const DIALOG_TITLE_SIZE_CLASS_NAMES = {
  default: "text-xl leading-none",
  sm: "text-sm",
} as const satisfies Record<DialogTitleSize, string>;

const DialogTitle = ({
  className,
  size = "default",
  ...props
}: DialogPrimitive.Title.Props & { size?: DialogTitleSize }) => (
  <DialogPrimitive.Title
    className={cn(
      "font-semibold",
      DIALOG_TITLE_SIZE_CLASS_NAMES[size],
      // Keeps every line of the title clear of the close button in the corner.
      "in-[[data-slot=dialog-popup]:has(>[data-slot=dialog-corner-close])]:me-6",
      className,
    )}
    data-slot="dialog-title"
    {...props}
  />
);

const DialogDescription = ({
  className,
  ...props
}: DialogPrimitive.Description.Props) => (
  <DialogPrimitive.Description
    className={cn("text-muted-foreground text-sm", className)}
    data-slot="dialog-description"
    {...props}
  />
);

const DialogPanel = ({
  className,
  scrollFade = true,
  ...props
}: React.ComponentProps<"div"> & { scrollFade?: boolean }) => (
  <ScrollArea scrollFade={scrollFade}>
    <div
      className={cn(
        "p-6 in-[[data-slot=dialog-popup]:has([data-slot=dialog-footer]:not(.border-t))]:pb-1 in-[[data-slot=dialog-popup]:has([data-slot=dialog-header])]:pt-1",
        className,
      )}
      data-slot="dialog-panel"
      {...props}
    />
  </ScrollArea>
);

export type { DialogLabels, DialogMobileLayout, DialogSize };
export {
  DIALOG_MOBILE_LAYOUT,
  DIALOG_SIZE_CLASS_NAMES,
  DialogCreateHandle,
  DialogProvider,
  Dialog,
  DialogTrigger,
  DialogPortal,
  DialogClose,
  DialogBackdrop,
  DialogBackdrop as DialogOverlay,
  DialogPopup,
  DialogPopupSurface,
  DialogPopup as DialogContent,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogDescription,
  DialogPanel,
  DialogViewport,
};

export { DialogFormState } from "./dialog-form-state";
