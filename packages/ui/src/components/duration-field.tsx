"use client";

import { useId, useState } from "react";

import { cn } from "../lib/utils";
import {
  durationText,
  durationWords,
  MAX_DAY_MINUTES,
  readDuration,
} from "./duration-field.logic";
import type { DurationProblem } from "./duration-field.logic";
import { Input } from "./input";
import type { InputProps } from "./input";

export type DurationFieldLabels = Record<DurationProblem, string> & {
  /** Ways to write a duration, shown while there is nothing to read. */
  hint: string;
};

type DurationFieldProps = {
  id?: string | undefined;
  "aria-label"?: string | undefined;
  autoFocus?: boolean | undefined;
  className?: string | undefined;
  disabled?: boolean | undefined;
  labels: DurationFieldLabels;
  locale: string;
  /** The longest duration the form takes; a longer stored one stays valid. */
  maxMinutes?: number;
  /** Gets 0 while the text is empty or cannot be read, never an older value. */
  onChange: (minutes: number) => void;
  size?: InputProps["size"] | undefined;
  /** Whole minutes; 0 while there is no duration. */
  value: number;
};

const draftOf = (minutes: number, locale: string) => ({
  minutes,
  /** The duration the text started from. */
  opened: minutes,
  text: durationText(minutes, locale),
});

/**
 * A duration in one field, typed as people write it, with what was understood
 * always in words below. A text that cannot be read stays as typed and says
 * why once the field is left.
 */
export const DurationField = ({
  "aria-label": ariaLabel,
  autoFocus,
  className,
  disabled,
  id,
  labels,
  locale,
  maxMinutes = MAX_DAY_MINUTES,
  onChange,
  size,
  value,
}: DurationFieldProps) => {
  const noteId = useId();
  const [typed, setTyped] = useState(() => draftOf(value, locale));
  const [typing, setTyping] = useState(false);
  // Once the form sets another duration, the text follows it.
  const draft = typed.minutes === value ? typed : draftOf(value, locale);

  const read = (text: string) =>
    readDuration(text, {
      locale,
      maxMinutes: Math.max(maxMinutes, draft.opened),
    });
  const reading = read(draft.text);
  const failed = reading.type === "problem" && !typing;
  const note = () => {
    if (reading.type === "minutes") {
      return durationWords(reading.minutes, locale);
    }
    return reading.type === "problem" && !typing
      ? labels[reading.problem]
      : labels.hint;
  };

  return (
    <div className={cn("flex min-w-0 flex-col gap-1.5", className)}>
      <Input
        aria-describedby={noteId}
        aria-invalid={failed || undefined}
        aria-label={ariaLabel}
        autoComplete="off"
        autoFocus={autoFocus}
        // Digits read left to right, but start where the label does.
        className="tabular-nums rtl:[&>input]:text-right"
        disabled={disabled}
        id={id}
        // A number pad has neither the colon nor the letters.
        inputMode="text"
        onBlur={() => setTyping(false)}
        onChange={(event) => {
          const text = event.currentTarget.value;
          const next = read(text);
          const minutes = next.type === "minutes" ? next.minutes : 0;
          setTyping(true);
          setTyped({ ...draft, minutes, text });
          if (minutes !== draft.minutes) {
            onChange(minutes);
          }
        }}
        {...(size !== undefined && { size })}
        spellCheck={false}
        value={draft.text}
      />
      <p
        aria-live="polite"
        className={cn(
          "text-xs",
          failed ? "text-destructive-foreground" : "text-muted-foreground",
        )}
        id={noteId}
      >
        {note()}
      </p>
    </div>
  );
};
