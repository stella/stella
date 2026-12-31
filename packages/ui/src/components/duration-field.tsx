"use client";

import { useId, useRef, useState } from "react";

import { ClockIcon } from "../icons";
import { cn } from "../lib/utils";
import { Button } from "./button";
import {
  durationParts,
  durationText,
  durationWords,
  isDurationPart,
  MAX_DAY_MINUTES,
  partsMinutes,
  readDuration,
} from "./duration-field.logic";
import type { DurationProblem, DurationReading } from "./duration-field.logic";
import type { InputProps } from "./input";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  InputGroupText,
} from "./input-group";
import { Popover, PopoverPanel, PopoverTrigger } from "./popover";

export { MAX_DAY_MINUTES };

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
  /** The longest duration the form takes. */
  maxMinutes?: number | undefined;
  /** Gets 0 while the text is empty or cannot be read, never an older value.
   *  The form keeps the text too, so it outlives the field. */
  onChange: (minutes: number, text: string) => void;
  /** Whether the line below stays free while the text needs no reading.
   *  `released` lets what follows move as someone types, so it is only for a
   *  form whose buttons stand apart from its scrolling fields. */
  readingSpace?: "kept" | "released" | undefined;
  size?: InputProps["size"] | undefined;
  /** The duration of an entry that exists; it stays valid over the limit. */
  storedMinutes?: number | undefined;
  /** What was typed for `value`; null while nothing was. */
  text: string | null;
  /** Whole minutes; 0 while there is no duration. */
  value: number;
};

/**
 * A duration in one field, typed as people write it, with what was understood
 * in words below, unless the text already is that duration as written here:
 * then only a screen reader gets the words. A text that cannot be read stays as typed and says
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
  readingSpace = "kept",
  size,
  storedMinutes,
  text: typed,
  value,
}: DurationFieldProps) => {
  const noteId = useId();
  const fieldRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [picking, setPicking] = useState(false);
  const [typing, setTyping] = useState(false);

  const read = (text: string) =>
    readDuration(text, { locale, maxMinutes, storedMinutes });
  const minutesOf = (text: string) => {
    const next = read(text);
    return next.type === "minutes" ? next.minutes : 0;
  };
  // Once the form sets another duration, the text follows it.
  const isTyped = typed !== null && (value === 0 || minutesOf(typed) === value);
  const text = isTyped ? typed : durationText(value, locale);
  const parsed = read(text);
  // A clock box accepts digits only. Its rejected text can still look like
  // a valid duration to the more permissive free-text reader.
  const reading: DurationReading =
    value === 0 && parsed.type === "minutes"
      ? { type: "problem", problem: "unclear" }
      : parsed;
  const write = (next: string) => onChange(minutesOf(next), next);
  const failed = reading.type === "problem" && !typing;
  const repeatsText =
    reading.type === "minutes" &&
    text.trim() === durationText(reading.minutes, locale);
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
      <InputGroup className="[&:dir(rtl)_input]:text-right">
        <InputGroupInput
          aria-describedby={noteId}
          aria-invalid={failed || undefined}
          aria-label={ariaLabel}
          autoComplete="off"
          autoFocus={autoFocus}
          // Digits read left to right, but start where the label does.
          className="tabular-nums"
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
          value={text}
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
              className="w-72"
              finalFocus={inputRef}
              padding="md"
            >
              <DurationPicker
                labels={labels}
                locale={locale}
                onDone={() => setPicking(false)}
                onInvalidPart={(raw) => onChange(0, raw)}
                onPick={write}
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
          repeatsText &&
            (readingSpace === "kept" ? "opacity-0 select-none" : "sr-only"),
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
  onInvalidPart: (text: string) => void;
  onPick: (text: string) => void;
  /** What the text says as the boxes open; 0 when it says nothing clear. */
  opened: number;
};

/** Lives only while it is open: the text it writes stays the one value. */
const DurationPicker = ({
  labels,
  locale,
  onDone,
  onInvalidPart,
  onPick,
  opened,
}: DurationPickerProps) => {
  const [parts, setParts] = useState(() => durationParts(opened, locale));
  return (
    <div className="grid grid-cols-2 gap-2">
      {(["hours", "minutes"] as const).map((part) => (
        <InputGroup key={part}>
          <InputGroupInput
            aria-invalid={!isDurationPart(parts[part], locale) || undefined}
            aria-label={labels[part]}
            autoComplete="off"
            className="tabular-nums"
            inputMode="numeric"
            // Not the control of the form field around it.
            nativeInput
            onChange={(event) => {
              const next = { ...parts, [part]: event.currentTarget.value };
              const minutes = partsMinutes(next, locale);
              setParts(next);
              // Boxes that say no duration leave none behind, and the text
              // shows why.
              if (minutes === null) {
                onInvalidPart(`${next.hours}:${next.minutes}`);
              } else {
                onPick(durationText(minutes, locale));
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
