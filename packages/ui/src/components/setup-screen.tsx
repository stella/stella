import type { ReactNode } from "react";

import { ArrowLeftIcon } from "../icons";
import { Button } from "./button";
import { DirectionalIcon } from "./directional-icon";
import { SetupFooterRow } from "./setup-frame";
import type {
  SetupAction,
  SetupSkip,
  SetupSubmit,
} from "./setup-screen.shared";

export type { SetupAction, SetupSubmit } from "./setup-screen.shared";

type SetupFooterProps = {
  /** The way back; the footer draws its arrow. */
  back?: Omit<SetupAction, "icon"> | undefined;
  /** Between Back and the actions, such as the dots of a step's screens. */
  children?: ReactNode;
  className?: string | undefined;
  /** What comes next: exactly one, always closing the row; null only while
   *  the step has nothing to go on with yet. A step nobody has to answer
   *  skips here until there is something to save, and never beside it. */
  primary: SetupAction | SetupSkip | SetupSubmit | null;
  /** Another way on, such as the browser instead of the app. */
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
  <SetupFooterRow className={className}>
    {back === undefined ? null : (
      <SetupActionButton
        action={{ ...back, icon: <DirectionalIcon icon={ArrowLeftIcon} /> }}
        className="-ms-3"
        kind="back"
      />
    )}
    {back === undefined && (children ?? null) === null ? null : (
      <div className="flex flex-1 items-center justify-center gap-1.5">
        {children}
      </div>
    )}
    {secondary ? (
      <SetupActionButton action={secondary} kind="secondary" />
    ) : null}
    {primary === null ? null : (
      <SetupActionButton action={primary} kind="primary" />
    )}
  </SetupFooterRow>
);

/** One of a screen's actions, drawn by what it is to the screen. */
export const SetupActionButton = ({
  action,
  className,
  kind,
  size,
}: {
  action: SetupAction | SetupSkip | SetupSubmit;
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
    variant={actionVariant(kind, "skips" in action)}
  >
    {action.label}
  </Button>
);

/** What saves an answer is filled; going on without one stands back, so the
 *  question leads. */
const actionVariant = (
  kind: "back" | "primary" | "secondary",
  isSkip: boolean,
) => {
  if (kind !== "primary") {
    return "ghost";
  }
  return isSkip ? "outline" : "default";
};
