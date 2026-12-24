"use client";

import * as React from "react";

import { MinusIcon } from "../icons";
import { cn } from "../lib/utils";
import { InputOTPSlotFace } from "./input-otp-face";

export { InputOTPGroup } from "./input-otp-face";

type InputOTPSlotState = {
  char: string | null;
  hasFakeCaret: boolean;
  isActive: boolean;
};

type InputOTPContextValue = {
  slots: readonly InputOTPSlotState[];
};

const InputOTPContext = React.createContext<InputOTPContextValue>({
  slots: [],
});

type InputOTPProps = Omit<
  React.ComponentProps<"input">,
  | "aria-label"
  | "children"
  | "defaultValue"
  | "maxLength"
  | "onChange"
  | "pattern"
  | "value"
> & {
  /** The slots draw the digits, so nothing visible names the input itself. */
  "aria-label": string;
  children?: React.ReactNode;
  containerClassName?: string | undefined;
  defaultValue?: string | undefined;
  maxLength: number;
  onChange?: ((value: string) => void) | undefined;
  onComplete?: ((value: string) => void) | undefined;
  pasteTransformer?: ((pasted: string) => string) | undefined;
  pattern?: string | RegExp | undefined;
  value?: string | undefined;
};

const compilePattern = (
  pattern: string | RegExp | undefined,
): RegExp | null => {
  if (pattern === undefined) {
    return null;
  }
  return typeof pattern === "string"
    ? new RegExp(pattern, "u")
    : new RegExp(pattern.source, pattern.flags);
};

const clampFullInputSelection = (
  input: HTMLInputElement,
  maxLength: number,
): { start: number; end: number } => {
  const length = input.value.length;
  let start = input.selectionStart ?? length;
  let end = input.selectionEnd ?? start;
  if (
    maxLength > 0 &&
    length === maxLength &&
    start === maxLength &&
    end === maxLength
  ) {
    start = maxLength - 1;
    end = maxLength;
    input.setSelectionRange(start, end);
  }
  return { start, end };
};

const InputOTP = ({
  autoComplete = "one-time-code",
  children,
  className,
  containerClassName,
  defaultValue = "",
  disabled,
  inputMode = "numeric",
  maxLength,
  onBlur,
  onChange,
  onComplete,
  onFocus,
  onKeyUp,
  onMouseUp,
  onPaste,
  onSelect,
  pasteTransformer,
  pattern,
  readOnly,
  value,
  ...props
}: InputOTPProps) => {
  const [uncontrolledValue, setUncontrolledValue] = React.useState(() =>
    defaultValue.slice(0, maxLength),
  );
  const currentValue = (value ?? uncontrolledValue).slice(0, maxLength);

  const [isFocused, setIsFocused] = React.useState(false);
  const [selection, setSelection] = React.useState<{
    start: number;
    end: number;
  }>({
    start: currentValue.length,
    end: currentValue.length,
  });

  const patternRegex = compilePattern(pattern);
  const patternAttribute =
    typeof pattern === "string" ? pattern : pattern?.source;

  const commitValue = (nextRaw: string): boolean => {
    const nextValue = nextRaw.slice(0, maxLength);
    if (
      nextValue.length > 0 &&
      patternRegex !== null &&
      !patternRegex.test(nextValue)
    ) {
      return false;
    }
    if (value === undefined) {
      setUncontrolledValue(nextValue);
    }
    onChange?.(nextValue);
    // Fire onComplete whenever a transition reaches maxLength (including after
    // a controlled parent clears the field externally and the same code is
    // re-entered), while avoiding duplicate calls when already at the same
    // completed value.
    if (nextValue.length === maxLength && nextValue !== currentValue) {
      onComplete?.(nextValue);
    }
    return true;
  };

  const syncSelection = (input: HTMLInputElement) => {
    setSelection(clampFullInputSelection(input, maxLength));
  };

  const contextValue = React.useMemo<InputOTPContextValue>(
    () => ({
      slots: Array.from({ length: maxLength }, (_, index) => {
        const char = currentValue.at(index) ?? null;
        const isRange = selection.start < selection.end;
        const isActive =
          isFocused &&
          (isRange
            ? index >= selection.start && index < selection.end
            : index === Math.min(selection.start, Math.max(0, maxLength - 1)));
        const hasFakeCaret = isFocused && isActive && char === null && !isRange;
        return { char, hasFakeCaret, isActive };
      }),
    }),
    [currentValue, isFocused, maxLength, selection.end, selection.start],
  );

  return (
    <InputOTPContext value={contextValue}>
      <div
        className={cn(
          "relative flex items-center gap-2 has-disabled:opacity-50",
          containerClassName,
        )}
        data-input-otp-container=""
        data-slot="input-otp"
      >
        {children}
        <input
          autoCapitalize="off"
          autoComplete={autoComplete}
          autoCorrect="off"
          className={cn(
            "absolute inset-0 size-full cursor-text opacity-0 disabled:cursor-not-allowed",
            className,
          )}
          data-input-otp=""
          dir="ltr"
          disabled={disabled}
          inputMode={inputMode}
          maxLength={maxLength}
          onBlur={(event) => {
            setIsFocused(false);
            onBlur?.(event);
          }}
          onChange={(event) => {
            const accepted = commitValue(event.currentTarget.value);
            if (accepted) {
              syncSelection(event.currentTarget);
            }
          }}
          onFocus={(event) => {
            setIsFocused(true);
            syncSelection(event.currentTarget);
            onFocus?.(event);
          }}
          onKeyUp={(event) => {
            syncSelection(event.currentTarget);
            onKeyUp?.(event);
          }}
          onMouseUp={(event) => {
            const input = event.currentTarget;
            if (maxLength > 0) {
              const rect = input.getBoundingClientRect();
              if (
                rect.width > 0 &&
                event.clientX >= rect.left &&
                event.clientX <= rect.right
              ) {
                const ratio = (event.clientX - rect.left) / rect.width;
                const rawIndex = Math.min(
                  maxLength - 1,
                  Math.max(0, Math.floor(ratio * maxLength)),
                );
                const targetIndex = Math.min(rawIndex, currentValue.length);
                if (targetIndex < currentValue.length) {
                  input.setSelectionRange(targetIndex, targetIndex + 1);
                  setSelection({ start: targetIndex, end: targetIndex + 1 });
                } else {
                  input.setSelectionRange(targetIndex, targetIndex);
                  setSelection({ start: targetIndex, end: targetIndex });
                }
                onMouseUp?.(event);
                return;
              }
            }
            syncSelection(input);
            onMouseUp?.(event);
          }}
          onPaste={(event) => {
            onPaste?.(event);
            if (
              event.defaultPrevented ||
              disabled === true ||
              readOnly === true ||
              pasteTransformer === undefined
            ) {
              return;
            }
            event.preventDefault();
            const pasted = pasteTransformer(
              event.clipboardData.getData("text/plain"),
            );
            const input = event.currentTarget;
            const start = input.selectionStart ?? currentValue.length;
            const end = input.selectionEnd ?? start;
            const merged =
              currentValue.slice(0, start) + pasted + currentValue.slice(end);
            if (!commitValue(merged)) {
              return;
            }
            const nextLength = Math.min(merged.length, maxLength);
            const nextCaret = Math.min(start + pasted.length, maxLength);
            if (
              nextLength === maxLength &&
              nextCaret === maxLength &&
              maxLength > 0
            ) {
              input.setSelectionRange(maxLength - 1, maxLength);
              setSelection({ start: maxLength - 1, end: maxLength });
            } else {
              input.setSelectionRange(nextCaret, nextCaret);
              setSelection({ start: nextCaret, end: nextCaret });
            }
          }}
          onSelect={(event) => {
            syncSelection(event.currentTarget);
            onSelect?.(event);
          }}
          pattern={patternAttribute}
          readOnly={readOnly}
          spellCheck={false}
          value={currentValue}
          {...props}
        />
      </div>
    </InputOTPContext>
  );
};

const InputOTPSlot = ({
  index,
  className,
  ...props
}: React.ComponentProps<"div"> & {
  index: number;
}) => {
  const inputOTPContext = React.use(InputOTPContext);
  const { char, hasFakeCaret, isActive } = inputOTPContext.slots[index] ?? {};

  return (
    <InputOTPSlotFace className={className} data-active={isActive} {...props}>
      {char}
      {hasFakeCaret && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <div className="animate-caret-blink bg-foreground h-4 w-px" />
        </div>
      )}
    </InputOTPSlotFace>
  );
};

const InputOTPSeparator = ({ ...props }: React.ComponentProps<"div">) => (
  <div data-slot="input-otp-separator" role="separator" {...props}>
    <MinusIcon />
  </div>
);

export { InputOTP, InputOTPSlot, InputOTPSeparator };
