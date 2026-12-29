"use client";

import { useId, useMemo, useRef } from "react";
import type { ReactNode, RefObject } from "react";

import { useKeyedState } from "../effects/effects";
import { containedEventHandler } from "../hooks/use-contained-handler";
import { cn } from "../lib/utils";
import { dateReader } from "./date-field.logic";
import type { DatePickerPopoverProps } from "./date-picker-popover";
import { InputGroup, InputGroupAddon, InputGroupInput } from "./input-group";

type DateFieldProps = DatePickerPopoverProps & {
  date: string;
  today: string;
  locale: string;
  children: (controls: {
    input: RefObject<HTMLInputElement | null>;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onChange: (next: string | null) => void;
  }) => ReactNode;
};

type Draft = { text: string; editing: boolean };

type DateReader = ReturnType<typeof dateReader>;

export const dateInputProblem = (
  reading: ReturnType<DateReader["read"]> | null,
  {
    fieldLabels,
    hideClear,
    minDate,
    maxDate,
    isDateDisabled,
    outOfRangeLabel,
  }: DatePickerPopoverProps,
) => {
  if (!reading) {
    return null;
  }
  const invalid = fieldLabels?.invalid ?? "Enter a valid date.";
  if (reading.type === "empty") {
    return hideClear ? invalid : null;
  }
  if (reading.type === "invalid") {
    return invalid;
  }
  if (reading.type === "monthLimit") {
    return fieldLabels?.monthLimit(reading) ?? invalid;
  }
  const next = reading.value;
  return (minDate && next < minDate) ||
    (maxDate && next > maxDate) ||
    isDateDisabled?.(next)
    ? (outOfRangeLabel ?? "Choose a date within the allowed range.")
    : null;
};

/** The owning form only receives a calendar day. A partial or refused edit
 * lives here until corrected, cancelled or replaced from the calendar. A host
 * whose field can leave the page keeps it through `onDraftTextChange`. */
export const DateField = (props: DateFieldProps) => {
  const {
    date,
    today,
    yearlessDate,
    locale,
    children,
    fieldLabels,
    disabled,
    id,
    labelledBy,
    dateInputLabel,
    placeholderLabel,
    draftText,
    onDraftTextChange,
    onChange,
    onOpenChange,
    open,
    defaultOpen,
    className,
    isOverdue,
    overdueLabel,
  } = props;
  const input = useRef<HTMLInputElement>(null);
  const noteId = useId();
  const [picking, setPicking] = useKeyedState(
    Boolean(disabled),
    defaultOpen ?? false,
  );
  const [active, setActive] = useKeyedState<Draft | null>(
    date,
    draftText === undefined ? null : { text: draftText, editing: false },
  );
  const language = fieldLabels?.language ?? locale;
  const reader = useMemo(
    () => dateReader(locale, language),
    [locale, language],
  );
  const text = active?.text ?? (date ? reader.format(date) : "");
  const reading = active ? reader.read(active.text, today, yearlessDate) : null;
  const error = dateInputProblem(reading, props);
  const failed = error !== null && !active?.editing;
  const showPicker = (next: boolean) => {
    setPicking(next);
    onOpenChange?.(next);
  };
  const discard = () => {
    setActive(null);
    onDraftTextChange?.(null);
  };
  const commit = () => {
    if (!active || !reading || disabled) {
      return;
    }
    if (error !== null) {
      setActive({ ...active, editing: false });
      return;
    }
    const next = reading.type === "date" ? reading.value : null;
    discard();
    if ((next ?? "") !== date) {
      onChange(next);
    }
  };
  const note = () => {
    if (failed) {
      return error;
    }
    if (!text) {
      return fieldLabels?.hint ?? "For example 3/4 or tomorrow";
    }
    if (reading?.type === "date") {
      return reader.format(reading.value);
    }
    return isOverdue ? overdueLabel : null;
  };
  return (
    <div className={cn("flex min-w-0 flex-col gap-1.5", className)}>
      <InputGroup
        className="[&:dir(rtl)_input]:text-right"
        onFocus={containedEventHandler((event) => {
          if (event.target instanceof HTMLInputElement) {
            event.target.select();
          }
        })}
      >
        <InputGroupInput
          ref={input}
          id={id}
          aria-labelledby={labelledBy}
          aria-label={
            labelledBy || id ? undefined : (dateInputLabel ?? placeholderLabel)
          }
          aria-describedby={noteId}
          aria-invalid={failed || undefined}
          data-date-draft={active ? "" : undefined}
          autoComplete="off"
          spellCheck={false}
          className={cn("tabular-nums", isOverdue && "text-destructive")}
          disabled={disabled}
          value={text}
          onChange={(event) => {
            const typed = event.currentTarget.value;
            setActive({ text: typed, editing: true });
            onDraftTextChange?.(typed);
          }}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) {
              return;
            }
            if (event.key === "Escape" && active) {
              event.preventDefault();
              event.stopPropagation();
              discard();
            } else if (event.key === "Enter") {
              event.preventDefault();
              event.stopPropagation();
              commit();
            } else if (event.key === "ArrowDown" && event.altKey) {
              event.preventDefault();
              commit();
              showPicker(true);
            }
          }}
        />
        <InputGroupAddon align="inline-end">
          {children({
            input,
            open: !disabled && (open ?? picking),
            onOpenChange: showPicker,
            onChange: (next) => {
              if (disabled) {
                return;
              }
              discard();
              showPicker(false);
              onChange(next);
            },
          })}
        </InputGroupAddon>
      </InputGroup>
      <p
        id={noteId}
        role={failed ? "alert" : undefined}
        aria-live="polite"
        className={cn(
          "min-h-4 text-xs",
          failed || (isOverdue && !active)
            ? "text-destructive-foreground"
            : "text-muted-foreground",
        )}
      >
        {note()}
      </p>
    </div>
  );
};
