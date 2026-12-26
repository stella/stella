"use client";

import { useId, useRef, useState } from "react";

import { ClockIcon } from "../icons";
import { cn } from "../lib/utils";
import { Button } from "./button";
import {
  durationParts,
  durationText,
  durationWords,
  MAX_DAY_MINUTES,
  partsMinutes,
  readDuration,
} from "./duration-field.logic";
import type { DurationProblem } from "./duration-field.logic";
import type { InputProps } from "./input";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  InputGroupText,
} from "./input-group";
import { Popover, PopoverPanel, PopoverTrigger } from "./popover";

export type DurationFieldLabels = Record<DurationProblem, string> & {
  /** Ways to write a duration, shown while there is nothing to read. */
  hint: string;
  /** Names the button that opens hours and minutes, and what it opens. */
  pick: string;
  hours: string;
  minutes: string;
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
 * why once the field is left. The clock opens hours and minutes in two boxes
 * that write into the same text.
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
  const fieldRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [picking, setPicking] = useState(false);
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
  const write = (text: string) => {
    const next = read(text);
    const minutes = next.type === "minutes" ? next.minutes : 0;
    setTyped({ ...draft, minutes, text });
    if (minutes !== draft.minutes) {
      onChange(minutes);
    }
  };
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
    <div
      className={cn("flex min-w-0 flex-col gap-1.5", className)}
      ref={fieldRef}
    >
      <InputGroup>
        <InputGroupInput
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
            setTyping(true);
            write(event.currentTarget.value);
          }}
          ref={inputRef}
          {...(size !== undefined && { size })}
          spellCheck={false}
          value={draft.text}
        />
        <InputGroupAddon align="inline-end">
          <Popover onOpenChange={setPicking} open={picking}>
            <PopoverTrigger
              disabled={disabled}
              render={
                <Button
                  aria-label={labels.pick}
                  size="icon-xs"
                  type="button"
                  variant="ghost"
                />
              }
              tooltip={labels.pick}
            >
              <ClockIcon />
            </PopoverTrigger>
            {/* Below the reading, which has to stay in sight. */}
            <PopoverPanel
              align="end"
              anchor={fieldRef}
              aria-label={labels.pick}
              className="w-64"
              finalFocus={inputRef}
              padding="md"
            >
              <DurationPicker
                labels={labels}
                locale={locale}
                onDone={() => setPicking(false)}
                onPick={(minutes) => write(durationText(minutes, locale))}
                opened={reading.type === "minutes" ? reading.minutes : 0}
              />
            </PopoverPanel>
          </Popover>
        </InputGroupAddon>
      </InputGroup>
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

type DurationPickerProps = {
  labels: Pick<DurationFieldLabels, "hours" | "minutes">;
  locale: string;
  onDone: () => void;
  onPick: (minutes: number) => void;
  /** What the text says as the boxes open; 0 when it says nothing clear. */
  opened: number;
};

/** Lives only while it is open: the text it writes stays the one value. */
const DurationPicker = ({
  labels,
  locale,
  onDone,
  onPick,
  opened,
}: DurationPickerProps) => {
  const [parts, setParts] = useState(() => durationParts(opened, locale));
  return (
    <div className="grid grid-cols-2 gap-2">
      {(["hours", "minutes"] as const).map((part) => (
        <InputGroup key={part}>
          <InputGroupInput
            aria-label={labels[part]}
            autoComplete="off"
            className="tabular-nums"
            inputMode="numeric"
            // Not the control of the form field around it.
            nativeInput
            onChange={(event) => {
              const next = { ...parts, [part]: event.currentTarget.value };
              const minutes = partsMinutes(next, locale);
              if (minutes !== null) {
                setParts(next);
                onPick(minutes);
              }
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                onDone();
              }
            }}
            placeholder="0"
            value={parts[part]}
          />
          <InputGroupAddon align="inline-end">
            <InputGroupText>{labels[part]}</InputGroupText>
          </InputGroupAddon>
        </InputGroup>
      ))}
    </div>
  );
};
