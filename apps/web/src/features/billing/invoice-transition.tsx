import { createContext, use, useState } from "react";
import type { ComponentProps, ReactNode } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  DestructiveConfirm,
  type DestructiveConfirmOutcome,
} from "@stll/ui/destructive-confirm-dialog";
import { useKeyedState } from "@stll/ui/effects";

import { detached } from "@/lib/detached";
import { isVersionConflict } from "@/lib/errors/api";
import { describeUserError } from "@/lib/errors/user-toast";
import type {
  InvoiceTransition,
  InvoiceTransitionAction,
} from "@/lib/workspaces/mutations/invoices";

/** Why the invoice's status cannot be acted on now, whatever the action. */
const useTransitionBlock = ({
  type,
}: InvoiceTransition["state"]): string | undefined => {
  const t = useTranslations();
  const reasons = {
    idle: undefined,
    running: t("common.saving"),
    unconfirmed: t("billing.invoices.statusUnconfirmed"),
    applied_unread: t("billing.invoices.statusOutOfDate"),
    read_failed: t("billing.invoices.statusUnconfirmed"),
  } satisfies Record<typeof type, string | undefined>;
  return reasons[type];
};

const InvoiceGateContext = createContext<InvoiceTransition | null>(null);

const NO_TRANSITION = { type: "idle" } as const;

/**
 * Blocks every write of the invoice inside it until its status is known, also
 * from a dialog that was open before. A write goes through
 * `InvoiceActionButton`, `InvoiceConfirm` or `useInvoiceBlock`.
 */
export const InvoiceActionGate = ({
  transition,
  children,
}: {
  transition: InvoiceTransition;
  children: ReactNode;
}) => <InvoiceGateContext value={transition}>{children}</InvoiceGateContext>;

/** For a control that is no button; undefined while the status is known. */
export const useInvoiceBlock = () =>
  useTransitionBlock(use(InvoiceGateContext)?.state ?? NO_TRANSITION);

/** In a dialog, which covers the page's own notice, the same way out. */
export const InvoiceBlockNotice = () => {
  const transition = use(InvoiceGateContext);
  return (
    transition !== null && <InvoiceTransitionNotice transition={transition} />
  );
};

/** Asks before a write that cannot be taken back, and refuses a blocked one. */
export const InvoiceConfirm = ({
  onConfirm,
  ...question
}: ComponentProps<typeof DestructiveConfirm>) => {
  const block = useInvoiceBlock();
  const confirm = async (): Promise<DestructiveConfirmOutcome> =>
    block === undefined
      ? await onConfirm()
      : { type: "failed", message: block };
  return <DestructiveConfirm {...question} onConfirm={confirm} />;
};

/** The button of any action the invoice's status allows or refuses. */
export const InvoiceActionButton = ({
  disabled,
  disabledReason,
  ...props
}: ComponentProps<typeof Button>) => {
  const block = useInvoiceBlock();
  return (
    <Button
      {...props}
      disabled={block !== undefined || disabled}
      disabledReason={block ?? disabledReason}
    />
  );
};

type InvoiceTransitionResult = Awaited<ReturnType<InvoiceTransition["run"]>>;

/** The change went through, or its reply was lost and the page asks to check. */
const isTransitionDone = (
  result: InvoiceTransitionResult,
): result is Extract<
  InvoiceTransitionResult,
  { type: "applied" | "applied_unread" | "unconfirmed" }
> =>
  result.type === "applied" ||
  result.type === "applied_unread" ||
  result.type === "unconfirmed";

type InvoiceTransitionButtonProps = {
  transition: InvoiceTransition;
  action: InvoiceTransitionAction;
  children: ReactNode;
  variant?: ComponentProps<typeof Button>["variant"];
  size?: ComponentProps<typeof Button>["size"];
  /** Why the action is not available yet, besides a running one. */
  blockedReason?: string | undefined;
  /** Hears that the action went through, or that nobody can tell yet. */
  onDone?: () => void;
};

/** A button that changes an invoice's status, blocked while one is changing. */
export const InvoiceTransitionButton = ({
  transition,
  action,
  children,
  variant,
  size,
  blockedReason,
  onDone,
}: InvoiceTransitionButtonProps) => {
  const t = useTranslations();
  const { state, isOutdated, run, paymentInstruction } = transition;
  const [confirming, setConfirming] = useState(false);
  const review =
    action === "finalize" &&
    paymentInstruction !== null &&
    paymentInstruction !== undefined;
  const block = useTransitionBlock(state);
  const disabledReason =
    block ?? blockedReason ?? (isOutdated ? t("common.loading") : undefined);
  const change = async () => {
    const result = await run(action, { errorOwner: "toast" });
    if (isTransitionDone(result)) {
      onDone?.();
    }
  };
  return (
    <>
      <Button
        disabled={disabledReason !== undefined}
        disabledReason={disabledReason}
        loading={state.type === "running" && state.action === action}
        onClick={() =>
          review
            ? setConfirming(true)
            : detached(change(), "invoices.change-status")
        }
        size={size}
        variant={variant}
      >
        {children}
      </Button>
      {review && (
        <InvoiceTransitionConfirm
          action={action}
          transition={transition}
          open={confirming}
          onOpenChange={setConfirming}
          title={t(`billing.invoices.payments.methods.${paymentInstruction}`)}
          description={t("billing.invoiceComposer.instructionNotice")}
          confirmLabel={t("billing.invoices.finalize")}
          onDone={onDone}
        />
      )}
    </>
  );
};

type InvoiceTransitionConfirmProps = {
  transition: InvoiceTransition;
  action: InvoiceTransitionAction;
  title: string;
  onDone?: (() => void) | undefined;
  description: ReactNode;
  confirmLabel: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

/** Asks before a status change that cannot be taken back. */
export const InvoiceTransitionConfirm = ({
  transition: { run, version, paymentInstruction },
  onDone,
  action,
  ...question
}: InvoiceTransitionConfirmProps) => {
  const t = useTranslations();
  // The answer is to the invoice as it was when the question was asked: a newer
  // one read behind the dialog has not been seen.
  const [seenVersion] = useKeyedState(String(question.open), version);
  const confirm = async (): Promise<DestructiveConfirmOutcome> => {
    const result = await run(action, {
      errorOwner: "dialog",
      seenVersion,
      ...(action === "finalize" &&
      paymentInstruction !== null &&
      paymentInstruction !== undefined
        ? { confirmPaymentInstruction: paymentInstruction }
        : {}),
    });
    // The page itself says when the status is unknown or out of date.
    if (isTransitionDone(result)) {
      onDone?.();
      return "done";
    }
    switch (result.type) {
      case "not_applied":
      case "refused": {
        if (isVersionConflict(result.error)) {
          return {
            type: "failed",
            message: t("billing.invoices.changedMeanwhile"),
          };
        }
        const message = describeUserError(
          result.error,
          t("common.somethingWentWrong"),
        );
        return message === null ? "keep-open" : { type: "failed", message };
      }
      case "not_started":
        return { type: "failed", message: t("errors.actionFailed") };
      default:
        result satisfies never;
        return panic("Unhandled invoice transition result");
    }
  };
  return (
    <DestructiveConfirm
      {...question}
      cancelLabel={t("common.cancel")}
      describeFailure={(error) =>
        describeUserError(error, t("errors.actionFailed"))
      }
      onConfirm={confirm}
    />
  );
};

/** Says why the shown status may not be the current one, and reads it again. */
export const InvoiceTransitionNotice = ({
  transition: { state, check },
}: {
  transition: InvoiceTransition;
}) => {
  const t = useTranslations();
  if (state.type === "idle" || state.type === "running") {
    return null;
  }
  return (
    <div className="flex items-center gap-2" role="alert">
      {state.type === "applied_unread" ? (
        <span className="text-sm">{t("billing.invoices.statusOutOfDate")}</span>
      ) : (
        <span className="text-destructive text-sm">
          {t("billing.invoices.statusUnconfirmed")}
        </span>
      )}
      <Button
        loading={check.pending}
        onClick={check.run}
        size="sm"
        variant="outline"
      >
        {t("common.refresh")}
      </Button>
    </div>
  );
};
