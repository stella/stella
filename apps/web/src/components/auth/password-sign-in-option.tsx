import { Button } from "@stll/ui/button";

import { PasswordSignInForm } from "./password-sign-in-form";
import { SignInMethodSwitch } from "./sign-in-panel-face.pending";

/**
 * Password sign-in standing in for the email step, with the way back to it.
 */
export const PasswordSignInOption = ({
  email,
  back,
  redirectTo,
}: {
  /** The address already typed in the email step. */
  email: string;
  /** Absent when the page has no email step to return to. */
  back: { label: string; onClick: () => void } | undefined;
  redirectTo: string;
}) => (
  <>
    <PasswordSignInForm
      autoFocus
      email={{ type: "typed", initial: email }}
      lastUsed={null}
      redirectTo={redirectTo}
    />
    {back && (
      <SignInMethodSwitch>
        <Button onClick={back.onClick} size="sm" type="button" variant="link">
          {back.label}
        </Button>
      </SignInMethodSwitch>
    )}
  </>
);
