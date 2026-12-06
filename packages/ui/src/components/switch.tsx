"use client";

import { useId } from "react";
import type * as React from "react";

import { Switch as SwitchPrimitive } from "@base-ui/react/switch";

import { cn } from "../lib/utils";
import {
  SWITCH_ROOT_CLASS_NAME,
  SWITCH_ROOT_SIZE_CLASS_NAME,
  SWITCH_THUMB_CLASS_NAME,
  SWITCH_THUMB_POSITION_CLASS_NAME,
  type SwitchSize,
} from "./toggle-classes";
import { renderTooltipTrigger } from "./tooltip-trigger-helper";

// The thumb's size and how far it travels; the direction is the shared
// position class's.
const SWITCH_THUMB_SIZE_CLASS_NAME = {
  default:
    "size-4 data-checked:[--switch-thumb-offset:--spacing(4.5)] data-unchecked:[--switch-thumb-offset:--spacing(0.5)]",
  sm: "size-3 data-checked:[--switch-thumb-offset:--spacing(3.5)] data-unchecked:[--switch-thumb-offset:--spacing(0.5)]",
} as const satisfies Record<SwitchSize, string>;

type SwitchProps = SwitchPrimitive.Root.Props & {
  size?: SwitchSize | undefined;
  /**
   * Why the switch cannot be toggled right now, in the reader's terms.
   * Shown as a tooltip while `disabled` is true.
   */
  disabledReason?: React.ReactNode;
};

const Switch = ({
  className,
  disabled,
  disabledReason,
  size = "default",
  ...props
}: SwitchProps) => {
  const trigger = (
    <SwitchPrimitive.Root
      className={cn(
        SWITCH_ROOT_CLASS_NAME,
        SWITCH_ROOT_SIZE_CLASS_NAME[size],
        className,
      )}
      data-size={size}
      data-slot="switch"
      disabled={disabled}
      {...props}
    >
      <SwitchPrimitive.Thumb
        className={cn(
          SWITCH_THUMB_CLASS_NAME,
          SWITCH_THUMB_POSITION_CLASS_NAME,
          SWITCH_THUMB_SIZE_CLASS_NAME[size],
        )}
        data-slot="switch-thumb"
      />
    </SwitchPrimitive.Root>
  );

  return renderTooltipTrigger({
    keepTriggerMounted: disabledReason !== undefined,
    tooltip: disabled ? disabledReason : undefined,
    trigger,
  });
};

/**
 * A setting row: its label and an optional description at the start, the
 * switch at the end. The whole row is the label, so a click anywhere on it
 * flips the switch, and the row is at least 44px tall for touch. The
 * description is linked to the switch, so it is read after the name.
 */
const SwitchField = ({
  className,
  description,
  disabledReason,
  label,
  size,
  ...props
}: SwitchProps & {
  label: React.ReactNode;
  description?: React.ReactNode;
}) => {
  const descriptionId = useId();
  return (
    <label
      className={cn(
        "flex min-h-11 cursor-pointer items-center justify-between gap-4 py-2 has-data-disabled:cursor-not-allowed",
        className,
      )}
      data-slot="switch-field"
    >
      {/* The switch dims itself when disabled; the text dims beside it. */}
      <span className="flex min-w-0 flex-col gap-0.5 in-[label:has([data-disabled])]:opacity-64">
        <span className="text-foreground text-sm font-medium">{label}</span>
        {description === undefined ? null : (
          <span
            className="text-muted-foreground text-xs"
            data-slot="switch-field-description"
            id={descriptionId}
          >
            {description}
          </span>
        )}
      </span>
      <Switch
        aria-describedby={description === undefined ? undefined : descriptionId}
        disabledReason={disabledReason}
        size={size}
        {...props}
      />
    </label>
  );
};

export { Switch, SwitchField };
export type { SwitchProps, SwitchSize };
