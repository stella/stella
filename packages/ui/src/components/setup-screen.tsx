import type { ReactNode } from "react";

import { cn } from "../lib/utils";
import { Button } from "./button";
import { SETUP_FOOTER_CLASS_NAME } from "./setup-frame";
import type { SetupAction, SetupSubmit } from "./setup-screen.shared";

export type { SetupAction, SetupSubmit } from "./setup-screen.shared";

type SetupFooterProps = {
  back?: SetupAction | undefined;
  /** Between Back and the actions, such as the dots of a step's screens. */
  children?: ReactNode;
  className?: string | undefined;
  /** What comes next: exactly one, always closing the row; null only while
   *  the step has nothing to go on with yet. */
  primary: SetupAction | SetupSubmit | null;
  /** The way around it, such as Skip. */
  secondary?: SetupAction | null | undefined;
};

/** A setup step's actions: Back, the way around, and the one main action,
 *  which closes the row on every screen. */
export const SetupFooter = ({
  back,
  children,
  className,
  primary,
  secondary,
}: SetupFooterProps) => (
  <div
    className={cn(SETUP_FOOTER_CLASS_NAME, className)}
    data-slot="setup-footer"
  >
    {back === undefined ? null : (
      <SetupActionButton action={back} className="-ms-3" kind="back" />
    )}
    <div className="flex flex-1 items-center justify-center gap-1.5">
      {children}
    </div>
    {secondary ? (
      <SetupActionButton action={secondary} kind="secondary" />
    ) : null}
    {primary === null ? null : (
      <SetupActionButton action={primary} kind="primary" />
    )}
  </div>
);

/** One of a screen's actions, drawn by what it is to the screen. */
export const SetupActionButton = ({
  action,
  className,
  kind,
  size,
}: {
  action: SetupAction | SetupSubmit;
  className?: string | undefined;
  kind: "back" | "primary" | "secondary";
  size?: "default" | "lg";
}) => (
  <Button
    className={className}
    data-step-action={kind}
    disabled={action.waitingFor !== undefined}
    disabledReason={action.waitingFor}
    icon={action.icon}
    loading={action.busy === true}
    onClick={"submits" in action ? undefined : action.onAct}
    size={size}
    type={"submits" in action ? "submit" : "button"}
    variant={kind === "primary" ? "default" : "ghost"}
  >
    {action.label}
  </Button>
);
