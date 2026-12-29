"use client";

import * as React from "react";

import { Toast } from "@base-ui/react/toast";
import type { ToastManagerAddOptions, ToastObject } from "@base-ui/react/toast";

import { useLayoutSyncEffect } from "../effects/effects";
import { useScreenHeight } from "../hooks/use-screen-height";
import {
  CircleAlertIcon,
  CircleCheckIcon,
  InfoIcon,
  TriangleAlertIcon,
  XIcon,
} from "../icons";
import {
  NOTICE_ROOM_VAR,
  NOTICE_STACK_CLASS_NAME,
  noticeRoom,
  noticeStackRef,
  readDialogOpen,
  readServerDialogOpen,
  subscribeDialogOpen,
} from "../lib/notice-room";
import { ANCHORED_POPUP_MOTION } from "../lib/overlay-motion";
import { TOAST_MOTION } from "../lib/overlay-motion-toast";
import { SAFE_AREA_TOAST_GEOMETRY_CLASS_NAME } from "../lib/safe-area";
import { cn } from "../lib/utils";
import { buttonVariants } from "./button";
import { Loader } from "./loader";
import { ScrollArea } from "./scroll-area";

type ToastData = {
  tooltipStyle?: boolean;
  /** Keep the action in place when a second choice may arrive later. */
  actionPlacement?: "below";
  /** The other choice beside the action, as `toastActionProps` made it. */
  alternativeProps?: ToastActionProps;
  timeoutPolicy?: { type: "automatic" } | { type: "explicit"; timeout: number };
};

type ToastManager = ReturnType<typeof Toast.createToastManager<ToastData>>;
type ToastListener = Parameters<ToastManager[" subscribe"]>[0];
type ToastEvent = Parameters<ToastListener>[0];

/** An application without a provider keeps no more than this. */
const KEPT_TOAST_EVENTS = 20;

type AnyToastEvent = { action: ToastEvent["action"]; options: unknown };

/** A close that names no toast closes them all. */
const closesEveryToast = ({ action, options }: AnyToastEvent) =>
  action === "close" &&
  !(
    typeof options === "object" &&
    options !== null &&
    "id" in options &&
    options.id !== undefined
  );

/**
 * A toast manager that keeps what happens before its first provider listens.
 * React runs the effects of a page before those of the provider around it, so
 * a toast raised while the first page mounts would otherwise reach nobody. A
 * server render has no provider that ever listens: nothing is kept there.
 */
const createToastManager = (): ToastManager => {
  const manager = Toast.createToastManager<ToastData>();
  if (typeof window === "undefined") {
    return manager;
  }
  const kept: ToastEvent[] = [];
  const stopKeeping = manager[" subscribe"]((event) => {
    if (closesEveryToast(event)) {
      kept.length = 0;
      return;
    }
    kept.push(event);
    if (kept.length > KEPT_TOAST_EVENTS) {
      kept.shift();
    }
  });
  return {
    ...manager,
    " subscribe": (listener) => {
      stopKeeping();
      const unsubscribe = manager[" subscribe"](listener);
      for (const event of kept.splice(0)) {
        listener(event);
      }
      return unsubscribe;
    },
  };
};

const toastManager = createToastManager();
const anchoredToastManager = createToastManager();

const TOAST_RIGHT_OFFSET_VAR = "--stella-toast-right-offset";
const ERROR_TOAST_TIMEOUT_MS = 8000;

const TOAST_ICONS = {
  error: <CircleAlertIcon className="text-destructive" />,
  info: <InfoIcon className="text-info" />,
  loading: null,
  neutral: null,
  success: <CircleCheckIcon className="text-success" />,
  warning: <TriangleAlertIcon className="text-warning" />,
} as const;

type ToastType = keyof typeof TOAST_ICONS;

/**
 * A toast's one action. Using it runs `onClick` once and closes the toast:
 * a second click, or a click on a toast already on its way out, does nothing.
 */
type ToastAction = {
  /** The other way to answer the toast; using either one uses up both. */
  alternative?: {
    label: React.ReactNode;
    onClick: React.MouseEventHandler<HTMLButtonElement>;
  };
  label: React.ReactNode;
  onClick?: React.MouseEventHandler<HTMLButtonElement>;
  /**
   * The toast reports a running job, and the action's result (cancelled,
   * retried, finished) is written back into this same toast, so it stays
   * open after the action runs. The action still runs only once; the caller
   * replaces or clears it when it updates the toast.
   */
  resultReportedInToast?: true;
};

type ToastActionProps = React.ComponentPropsWithoutRef<"button"> | undefined;

type ToastOptions = Omit<
  ToastManagerAddOptions<ToastData>,
  "actionProps" | "title" | "type"
> & {
  action?: ToastAction | undefined;
};

type ToastUpdateFields = Partial<Omit<ToastOptions, "timeout">> & {
  title?: React.ReactNode | undefined;
};

type ToastUpdateOptions =
  | (ToastUpdateFields & {
      type: ToastType;
      timeout?: number | undefined;
    })
  | (ToastUpdateFields & {
      type?: undefined;
      timeout?: number | undefined;
    });

type ToastPromiseMessage = React.ReactNode | ToastUpdateOptions;

type ToastPromiseOptions<Value> = {
  error: ToastPromiseMessage | ((error: unknown) => ToastPromiseMessage);
  loading: ToastPromiseMessage;
  success: ToastPromiseMessage | ((value: Value) => ToastPromiseMessage);
};

type ToastApi = {
  (title: React.ReactNode, options?: ToastOptions): string;
  add: (options: ToastAddOptions) => string;
  close: (id?: string) => void;
  dismiss: (id?: string) => void;
  error: (title: React.ReactNode, options?: ToastOptions) => string;
  info: (title: React.ReactNode, options?: ToastOptions) => string;
  loading: (title: React.ReactNode, options?: ToastOptions) => string;
  promise: <Value>(
    promiseValue: Promise<Value>,
    options: ToastPromiseOptions<Value>,
  ) => Promise<Value>;
  success: (title: React.ReactNode, options?: ToastOptions) => string;
  update: (id: string, options: ToastUpdateOptions) => void;
  warning: (title: React.ReactNode, options?: ToastOptions) => string;
};

type ToastAddOptions = ToastUpdateOptions & {
  title: React.ReactNode;
};

type ToastPosition =
  | "top-left"
  | "top-center"
  | "top-right"
  | "bottom-left"
  | "bottom-center"
  | "bottom-right";

type ToastProviderProps = {
  /** Names every toast's close button in the consumer's language. */
  closeLabel: string;
  position?: ToastPosition;
} & Toast.Provider.Props;

const stellaToast: ToastApi = Object.assign(
  (title: React.ReactNode, options?: ToastOptions) =>
    addToast(title, undefined, options),
  {
    add: (options: ToastAddOptions) =>
      toastManager.add(normalizeToastAddOptions(options)),
    close: (id?: string) => {
      toastManager.close(id);
    },
    dismiss: (id?: string) => {
      if (id === undefined) {
        toastManager.close();
        return;
      }

      toastManager.close(id);
    },
    error: (title: React.ReactNode, options?: ToastOptions) =>
      addToast(title, "error", options),
    info: (title: React.ReactNode, options?: ToastOptions) =>
      addToast(title, "info", options),
    loading: (title: React.ReactNode, options?: ToastOptions) =>
      addToast(title, "loading", options),
    promise: async <Value,>(
      promiseValue: Promise<Value>,
      options: ToastPromiseOptions<Value>,
    ) => {
      const toastId = stellaToast.loading(
        getPromiseToastTitle(options.loading),
        getPromiseToastOptions(options.loading),
      );

      try {
        const value = await promiseValue;

        stellaToast.update(
          toastId,
          getPromiseToastUpdateOptions(options.success, value, "success"),
        );

        return value;
      } catch (error) {
        stellaToast.update(
          toastId,
          getPromiseToastUpdateOptions(options.error, error, "error"),
        );

        throw error;
      }
    },
    success: (title: React.ReactNode, options?: ToastOptions) =>
      addToast(title, "success", options),
    update: (id: string, options: ToastUpdateOptions) => {
      toastManager.update(id, (previous) =>
        normalizeToastUpdateOptions(options, previous),
      );
    },
    warning: (title: React.ReactNode, options?: ToastOptions) =>
      addToast(title, "warning", options),
  },
);

const ToastProvider = ({
  children,
  closeLabel,
  position = "bottom-right",
  ...props
}: ToastProviderProps) => (
  <Toast.Provider toastManager={toastManager} {...props}>
    {children}
    <Toasts closeLabel={closeLabel} position={position} />
  </Toast.Provider>
);

const TOP_POSITION = {
  "top-left": "top-left",
  "top-center": "top-center",
  "top-right": "top-right",
  "bottom-left": "top-left",
  "bottom-center": "top-center",
  "bottom-right": "top-right",
} as const satisfies Record<ToastPosition, ToastPosition>;

const shownToasts = (
  toasts: readonly Pick<
    ToastObject<ToastData>,
    "height" | "limited" | "transitionStatus"
  >[],
) =>
  toasts.filter(
    ({ limited, transitionStatus }) =>
      limited !== true && transitionStatus !== "ending",
  );

const Toasts = ({
  closeLabel,
  position: restingPosition,
}: {
  closeLabel: string;
  position: ToastPosition;
}) => {
  const { toasts } = Toast.useToastManager<ToastData>();
  const besideDialog = React.useSyncExternalStore(
    subscribeDialogOpen,
    readDialogOpen,
    readServerDialogOpen,
  );
  const position = besideDialog
    ? TOP_POSITION[restingPosition]
    : restingPosition;
  const screen = useScreenHeight();
  const shown = shownToasts(toasts);
  const room =
    besideDialog && shown.length > 0
      ? noticeRoom({
          count: shown.length,
          height: shown.reduce((sum, { height }) => sum + (height ?? 0), 0),
          screen,
        })
      : undefined;
  useLayoutSyncEffect(() => {
    if (room === undefined) {
      return undefined;
    }
    const { style } = document.documentElement;
    style.setProperty(NOTICE_ROOM_VAR, room);
    return () => {
      style.removeProperty(NOTICE_ROOM_VAR);
    };
  }, [room]);
  const isTop = position.startsWith("top");
  const windowFocused = React.useSyncExternalStore(
    subscribeWindowFocus,
    readWindowFocus,
    readServerWindowFocus,
  );

  return (
    <Toast.Portal data-slot="toast-portal">
      <Toast.Viewport
        className={cn(
          // z-[90]: above the floating document composer and its blur veil
          // (chrome, z-[80]) so an error toast is never painted behind the
          // glass, and above dialogs (z-[85]) so a toast raised by a dialog's
          // own action stays readable; still below actively-open context
          // menus (z-[100]). See @stll/ui/overlay-layer for the ladder.
          "fixed z-[90] mx-auto flex max-w-90 [--toast-inset:--spacing(4)]",
          besideDialog
            ? NOTICE_STACK_CLASS_NAME
            : "sm:[--toast-inset:--spacing(8)]",
          // Empty, or with its last notice leaving, the stack holds no room.
          besideDialog && room === undefined && "pointer-events-none",
          SAFE_AREA_TOAST_GEOMETRY_CLASS_NAME,
          // Vertical positioning, clear of the status bar and home indicator
          "data-[position*=top]:top-[calc(var(--toast-inset)+var(--safe-area-top))]",
          "data-[position*=bottom]:bottom-[calc(var(--toast-inset)+var(--safe-area-bottom))]",
        )}
        data-position={position}
        data-slot="toast-viewport"
        data-window-blurred={windowFocused ? undefined : ""}
        ref={noticeStackRef}
      >
        {toasts.map((toastItem) => (
          <Toast.Root
            className={cn(
              "bg-popover text-popover-foreground absolute z-[calc(9999-var(--toast-index))] h-(--toast-calc-height) w-full rounded-lg border shadow-lg/5 [transition:transform_300ms_var(--ease-out),opacity_300ms_var(--ease-out),height_150ms_var(--ease-out)] not-dark:bg-clip-padding before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-lg)-1px)] before:shadow-[0_1px_--theme(--color-black/4%)] data-ending-style:[transition-duration:200ms,200ms,150ms] dark:before:shadow-[0_-1px_--theme(--color-white/6%)]",
              TOAST_MOTION.fadeOnlyWhenReduced,
              // Base positioning using data-position
              "data-[position*=right]:start-auto data-[position*=right]:end-0",
              "data-[position*=left]:start-0 data-[position*=left]:end-auto",
              "data-[position*=center]:start-0 data-[position*=center]:end-0",
              "data-[position*=top]:top-0 data-[position*=top]:bottom-auto data-[position*=top]:origin-top",
              "data-[position*=bottom]:top-auto data-[position*=bottom]:bottom-0 data-[position*=bottom]:origin-bottom",
              // Gap fill for hover
              "after:absolute after:start-0 after:h-[calc(var(--toast-gap)+1px)] after:w-full",
              "data-[position*=top]:after:top-full",
              "data-[position*=bottom]:after:bottom-full",
              // Define some variables
              "[--toast-calc-height:var(--toast-frontmost-height,var(--toast-height))] [--toast-gap:--spacing(3)] [--toast-peek:--spacing(3)] [--toast-scale:calc(max(0,1-(var(--toast-index)*.1)))] [--toast-shrink:calc(1-var(--toast-scale))]",
              // Define offset-y variable
              "data-[position*=top]:[--toast-calc-offset-y:calc(var(--toast-offset-y)+var(--toast-index)*var(--toast-gap)+var(--toast-swipe-movement-y))]",
              "data-[position*=bottom]:[--toast-calc-offset-y:calc(var(--toast-offset-y)*-1+var(--toast-index)*var(--toast-gap)*-1+var(--toast-swipe-movement-y))]",
              // Default state transform
              "data-[position*=top]:transform-[translateX(var(--toast-swipe-movement-x))_translateY(calc(var(--toast-swipe-movement-y)+(var(--toast-index)*var(--toast-peek))+(var(--toast-shrink)*var(--toast-calc-height))))_scale(var(--toast-scale))]",
              "data-[position*=bottom]:transform-[translateX(var(--toast-swipe-movement-x))_translateY(calc(var(--toast-swipe-movement-y)-(var(--toast-index)*var(--toast-peek))-(var(--toast-shrink)*var(--toast-calc-height))))_scale(var(--toast-scale))]",
              // Limited state
              "data-limited:opacity-0",
              // The stack's own box catches the pointer between two notices,
              // and only what is shown may make it scroll.
              besideDialog &&
                "overflow-clip after:hidden focus-visible:-outline-offset-2 data-limited:transform-none!",
              // Expanded state
              "data-expanded:h-(--toast-height)",
              "data-position:data-expanded:transform-[translateX(var(--toast-swipe-movement-x))_translateY(var(--toast-calc-offset-y))]",
              // Enter and exit: travel only when motion is welcome; a swipe
              // finishes the reader's own gesture.
              TOAST_MOTION.travel,
              "data-ending-style:opacity-0",
              TOAST_MOTION.swipeExit,
            )}
            data-position={position}
            key={toastItem.id}
            swipeDirection={(() => {
              if (position.includes("center")) {
                return [isTop ? "up" : "down"];
              }
              if (position.includes("left")) {
                return ["left", isTop ? "up" : "down"];
              }
              return ["right", isTop ? "up" : "down"];
            })()}
            toast={toastItem}
          >
            <Toast.Content className="pointer-events-auto flex items-center gap-3 px-3.5 py-3 text-sm transition-opacity duration-250 select-text data-behind:opacity-0 data-behind:not-data-expanded:pointer-events-none data-expanded:opacity-100">
              <div className="flex min-w-0 flex-1 gap-2">
                <ToastIcon type={toastItem.type} />

                <div
                  className={
                    toastItem.data?.actionPlacement === "below"
                      ? "min-w-0 flex-1"
                      : "contents"
                  }
                >
                  <ScrollArea
                    axis="vertical"
                    className={cn(
                      "h-auto min-w-0 flex-1",
                      // A long notice scrolls sooner, so the dialog keeps room.
                      besideDialog
                        ? "[&_[data-slot=scroll-area-viewport]]:max-h-[20dvh]"
                        : "[&_[data-slot=scroll-area-viewport]]:max-h-[60dvh]",
                    )}
                  >
                    <div className="flex min-w-0 flex-col gap-0.5 select-text">
                      <Toast.Title
                        className="font-medium wrap-anywhere whitespace-pre-wrap"
                        data-slot="toast-title"
                      />
                      <Toast.Description
                        className="text-muted-foreground wrap-anywhere whitespace-pre-wrap"
                        data-slot="toast-description"
                      />
                      {toastItem.data?.alternativeProps &&
                        toastItem.data.actionPlacement !== "below" && (
                          <div className="flex flex-wrap gap-2 pt-2">
                            <ToastActionButton toast={toastItem} />
                            <ToastAlternative toast={toastItem} />
                          </div>
                        )}
                    </div>
                  </ScrollArea>
                  {toastItem.data?.actionPlacement === "below" &&
                    toastItem.actionProps && (
                      <StackedActions toast={toastItem} isTop={isTop} />
                    )}
                </div>
              </div>
              <div className="ms-auto flex shrink-0 items-center gap-2">
                {toastItem.data?.actionPlacement !== "below" &&
                  !toastItem.data?.alternativeProps && (
                    <ToastActionButton toast={toastItem} />
                  )}
                <Toast.Close
                  className="text-muted-foreground hover:text-foreground shrink-0 cursor-pointer rounded-sm p-0.5 select-none"
                  data-slot="toast-close"
                  aria-label={closeLabel}
                >
                  <XIcon className="size-4" />
                </Toast.Close>
              </div>
              <ToastCountdown toast={toastItem} />
            </Toast.Content>
          </Toast.Root>
        ))}
      </Toast.Viewport>
    </Toast.Portal>
  );
};

const actionLabelClass = ({ data }: ToastObject<ToastData>) =>
  data?.actionPlacement === "below" &&
  "h-auto min-h-7 py-1 wrap-anywhere whitespace-normal sm:h-auto sm:min-h-6";

const ToastAlternative = ({ toast }: { toast: ToastObject<ToastData> }) =>
  toast.data?.alternativeProps !== undefined ? (
    <button
      {...toast.data.alternativeProps}
      className={cn(
        buttonVariants({ size: "xs", variant: "outline" }),
        "select-none",
        actionLabelClass(toast),
      )}
      data-slot="toast-alternative"
      disabled={toast.transitionStatus === "ending"}
      type="button"
    />
  ) : null;

const StackedActions = ({
  toast,
  isTop,
}: {
  toast: ToastObject<ToastData>;
  isTop: boolean;
}) => {
  // Grow away from the original action. Opening a dialog later must not
  // reorder the buttons while the person is tabbing through them.
  const [startedAtTop] = React.useState(isTop);
  const primary = <ToastActionButton key="primary" toast={toast} />;
  const alternative = <ToastAlternative key="alternative" toast={toast} />;
  return (
    <div className="flex flex-col items-start gap-2 pt-2.5">
      {startedAtTop ? [primary, alternative] : [alternative, primary]}
    </div>
  );
};

const ToastActionButton = ({ toast }: { toast: ToastObject<ToastData> }) =>
  toast.actionProps === undefined ? null : (
    <Toast.Action
      className={cn(
        buttonVariants({ size: "xs" }),
        "select-none",
        actionLabelClass(toast),
      )}
      data-slot="toast-action"
      disabled={toast.transitionStatus === "ending"}
    >
      {toast.actionProps.children}
    </Toast.Action>
  );

/**
 * A faint line along the bottom edge that shrinks over the toast's lifetime
 * and holds still whenever Base UI holds the timer (hover, focus, blurred
 * window). Keyed on `updateKey`, so a refreshed toast starts it again.
 */
const ToastCountdown = ({
  toast,
}: {
  toast: {
    timeout?: number | undefined;
    type?: string | undefined;
    updateKey?: number | undefined;
  };
}) => {
  const countdownMs = toastCountdownMs(toast);
  if (countdownMs === undefined) {
    return null;
  }
  return (
    <span
      aria-hidden="true"
      className="bg-foreground/10 animate-toast-countdown pointer-events-none absolute inset-x-3 bottom-1 h-0.5 rounded-full in-data-expanded:[animation-play-state:paused] in-data-window-blurred:[animation-play-state:paused] motion-reduce:hidden ltr:origin-left rtl:origin-right"
      data-slot="toast-countdown"
      key={toast.updateKey ?? 0}
      style={{ animationDuration: `${String(countdownMs)}ms` }}
    />
  );
};

const AnchoredToastProvider = ({
  children,
  ...props
}: Toast.Provider.Props) => (
  <Toast.Provider toastManager={anchoredToastManager} {...props}>
    {children}
    <AnchoredToasts />
  </Toast.Provider>
);

const AnchoredToasts = () => {
  const { toasts } = Toast.useToastManager<{ tooltipStyle?: boolean }>();

  return (
    <Toast.Portal data-slot="toast-portal-anchored">
      <Toast.Viewport
        className="outline-none"
        data-slot="toast-viewport-anchored"
      >
        {toasts.map((toastItem) => {
          const tooltipStyle = toastItem.data?.tooltipStyle ?? false;
          const positionerProps = toastItem.positionerProps;

          if (!positionerProps?.anchor) {
            return null;
          }

          return (
            <Toast.Positioner
              className="z-50 max-w-[min(--spacing(64),var(--available-width))]"
              data-slot="toast-positioner"
              key={toastItem.id}
              sideOffset={positionerProps.sideOffset ?? 4}
              toast={toastItem}
            >
              <Toast.Root
                className={cn(
                  "bg-popover text-popover-foreground relative border text-xs text-balance transition-[scale,opacity] not-dark:bg-clip-padding before:pointer-events-none before:absolute before:inset-0 before:shadow-[0_1px_--theme(--color-black/4%)] data-ending-style:opacity-0 data-starting-style:opacity-0 dark:before:shadow-[0_-1px_--theme(--color-white/6%)]",
                  ANCHORED_POPUP_MOTION.popup,
                  tooltipStyle
                    ? "rounded-md shadow-md/5 before:rounded-[calc(var(--radius-md)-1px)]"
                    : "rounded-lg shadow-lg/5 before:rounded-[calc(var(--radius-lg)-1px)]",
                )}
                data-slot="toast-popup"
                toast={toastItem}
              >
                {tooltipStyle ? (
                  <Toast.Content className="pointer-events-auto px-2 py-1 select-text">
                    <ScrollArea
                      axis="vertical"
                      className="h-auto [&_[data-slot=scroll-area-viewport]]:max-h-[60dvh]"
                    >
                      <Toast.Title
                        className="wrap-anywhere whitespace-pre-wrap"
                        data-slot="toast-title"
                      />
                    </ScrollArea>
                  </Toast.Content>
                ) : (
                  <Toast.Content className="pointer-events-auto flex items-center gap-3 px-3.5 py-3 text-sm select-text">
                    <div className="flex min-w-0 flex-1 gap-2">
                      <ToastIcon type={toastItem.type} />

                      <ScrollArea
                        axis="vertical"
                        className="h-auto min-w-0 flex-1 [&_[data-slot=scroll-area-viewport]]:max-h-[60dvh]"
                      >
                        <div className="flex min-w-0 flex-col gap-0.5 select-text">
                          <Toast.Title
                            className="font-medium wrap-anywhere whitespace-pre-wrap"
                            data-slot="toast-title"
                          />
                          <Toast.Description
                            className="text-muted-foreground wrap-anywhere whitespace-pre-wrap"
                            data-slot="toast-description"
                          />
                        </div>
                      </ScrollArea>
                    </div>
                    {toastItem.actionProps && (
                      <Toast.Action
                        className={cn(
                          buttonVariants({ size: "xs" }),
                          "ms-auto shrink-0 select-none",
                        )}
                        data-slot="toast-action"
                        disabled={toastItem.transitionStatus === "ending"}
                      >
                        {toastItem.actionProps.children}
                      </Toast.Action>
                    )}
                  </Toast.Content>
                )}
              </Toast.Root>
            </Toast.Positioner>
          );
        })}
      </Toast.Viewport>
    </Toast.Portal>
  );
};

function addToast(
  title: React.ReactNode,
  type: ToastType | undefined,
  options?: ToastOptions,
) {
  return toastManager.add(
    normalizeToastAddOptions({ ...options, title, type }),
  );
}

let toastSerial = 0;

/**
 * Every toast gets its id here, before Base UI sees it, so an action's handler
 * can close the very toast it belongs to.
 */
function resolveToastId(options: ToastAddOptions): string {
  // Base UI replaces an empty id with its own, which the action could not close.
  if (options.id !== undefined && options.id !== "") {
    return options.id;
  }
  const dedupeId = toastDedupeId(options);
  if (dedupeId !== undefined) {
    return dedupeId;
  }
  toastSerial += 1;
  return `stella-toast-${String(toastSerial)}`;
}

/**
 * The same message raised again refreshes the toast already on screen (and
 * restarts its timer) instead of stacking a copy. Only plain-text messages
 * without an action merge: an action belongs to the call that raised it, and
 * a loading toast is owned by the promise that will settle it.
 */
function toastDedupeId({
  action,
  description,
  title,
  type,
}: {
  action?: ToastAction | undefined;
  description?: React.ReactNode | undefined;
  title: React.ReactNode;
  type?: ToastType | undefined;
}): string | undefined {
  if (
    type === "loading" ||
    action !== undefined ||
    typeof title !== "string" ||
    (description !== undefined &&
      description !== null &&
      typeof description !== "string")
  ) {
    return undefined;
  }
  return `toast-dedupe:${JSON.stringify([type ?? "neutral", title, description ?? ""])}`;
}

/**
 * How long the countdown runs, or `undefined` when the toast stays until
 * dismissed (errors, loading, timeout 0).
 */
function toastCountdownMs({
  timeout,
  type,
}: {
  timeout?: number | undefined;
  type?: string | undefined;
}): number | undefined {
  return type === "loading" || timeout === undefined || timeout <= 0
    ? undefined
    : timeout;
}

// Base UI pauses toast timers while the window is blurred; the countdown bar
// pauses with them. The viewport's hover and focus pause shows as
// `data-expanded` on each toast.
const subscribeWindowFocus = (onChange: () => void) => {
  window.addEventListener("focus", onChange);
  window.addEventListener("blur", onChange);
  return () => {
    window.removeEventListener("focus", onChange);
    window.removeEventListener("blur", onChange);
  };
};
const readWindowFocus = () => document.hasFocus();
const readServerWindowFocus = () => true;

function normalizeToastAddOptions(options: ToastAddOptions) {
  const { action: _action, data, timeout, type, ...addOptions } = options;
  const id = resolveToastId(options);
  const { alternativeProps, ...actionUpdate } = toastActionUpdate(options, id);
  return {
    ...addOptions,
    id,
    ...actionUpdate,
    data: {
      ...data,
      ...(alternativeProps === undefined ? {} : { alternativeProps }),
      timeoutPolicy: toastTimeoutPolicy(timeout),
    },
    timeout: normalizeToastTimeout(timeout ?? getDefaultToastTimeout(options)),
    type,
  };
}

function normalizeToastUpdateOptions(
  options: ToastUpdateOptions,
  previous: ToastObject<ToastData>,
) {
  const { action: _action, data, timeout, type, ...updateOptions } = options;
  const { alternativeProps, ...actionUpdate } = toastActionUpdate(
    options,
    previous.id,
  );
  const { alternativeProps: previousAlternative, ...previousData } =
    previous.data ?? {};
  const shownAlternative = Object.hasOwn(options, "action")
    ? alternativeProps
    : previousAlternative;
  const update = {
    ...updateOptions,
    ...actionUpdate,
    ...(type === undefined ? {} : { type }),
  };
  return {
    ...update,
    data: {
      ...(Object.hasOwn(options, "data") ? data : previousData),
      ...(shownAlternative === undefined
        ? {}
        : { alternativeProps: shownAlternative }),
      timeoutPolicy:
        timeout === undefined
          ? (previous.data?.timeoutPolicy ?? toastTimeoutPolicy(undefined))
          : toastTimeoutPolicy(timeout),
    },
    ...resolveToastUpdateTimeout(options, previous),
  };
}

function resolveToastUpdateTimeout(
  options: ToastUpdateOptions,
  previous: Pick<
    ToastObject<ToastData>,
    "actionProps" | "data" | "description" | "title" | "type"
  >,
): { timeout?: number } {
  if (options.timeout !== undefined) {
    return { timeout: normalizeToastTimeout(options.timeout) };
  }

  const timeoutPolicy = previous.data?.timeoutPolicy;
  if (timeoutPolicy?.type === "explicit") {
    return { timeout: timeoutPolicy.timeout };
  }

  if (previous.type === "loading" && options.type === undefined) {
    return {};
  }

  const { action, type, ...updateOptions } = options;
  const update = {
    ...updateOptions,
    // Only whether an action remains matters to the timeout.
    ...(Object.hasOwn(options, "action")
      ? { actionProps: action === undefined ? undefined : {} }
      : {}),
    ...(type === undefined ? {} : { type }),
  };

  return {
    timeout: getDefaultToastTimeout({ ...previous, ...update }),
  };
}

function toastTimeoutPolicy(
  timeout: number | undefined,
): NonNullable<ToastData["timeoutPolicy"]> {
  return timeout === undefined
    ? { type: "automatic" }
    : { type: "explicit", timeout: normalizeToastTimeout(timeout) };
}

/**
 * An omitted action leaves the toast's action as it is; `action: undefined`
 * clears it, also when `add` refreshes a toast already shown under that id.
 */
function toastActionUpdate(
  options: Pick<ToastOptions, "action">,
  toastId: string,
): { actionProps?: ToastActionProps; alternativeProps?: ToastActionProps } {
  if (!Object.hasOwn(options, "action")) {
    return {};
  }
  return options.action === undefined
    ? { actionProps: undefined }
    : toastActionProps(options.action, toastId);
}

/**
 * The action runs at most once per toast it was given to, and not at all once
 * the toast is closing (the button is disabled while it leaves). Unless its
 * result is reported in the same toast, using it then closes the toast through
 * the same store call as the close button, so focus moves on exactly as it does
 * on dismiss, unless the action already moved it (a dialog, a navigation).
 */
function toastActionProps(
  action: ToastAction,
  toastId: string,
): {
  actionProps: NonNullable<ToastActionProps>;
  alternativeProps?: ToastActionProps;
} {
  let used = false;
  const once =
    (
      onClick: ToastAction["onClick"],
    ): React.MouseEventHandler<HTMLButtonElement> =>
    (event) => {
      if (used) {
        return;
      }
      used = true;
      try {
        onClick?.(event);
      } finally {
        if (action.resultReportedInToast !== true) {
          toastManager.close(toastId);
        }
      }
    };
  const { alternative } = action;
  return {
    actionProps: { children: action.label, onClick: once(action.onClick) },
    ...(alternative === undefined
      ? {}
      : {
          alternativeProps: {
            children: alternative.label,
            onClick: once(alternative.onClick),
          },
        }),
  };
}

/**
 * A short plain error closes on its own like any notice. An error that carries
 * detail (a description, rich content such as a provider reason to copy) or an
 * action stays until dismissed, so it is never gone before it can be read.
 */
function getDefaultToastTimeout({
  action,
  actionProps,
  description,
  title,
  type,
}: Pick<
  ToastManagerAddOptions<ToastData>,
  "title" | "description" | "type" | "actionProps"
> &
  Pick<ToastOptions, "action">) {
  if (type === "loading") {
    return 0;
  }

  if (type === "error") {
    const plain =
      typeof title === "string" &&
      (description === undefined || description === null) &&
      action === undefined &&
      actionProps === undefined;
    return plain ? ERROR_TOAST_TIMEOUT_MS : 0;
  }

  if (type === "warning") {
    return 6000;
  }

  return 4000;
}

function normalizeToastTimeout(timeout: number) {
  if (timeout === Number.POSITIVE_INFINITY) {
    return 0;
  }

  return timeout;
}

function getPromiseToastTitle(
  option: ToastPromiseMessage,
): React.ReactNode | undefined {
  return isToastUpdateOptions(option) ? option.title : option;
}

function getPromiseToastOptions(
  option: ToastPromiseMessage,
): ToastUpdateOptions | undefined {
  return isToastUpdateOptions(option) ? option : undefined;
}

function getPromiseToastUpdateOptions<Value>(
  option: ToastPromiseMessage | ((value: Value) => ToastPromiseMessage),
  value: Value,
  type: ToastType,
) {
  const resolved = typeof option === "function" ? option(value) : option;

  if (isToastUpdateOptions(resolved)) {
    return {
      ...(Object.hasOwn(resolved, "action") ? {} : { action: undefined }),
      ...resolved,
      type,
    };
  }

  return { action: undefined, title: resolved, type };
}

function isToastUpdateOptions(
  value: ToastPromiseMessage,
): value is ToastUpdateOptions {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  if (Array.isArray(value) || React.isValidElement(value)) {
    return false;
  }

  return !(Symbol.iterator in value);
}

const ToastIcon = ({ type }: { type: string | undefined }) => {
  if (type === "loading") {
    return (
      <Loader
        className="h-lh w-4 opacity-80"
        data-slot="toast-icon"
        size="sm"
        variant="decorative"
      />
    );
  }
  const icon = getToastIcon(type);
  if (icon === null) {
    return null;
  }
  return (
    <div
      className="select-none [&_svg]:pointer-events-none [&_svg]:shrink-0 [&>svg]:h-lh [&>svg]:w-4"
      data-slot="toast-icon"
    >
      {icon}
    </div>
  );
};

function getToastIcon(type: string | undefined) {
  if (!isToastType(type)) {
    return null;
  }

  return TOAST_ICONS[type];
}

function isToastType(type: string | undefined): type is ToastType {
  return typeof type === "string" && type in TOAST_ICONS;
}

export {
  ToastProvider,
  type ToastPosition,
  TOAST_RIGHT_OFFSET_VAR,
  stellaToast,
  AnchoredToastProvider,
  toastCountdownMs,
  toastDedupeId,
  resolveToastUpdateTimeout,
};
