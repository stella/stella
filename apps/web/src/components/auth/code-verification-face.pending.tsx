import type { ComponentType, ReactNode } from "react";

import { ButtonFace } from "@stll/ui/control-face";
import { InputOTPGroup, InputOTPSlotFace } from "@stll/ui/input-otp-face";

import { SignInHeading } from "@/components/auth/sign-in-panel-face.pending";
import { PendingText } from "@/components/pending-text";

export const AuthCodeSlots = ({
  length,
  Slot,
}: {
  length: number;
  Slot?: ComponentType<{ index: number }>;
}) => (
  <InputOTPGroup size="field">
    {Array.from({ length }, (_, index) =>
      Slot ? (
        <Slot index={index} key={index} />
      ) : (
        <InputOTPSlotFace key={index} />
      ),
    )}
  </InputOTPGroup>
);

/** The line above a code field, which describes that field. */
export const CODE_STEP_LINE_ID = "code-step-line";

type CodeStepLayoutProps = {
  /** Left out in a dialog, which has a title of its own. */
  title?: ReactNode;
  /** 1 where the step is the whole page. */
  level?: 1 | 2;
  /** Where the code comes from, or why it did not arrive. */
  line: ReactNode;
  /** The field and its main button. */
  entry: ReactNode;
  /** The quiet ways on: back to the address, another method. */
  choices: ReactNode;
  inbox?: ReactNode;
};

/**
 * The one step that asks for a code (from an email, an authenticator app or
 * the saved backup codes): title, one line, the field, the main button over
 * the full width, the quiet choices in one row, all on one start edge.
 */
export const CodeStepLayout = ({
  title,
  level = 2,
  line,
  entry,
  choices,
  inbox,
}: CodeStepLayoutProps) => (
  <div className="flex w-full max-w-md flex-col">
    {title === undefined ? (
      <p className="text-muted-foreground mb-3 text-sm" id={CODE_STEP_LINE_ID}>
        {line}
      </p>
    ) : (
      <SignInHeading
        level={level}
        line={line}
        lineId={CODE_STEP_LINE_ID}
        title={title}
      />
    )}
    <div className="mt-3 flex flex-col gap-3">{entry}</div>
    <div className="-mx-3 mt-3 flex flex-wrap items-center justify-between">
      {choices}
    </div>
    {inbox !== undefined && inbox !== null && (
      <div className="-mx-2.5 mt-2 flex justify-start">{inbox}</div>
    )}
  </div>
);

export const CodeEntryPending = ({ length }: { length: number }) => (
  <>
    <AuthCodeSlots length={length} />
    <ButtonFace className="w-full" size="lg" variant="default">
      <PendingText barClassName="w-9" id="common.verify" />
    </ButtonFace>
  </>
);
