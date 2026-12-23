import { createContext, use } from "react";
import type { ComponentProps, ReactNode } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  DestructiveConfirm,
  type DestructiveConfirmOutcome,
} from "@stll/ui/destructive-confirm-dialog";

import { detached } from "@/lib/detached";
import type {
  InvoiceTransition,
  InvoiceTransitionAction,
  InvoiceTransitionResult,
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
  } satisfies Record<typeof type, string | undefined>;
  return reasons[type];
};

const InvoiceBlockContext = createContext<string | undefined>(undefined);

/** Blocks every `InvoiceActionButton` inside it until the status is known. */
export const InvoiceActionGate = ({
  transition,
  children,
}: {
  transition: InvoiceTransition;
  children: ReactNode;
}) => (
  <InvoiceBlockContext value={useTransitionBlock(transition.state)}>
    {children}
  </InvoiceBlockContext>
);

/** For a control that is no button; undefined while the status is known. */
export const useInvoiceBlock = () => use(InvoiceBlockContext);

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

/**
 * What the question does once the change settled. A refusal was already
 * reported with its reason, so the dialog adds nothing; the page itself says
 * when the status is unknown or out of date.
 */
const CONFIRM_OUTCOMES = {
  applied: "done",
  applied_unread: "done",
  unconfirmed: "done",
  not_applied: "keep-open",
  refused: "keep-open",
  not_started: "failed",
} as const satisfies Record<InvoiceTransitionResult, DestructiveConfirmOutcome>;

type InvoiceTransitionButtonProps = {
  transition: InvoiceTransition;
  action: InvoiceTransitionAction;
  children: ReactNode;
  variant?: ComponentProps<typeof Button>["variant"];
  size?: ComponentProps<typeof Button>["size"];
  /** Asked before the action runs. */
  confirmation?: { title: string; description: string; confirmLabel: string };
  /** Why the action is not available yet, besides a running one. */
  blockedReason?: string | undefined;
};

/** A button that changes an invoice's status, blocked while one is changing. */
export const InvoiceTransitionButton = ({
  transition: { state, run },
  action,
  children,
  variant,
  size,
  confirmation,
  blockedReason,
}: InvoiceTransitionButtonProps) => {
  const t = useTranslations();
  const block = useTransitionBlock(state);
  const disabledReason = block ?? blockedReason;
  const confirm = async () => CONFIRM_OUTCOMES[await run(action)];
  const button = (
    <Button
      disabled={disabledReason !== undefined}
      disabledReason={disabledReason}
      loading={state.type === "running" && state.action === action}
      size={size}
      variant={variant}
      {...(confirmation === undefined
        ? { onClick: () => detached(run(action), "invoices.change-status") }
        : {})}
    >
      {children}
    </Button>
  );
  return confirmation === undefined ? (
    button
  ) : (
    <DestructiveConfirm
      {...confirmation}
      cancelLabel={t("common.cancel")}
      failureMessage={t("errors.actionFailed")}
      onConfirm={confirm}
      trigger={button}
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
  if (state.type !== "unconfirmed" && state.type !== "applied_unread") {
    return null;
  }
  return (
    <div className="flex items-center gap-2" role="alert">
      {state.type === "unconfirmed" ? (
        <span className="text-destructive text-sm">
          {t("billing.invoices.statusUnconfirmed")}
        </span>
      ) : (
        <span className="text-sm">{t("billing.invoices.statusOutOfDate")}</span>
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
