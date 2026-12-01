import type { ComponentProps, ReactNode } from "react";

import { Button } from "@stll/ui/button";

type SignInOptionButtonProps = Pick<
  ComponentProps<typeof Button>,
  | "autoFocus"
  | "disabled"
  | "disabledReason"
  | "loading"
  | "onClick"
  | "variant"
> & {
  icon: ReactNode;
  label: ReactNode;
};

/**
 * Every sign-in option (single sign-on, each social provider, an
 * organization's provider) is this one button: one line at the same height,
 * width and type size, so the options read as one list.
 */
export const SignInOptionButton = ({
  icon,
  label,
  ...buttonProps
}: SignInOptionButtonProps) => (
  <Button
    {...buttonProps}
    className="w-full min-w-0 shrink items-center justify-center text-center"
    layout="wrap"
    size="lg"
    type="button"
  >
    {icon}
    <span className="min-w-0 text-center">{label}</span>
  </Button>
);
