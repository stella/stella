import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { InputOTP, InputOTPSlot } from "@stll/ui/input-otp";

import {
  AuthCodeSlots,
  CODE_STEP_LINE_ID,
} from "./code-verification-face.pending";

type CodeEntryProps = {
  length: number;
  value: string;
  pending: boolean;
  /** Why no code can be sent right now, as while a new one is on its way. */
  blocked?: string | undefined;
  onChange: (code: string) => void;
  /** Runs with a complete code: as its last digit arrives, or on Verify. */
  onSubmit: (code: string) => void;
};

/**
 * A code of a known number of digits, sent as soon as it is complete. While
 * one is being checked the digits stay as they are, so no second one is sent.
 */
export const CodeEntry = ({
  length,
  value,
  pending,
  blocked,
  onChange,
  onSubmit,
}: CodeEntryProps) => {
  const t = useTranslations();
  const waiting = pending || blocked !== undefined;
  const change = (code: string) => {
    if (!waiting) {
      onChange(code);
    }
  };
  return (
    <>
      <InputOTP
        aria-describedby={CODE_STEP_LINE_ID}
        aria-label={t("common.enterVerificationCode")}
        autoFocus
        containerClassName="w-full"
        maxLength={length}
        onChange={change}
        onComplete={(code: string) => {
          if (!waiting) {
            onChange(code);
            onSubmit(code);
          }
        }}
        value={value}
      >
        <AuthCodeSlots length={length} Slot={InputOTPSlot} />
      </InputOTP>
      <VerifyButton
        missing={
          blocked ??
          (value.length === length
            ? undefined
            : t("common.enterVerificationCode"))
        }
        onClick={() => onSubmit(value)}
        pending={pending}
      />
    </>
  );
};

export const VerifyButton = ({
  missing,
  pending,
  onClick,
}: {
  /** What the button still waits for, dimmed until then. */
  missing: ReactNode;
  pending: boolean;
  onClick: () => void;
}) => {
  const t = useTranslations();
  return (
    <Button
      className="w-full"
      disabled={pending || missing !== undefined}
      disabledReason={pending ? t("common.verifying") : missing}
      loading={pending}
      onClick={onClick}
      size="lg"
    >
      {t("common.verify")}
    </Button>
  );
};
