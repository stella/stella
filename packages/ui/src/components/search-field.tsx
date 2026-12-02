"use client";

import type * as React from "react";

import { XIcon } from "../icons";
import { CONTROL_SIZE } from "../lib/control-size";
import { cn } from "../lib/utils";
import { Button } from "./button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "./input-group";

type SearchFieldProps = Omit<
  React.ComponentProps<typeof InputGroupInput>,
  "onChange" | "type" | "value"
> & {
  value: string;
  onValueChange: (value: string) => void;
  /** Accessible name of the clear button; the package ships no copy. */
  clearLabel: string;
  disabledReason?: string | undefined;
  /** Class for the outer group (width, margins). */
  groupClassName?: string;
};

/**
 * Filter-as-you-type search box: leading magnifier, clear button once there is
 * a query, and Escape clears before it blurs. The caller owns the query state
 * and the matching; keep matching local and instant for lists under a few
 * hundred rows.
 *
 * On a phone a field that stands on its own grows to a finger's 44px. A
 * `size="sm"` field sits in a toolbar row beside `xs` buttons, so it keeps its
 * compact height there: at 44px it would fill the row from border to border.
 * Under a coarse pointer it reaches 44px all the same, through an invisible
 * area above and below the drawn field (never to the sides, where the row's
 * buttons sit) that focuses the input.
 */
const COMPACT_TOUCH_TARGET_CLASS =
  "isolate pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:top-1/2 pointer-coarse:after:-z-10 pointer-coarse:after:min-h-11 pointer-coarse:after:-translate-y-1/2";

/** A press on the group's own area, outside its input and buttons, types. */
const focusInputOnGroupPress = (event: React.MouseEvent<HTMLDivElement>) => {
  if (event.target !== event.currentTarget) {
    return;
  }
  event.preventDefault();
  event.currentTarget.querySelector("input")?.focus();
};

const SearchField = ({
  value,
  onValueChange,
  clearLabel,
  disabledReason,
  groupClassName,
  className,
  onKeyDown,
  size = CONTROL_SIZE.default,
  ...props
}: SearchFieldProps) => (
  <InputGroup
    className={cn(
      size === CONTROL_SIZE.sm
        ? COMPACT_TOUCH_TARGET_CLASS
        : "min-h-11 sm:min-h-0",
      groupClassName,
    )}
    onMouseDown={focusInputOnGroupPress}
  >
    <InputGroupInput
      autoComplete="off"
      spellCheck={false}
      {...props}
      className={cn(
        size !== CONTROL_SIZE.sm && "max-sm:h-11 max-sm:leading-11",
        className,
      )}
      size={size}
      onChange={(event) => {
        onValueChange(event.target.value);
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape" && value.length > 0) {
          event.preventDefault();
          event.stopPropagation();
          onValueChange("");
        }
        onKeyDown?.(event);
      }}
      type="search"
      value={value}
    />
    {value.length > 0 && (
      <InputGroupAddon align="inline-end">
        <Button
          aria-label={clearLabel}
          // A disabled field cannot be edited, so it cannot be cleared either.
          disabled={props.disabled}
          disabledReason={disabledReason}
          onClick={() => {
            onValueChange("");
          }}
          size="icon-xs"
          type="button"
          variant="ghost"
        >
          <XIcon />
        </Button>
      </InputGroupAddon>
    )}
  </InputGroup>
);

export { SearchField };
export type { SearchFieldProps };
