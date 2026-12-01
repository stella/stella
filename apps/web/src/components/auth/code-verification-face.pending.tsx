import type { ComponentType, PropsWithChildren, ReactNode } from "react";

import { ButtonFace } from "@stll/ui/control-face";
import { InputOTPGroup, InputOTPSlotFace } from "@stll/ui/input-otp-face";

import { PendingText } from "@/components/pending-text";

export const AuthCodeSlots = ({
  length,
  Slot,
}: {
  length: number;
  Slot?: ComponentType<{ index: number }>;
}) => (
  <InputOTPGroup>
    {Array.from({ length }, (_, index) =>
      Slot ? (
        <Slot index={index} key={index} />
      ) : (
        <InputOTPSlotFace key={index} />
      ),
    )}
  </InputOTPGroup>
);

export const AuthCodeVerification = ({
  input,
  verify,
}: {
  input: ReactNode;
  verify: ReactNode;
}) => (
  <div className="mx-auto flex w-fit flex-col items-stretch gap-2">
    {input}
    {verify}
  </div>
);

export const AuthCodeVerificationPending = ({ length }: { length: number }) => (
  <AuthCodeVerification
    input={<AuthCodeSlots length={length} />}
    verify={
      <ButtonFace size="default" variant="default">
        <PendingText barClassName="w-9" id="common.verify" />
      </ButtonFace>
    }
  />
);

export const AuthCodeActionRow = ({ children }: PropsWithChildren) => (
  <div className="mt-3 flex justify-center">{children}</div>
);
