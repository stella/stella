import type { ComponentProps, ReactNode } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";

import { ConfirmAction } from "@/features/billing/confirm-action";
import type {
  InvoiceTransition,
  InvoiceTransitionAction,
} from "@/lib/workspaces/mutations/invoices";

type InvoiceTransitionButtonProps = {
  transition: InvoiceTransition;
  action: InvoiceTransitionAction;
  children: ReactNode;
  variant?: ComponentProps<typeof Button>["variant"];
  size?: ComponentProps<typeof Button>["size"];
  /** Asked before the action runs. */
  confirmation?: string;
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
  const reasons = {
    idle: blockedReason,
    running: t("common.saving"),
    unconfirmed: t("billing.invoices.statusUnconfirmed"),
    applied_unread: t("billing.invoices.statusOutOfDate"),
  } satisfies Record<InvoiceTransition["state"]["type"], string | undefined>;
  const disabledReason = reasons[state.type];
  const button = (
    <Button
      disabled={disabledReason !== undefined}
      disabledReason={disabledReason}
      loading={state.type === "running" && state.action === action}
      size={size}
      variant={variant}
      {...(confirmation === undefined ? { onClick: () => run(action) } : {})}
    >
      {children}
    </Button>
  );
  return confirmation === undefined ? (
    button
  ) : (
    <ConfirmAction description={confirmation} onConfirm={() => run(action)}>
      {button}
    </ConfirmAction>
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
