"use client";

import * as React from "react";

import { Result } from "better-result";

import {
  useIsMounted,
  useKeyedState,
  useLatest,
  useLayoutSyncEffect,
  useMountEffect,
} from "../effects/effects";
import {
  destructiveConfirmationState,
  textToType,
  typingFocus,
} from "../lib/destructive-confirmation";
import { createFocusAfterDialog } from "../lib/focus-after-dialog";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPanel,
  AlertDialogPopup,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "./alert-dialog";
import { Button } from "./button";
import { ConfirmationCopy } from "./confirmation-copy";
import { DecisionBar } from "./decision-bar";
import { DestructiveActionConfirmation } from "./destructive-action-confirmation";
import type { ConfirmationPhrase } from "./destructive-action-confirmation";
import { ScrollArea, ScrollAreaContent } from "./scroll-area";
import { stellaToast } from "./toast";

type DestructiveConfirmFailure = {
  type: "failed";
  /** The reason, in the words the person reads. */
  message: string;
};

/**
 * How a confirmed action ended. The caller states it, so a write that is still
 * running or whose failure was swallowed cannot close the dialog as done:
 * `done` closes it, a failure keeps it open with its reason, and `keep-open`
 * leaves what comes next to the caller.
 */
type DestructiveConfirmOutcome =
  "done" | "keep-open" | DestructiveConfirmFailure;

type ConfirmAction = () => Promise<DestructiveConfirmOutcome>;

type ConfirmPhase =
  | { type: "idle" }
  | { type: "pending"; action: "confirm" | "alternative" }
  | DestructiveConfirmFailure;

const IDLE: ConfirmPhase = { type: "idle" };

/**
 * The reason for a rejected action, or null when the failure already raised a
 * notice with a step of its own, such as signing in again.
 */
type DescribeFailure = (error: unknown) => string | null;

type ConfirmRun = {
  isOpen: boolean;
  describeFailure: DescribeFailure;
  onOpenChange: (open: boolean) => void;
  /** Runs once an action left this very opening open without a message. */
  onKeptOpen?: () => void;
};

/**
 * Runs one action at a time and owns when its dialog may close: never while an
 * action runs. The phase belongs to one open dialog, so an answer that comes
 * after it is gone says a failure in a toast instead.
 */
const useConfirmRun = ({
  isOpen,
  describeFailure,
  onOpenChange,
  onKeptOpen,
}: ConfirmRun) => {
  const [phase, setPhase] = useKeyedState<ConfirmPhase>(isOpen, IDLE);
  // Each opening has a setter of its own, which names it.
  const opening = useLatest(setPhase);
  const running = React.useRef<typeof setPhase | null>(null);
  const isMounted = useIsMounted();
  const [{ finalFocus, open, remember, setPopup, setTrigger }] = React.useState(
    createFocusAfterDialog,
  );
  // Not as the popup appears: one that fades out is opened again for another
  // item.
  useLayoutSyncEffect(() => {
    if (isOpen) {
      open();
    }
  }, [isOpen, open]);

  // The part of the page holding this dialog can go while the question is
  // open. The caller's state outlives it, so the caller hears that it closed;
  // otherwise the question would come back by itself with that part. A dialog
  // mounted open is there because of the caller's state: when it goes, that
  // state has changed already and may name another dialog.
  const [mountedOpen] = React.useState(isOpen);
  const caller = useLatest({ isOpen, onOpenChange });
  const closed = React.useRef<typeof setPhase | null>(null);
  const changeOpen = (nextOpen: boolean) => {
    closed.current = nextOpen ? null : setPhase;
    onOpenChange(nextOpen);
  };
  useMountEffect(() => () => {
    if (
      !mountedOpen &&
      caller.current.isOpen &&
      closed.current !== opening.current
    ) {
      caller.current.onOpenChange(false);
    }
  });

  const isRunning = () => running.current === setPhase;
  const settle = async (
    action: ConfirmAction,
  ): Promise<DestructiveConfirmOutcome> => {
    const settled = await Result.tryPromise({
      try: action,
      catch: (error) => error,
    });
    if (Result.isOk(settled)) {
      return settled.value;
    }
    const message = describeFailure(settled.error);
    return message === null ? "keep-open" : { type: "failed", message };
  };
  const run = async (
    name: "confirm" | "alternative",
    action: ConfirmAction,
  ) => {
    // Two presses can land before the pending state renders.
    if (isRunning()) {
      return;
    }
    running.current = setPhase;
    remember();
    setPhase({ type: "pending", action: name });
    const outcome = await settle(action);
    // Deleting the item can take this dialog with it, and the caller can have
    // opened it for another item.
    if (!isMounted() || opening.current !== setPhase) {
      if (typeof outcome === "object") {
        stellaToast.add({ title: outcome.message, type: "error" });
      }
      return;
    }
    running.current = null;
    switch (outcome) {
      case "keep-open":
        setPhase(IDLE);
        onKeptOpen?.();
        return;
      case "done":
        changeOpen(false);
        return;
      default:
        setPhase(outcome);
    }
  };

  return {
    changeOpen: (nextOpen: boolean) => {
      if (!isRunning()) {
        changeOpen(nextOpen);
      }
    },
    phase,
    popupProps: { finalFocus, ref: setPopup },
    setTrigger,
    // `run` settles a failed action itself, so a rejection here is a bug. The
    // platform error channel surfaces it while the design-system layer stays
    // free of an app-specific telemetry channel.
    start: (name: "confirm" | "alternative", action: ConfirmAction) => {
      run(name, action).catch(reportError);
    },
  };
};

const ConfirmFailure = ({ children }: { children: React.ReactNode }) => (
  <p className="text-destructive-foreground text-sm" role="alert">
    {children}
  </p>
);

/**
 * What the person reads before choosing. It scrolls when it does not fit; the
 * choices, and what is said about a choice, stay below it in view.
 */
const ConfirmText = ({ children }: { children: React.ReactNode }) => (
  <ScrollArea axis="vertical" viewportRef={keepFieldInView}>
    <ScrollAreaContent>{children}</ScrollAreaContent>
  </ScrollArea>
);

/**
 * A browser window that gets lower cuts the text from below: the field someone
 * types in comes back into view with its label. Only the window counts. A
 * message that appears below also takes room, and then the text is read again.
 */
const keepFieldInView = (text: HTMLElement | null) => {
  let height = window.innerHeight;
  const onResize = () => {
    const isLower = window.innerHeight < height;
    height = window.innerHeight;
    const { activeElement } = document;
    if (
      isLower &&
      activeElement instanceof HTMLInputElement &&
      text?.contains(activeElement) === true
    ) {
      activeElement
        .closest('[data-slot="alert-dialog-panel"]')
        ?.scrollIntoView({ block: "nearest" });
    }
  };
  window.addEventListener("resize", onResize);
  return () => window.removeEventListener("resize", onResize);
};

const standsInScrollingText = (field: HTMLElement | null) => {
  const text = field?.closest('[data-slot="scroll-area-viewport"]');
  return text ? text.scrollHeight > text.clientHeight : false;
};

/**
 * What the dialog says and holds, as it was, while it fades out: a caller lets
 * go of the item as the dialog closes, and the typed text starts anew.
 */
const KeptWhileClosing = React.memo(
  ({
    children,
  }: {
    children: React.ReactNode;
    open: boolean;
  }): React.ReactNode => children,
  (_, next) => !next.open,
);

type ConfirmTitleProps = {
  confirmation: string;
  field: React.RefObject<HTMLInputElement | null>;
  phrase: ConfirmationPhrase;
  title: React.ReactNode;
};

/** The question, and the Copy of a name in it. */
const ConfirmTitle = ({
  confirmation,
  field,
  phrase,
  title,
}: ConfirmTitleProps) => {
  const titleId = React.useId();
  return (
    // Beside the heading, not in it: the dialog is named by the title.
    <div className="wrap-anywhere">
      <AlertDialogTitle className="inline leading-snug" id={titleId}>
        {title}
      </AlertDialogTitle>{" "}
      {phrase === "in-title" ? (
        <ConfirmationCopy
          // Another name has not been copied yet.
          key={confirmation}
          describedBy={titleId}
          field={field}
          text={textToType(confirmation)}
        />
      ) : null}
    </div>
  );
};

type DestructiveConfirmDialogProps = {
  cancelLabel: React.ReactNode;
  confirmLabel: React.ReactNode;
  confirmation: string;
  /** A line or two that go with the description and may change. */
  children?: React.ReactNode;
  /** What the title does not say yet; leave it out where that is nothing. */
  description?: React.ReactNode;
  /** Which of the two, `title` or `inputLabel`, holds the text to type. */
  phrase: ConfirmationPhrase;
  /** What changed since the person last read; stands above the buttons. */
  notice?: React.ReactNode;
  /** Says why a rejected action failed. */
  describeFailure: DescribeFailure;
  /** Keeps the action off, whatever is typed, and says why. */
  disabledReason?: string | undefined;
  inputLabel: React.ReactNode;
  loading?: boolean | undefined;
  /** Settles with the write; a rejection goes through `describeFailure`. */
  onConfirm: ConfirmAction;
  onOpenChange: (open: boolean) => void;
  open: boolean;
  title: React.ReactNode;
};

/** For the removals where the person types the name. */
const DestructiveConfirmDialog = ({
  cancelLabel,
  children,
  confirmLabel,
  confirmation,
  describeFailure,
  description,
  disabledReason,
  inputLabel,
  loading = false,
  notice,
  onConfirm,
  onOpenChange,
  open,
  phrase,
  title,
}: DestructiveConfirmDialogProps) => {
  const [typed, setTyped] = useKeyedState(open, "");
  const { confirmed } = destructiveConfirmationState({
    confirmation,
    value: typed,
  });
  const nameField = React.useRef<HTMLInputElement>(null);
  const { changeOpen, phase, popupProps, start } = useConfirmRun({
    isOpen: open,
    describeFailure,
    onOpenChange,
    // Asked again, the person reads first: another Enter must not confirm.
    // Focus that something outside the dialog took, such as a sign-in, stays.
    onKeptOpen: () => {
      const { activeElement, body } = document;
      const dialog = nameField.current?.closest('[role="alertdialog"]');
      if (activeElement === body || dialog?.contains(activeElement) === true) {
        nameField.current?.focus();
      }
    },
  });
  const pending = phase.type === "pending";
  const hasMessage = phase.type === "failed" || Boolean(notice);
  return (
    <AlertDialog onOpenChange={changeOpen} open={open}>
      <AlertDialogPopup
        {...popupProps}
        // The Copy comes first in the order, the typing first in the task. A
        // field below the fold would scroll the text away before it is read.
        initialFocus={() =>
          standsInScrollingText(nameField.current)
            ? nameField.current?.closest<HTMLElement>('[role="alertdialog"]')
            : typingFocus(nameField.current)
        }
      >
        <ConfirmText>
          <KeptWhileClosing open={open}>
            {/* One edge for the title, a long name in it and the lines below. */}
            <AlertDialogHeader className="max-sm:text-start">
              <ConfirmTitle
                confirmation={confirmation}
                field={nameField}
                phrase={phrase}
                title={title}
              />
              {description === undefined ? null : (
                <AlertDialogDescription>{description}</AlertDialogDescription>
              )}
              {children}
            </AlertDialogHeader>
            <AlertDialogPanel
              className={
                hasMessage
                  ? "in-[[data-slot=alert-dialog-popup]:has([data-slot=alert-dialog-footer])]:pb-1"
                  : undefined
              }
            >
              <DestructiveActionConfirmation
                confirmation={confirmation}
                label={inputLabel}
                onValueChange={setTyped}
                phrase={phrase}
                ref={nameField}
                value={typed}
              />
            </AlertDialogPanel>
          </KeptWhileClosing>
        </ConfirmText>
        {hasMessage ? (
          <AlertDialogPanel className="space-y-3 pt-2">
            {notice}
            {phase.type === "failed" ? (
              <ConfirmFailure>{phase.message}</ConfirmFailure>
            ) : null}
          </AlertDialogPanel>
        ) : null}
        <AlertDialogFooter>
          <DecisionBar
            footer
            cancel={
              <AlertDialogClose
                disabled={pending}
                render={<Button variant="outline" />}
              >
                {cancelLabel}
              </AlertDialogClose>
            }
            main={
              <Button
                disabled={disabledReason !== undefined || !confirmed}
                disabledReason={disabledReason ?? inputLabel}
                loading={loading || pending}
                onClick={() => start("confirm", onConfirm)}
                variant="destructive"
              >
                {confirmLabel}
              </Button>
            }
          />
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
};

type DestructiveConfirmContentProps = {
  cancelLabel: React.ReactNode;
  /** The verb and its object: "Delete rate table", never "Confirm". */
  confirmLabel: React.ReactNode;
  /** What goes with the item, and whether it can come back; leave it out where
   *  nothing does. */
  description?: React.ReactNode;
  /** Says why a rejected action failed. */
  describeFailure: DescribeFailure;
  /** Another way on, between Cancel and the action. */
  alternative?: { label: React.ReactNode; onConfirm: ConfirmAction };
  /** Settles with the write; a rejection goes through `describeFailure`. */
  onConfirm: ConfirmAction;
  /** Names the item. */
  title: React.ReactNode;
};

type DestructiveConfirmProps = DestructiveConfirmContentProps &
  (
    | {
        /** The button that opens the dialog and takes the focus back. */
        trigger: React.ReactElement;
        open?: undefined;
        onOpenChange?: undefined;
      }
    | {
        trigger?: undefined;
        open: boolean;
        onOpenChange: (open: boolean) => void;
      }
  );

/**
 * Asks once before one item is deleted. `DestructiveConfirmDialog` is for the
 * removals where the person types the name.
 */
const DestructiveConfirm = ({
  alternative,
  cancelLabel,
  confirmLabel,
  describeFailure,
  description,
  onConfirm,
  onOpenChange,
  open,
  title,
  trigger,
}: DestructiveConfirmProps) => {
  const cancel = React.useRef<HTMLButtonElement>(null);
  const [triggered, setTriggered] = React.useState(false);
  const isOpen = open ?? triggered;
  const { changeOpen, phase, popupProps, setTrigger, start } = useConfirmRun({
    isOpen,
    describeFailure,
    onOpenChange: (nextOpen) => {
      setTriggered(nextOpen);
      onOpenChange?.(nextOpen);
    },
  });
  const pending = phase.type === "pending" ? phase.action : null;

  return (
    <AlertDialog onOpenChange={changeOpen} open={isOpen}>
      {trigger === undefined ? null : (
        <AlertDialogTrigger nativeButton ref={setTrigger} render={trigger} />
      )}
      <AlertDialogPopup
        {...popupProps}
        initialFocus={(interaction) => {
          // A controlled opening without a trigger has no interaction type.
          // What opened it still has the focus, and shows it after a key.
          const touch =
            interaction === "touch" ||
            (interaction === "" &&
              window.matchMedia("(pointer: coarse)").matches &&
              document.activeElement?.matches(":focus-visible") !== true);
          return touch
            ? cancel.current?.closest<HTMLElement>('[role="alertdialog"]')
            : cancel.current;
        }}
      >
        <ConfirmText>
          <KeptWhileClosing open={isOpen}>
            <AlertDialogHeader>
              <AlertDialogTitle className="leading-snug wrap-anywhere">
                {title}
              </AlertDialogTitle>
              {description === undefined ? null : (
                <AlertDialogDescription>{description}</AlertDialogDescription>
              )}
            </AlertDialogHeader>
          </KeptWhileClosing>
        </ConfirmText>
        {phase.type === "failed" ? (
          <AlertDialogPanel>
            <ConfirmFailure>{phase.message}</ConfirmFailure>
          </AlertDialogPanel>
        ) : null}
        <AlertDialogFooter>
          <DecisionBar
            footer
            cancel={
              <AlertDialogClose
                disabled={pending !== null}
                ref={cancel}
                render={<Button variant="outline" />}
              >
                {cancelLabel}
              </AlertDialogClose>
            }
            others={[
              alternative === undefined ? null : (
                <Button
                  key="alternative"
                  disabled={pending === "confirm"}
                  disabledReason={confirmLabel}
                  loading={pending === "alternative"}
                  onClick={() => start("alternative", alternative.onConfirm)}
                  variant="outline"
                >
                  {alternative.label}
                </Button>
              ),
            ]}
            main={
              <Button
                disabled={pending === "alternative"}
                disabledReason={alternative?.label}
                loading={pending === "confirm"}
                onClick={() => start("confirm", onConfirm)}
                variant="destructive"
              >
                {confirmLabel}
              </Button>
            }
          />
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
};

export { DestructiveConfirm, DestructiveConfirmDialog };
export type {
  DescribeFailure,
  DestructiveConfirmDialogProps,
  DestructiveConfirmOutcome,
  DestructiveConfirmProps,
};
