"use client";

import { lazy, Suspense } from "react";
import type * as React from "react";

import { Popover as PopoverPrimitive } from "@base-ui/react/popover";

import { CheckIcon } from "../icons";
import {
  optionColors,
  paletteColorOf,
  paletteColors,
} from "../lib/option-color";
import { OVERLAY_LAYER_CLASS_NAMES } from "../lib/overlay-layer";
import { ANCHORED_POPUP_MOTION } from "../lib/overlay-motion";
import { cn } from "../lib/utils";
import {
  checkIconColorClassNames,
  isLightHex,
  looksLikeHex,
} from "./color-swatch";
import type { HexColorPickerLabels } from "./hex-color-picker";

const InlineColorPicker = lazy(async () => import("./inline-color-picker"));

type CustomColor = HexColorPickerLabels & {
  /** Last non-preset colour for this palette, in six hex digits. */
  lastValue: string | null;
  /** Return to an active editor when the popup closes. */
  finalFocus?: React.RefObject<HTMLElement | null>;
  more: string;
  customHex: string;
};

type InlineSize = "default" | "sm";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type ColorPreset = {
  label: string;
  /** Value emitted on select (e.g. "red" or "FF0000") */
  value: string;
  /** CSS color for the swatch (e.g. "var(--option-red)" or "#FF0000").
   *  Falls back to `#${value}` when omitted. */
  color?: string;
};

/** A "no color" button that is shown carries its own label. */
type ColorPickerClearProps =
  | { onClear?: undefined; clearLabel?: never }
  | { onClear: () => void; clearLabel: string };

type ColorPickerProps = ColorPickerClearProps & {
  /** Currently selected value. A colour picked before the palette existed
   * matches no preset and shows as none selected. */
  value?: string | undefined;
  /** Called with the preset value on selection. */
  onSelect?: (value: string) => void;
  /** Color presets with labels; label DEFAULT_PRESETS for the curated set. */
  presets: ColorPreset[];
  /** Grid columns (default 9) */
  columns?: number;
  /**
   * The popover trigger: one focusable element (normally a named button)
   * that becomes the trigger itself, so the picker never wraps it in a
   * second, unnamed button.
   */
  trigger: React.ReactElement;
  /**
   * Whether `trigger` renders a native `<button>` (default). Pass `false`
   * only for a non-button element; Base UI then gives it button semantics.
   */
  nativeButton?: boolean;
  /** Popover placement side */
  side?: "top" | "bottom" | "left" | "right";
  /** Popover placement alignment */
  align?: "start" | "center" | "end";
  className?: string;
};

type ColorPickerContentBaseProps = {
  value?: string | undefined;
  onSelect?: ((value: string) => void) | undefined;
  presets: ColorPreset[];
};

type ColorPickerContentProps = ColorPickerContentBaseProps &
  (
    | (ColorPickerClearProps & {
        columns: number;
        /** Popover content closes on preset selection. */
        presentation?: "popover";
        custom?: never;
        size?: never;
      })
    | {
        columns?: never;
        onClear?: never;
        clearLabel?: never;
        /** Inline content stays mounted. */
        presentation: "inline";
        size?: InlineSize;
        /** Picture ink only. Preset values and onSelect use six hex digits without #. */
        custom?: CustomColor;
      }
  );

// ---------------------------------------------------------------------------
// Default presets: the sky palette and gray, as semantic CSS variables. Each is
// keyed by `name`; the consumer supplies the label in its own language.
// ---------------------------------------------------------------------------

const DEFAULT_PRESETS = paletteColors.map((name) => ({
  name,
  value: name,
  color: `var(--option-${name})`,
}));

/** For the options of a list: the palette, then red, amber and green. */
const OPTION_PRESETS = optionColors.map((name) => ({
  name,
  value: name,
  color: `var(--option-${name})`,
}));

type PresetColorName = (typeof OPTION_PRESETS)[number]["name"];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** CSS color to render for a preset swatch. */
const swatchColor = (preset: ColorPreset) => preset.color ?? `#${preset.value}`;

const ColorSwatch = ({
  cssColor,
  selected,
  label,
  isLight,
  onClick,
}: {
  cssColor: string;
  selected: boolean;
  label: string;
  isLight: boolean;
  onClick: () => void;
}) => {
  const swatch = (
    <button
      aria-label={label}
      aria-pressed={selected}
      className={cn(
        "hover:border-foreground relative flex size-6 items-center justify-center rounded-md border transition-transform hover:scale-115 sm:size-5",
        selected
          ? "border-foreground ring-ring-soft ring-1"
          : "border-border-subtle",
        isLight && !selected && "border-border",
      )}
      onClick={onClick}
      style={{ backgroundColor: cssColor }}
      type="button"
    >
      {selected && (
        <CheckIcon
          className={cn(
            "pointer-events-none",
            "size-3 sm:size-2.5",
            checkIconColorClassNames[isLight ? "light" : "dark"],
          )}
        />
      )}
    </button>
  );

  return <PopoverPrimitive.Close render={swatch} />;
};

const ColorPickerContent = (props: ColorPickerContentProps) => {
  const { value, onSelect, onClear, clearLabel, presets } = props;
  // A name no longer offered marks the swatch it is painted as.
  const selectedValue =
    value === undefined || presets.some((preset) => preset.value === value)
      ? value
      : (paletteColorOf(value) ?? value);
  if (props.presentation === "inline") {
    return (
      <Suspense
        fallback={
          <div aria-hidden className={props.size === "sm" ? "h-5" : "h-11"} />
        }
      >
        <InlineColorPicker {...props} value={selectedValue} />
      </Suspense>
    );
  }

  return (
    <div className="flex flex-col gap-1.5" data-slot="color-picker">
      {/* No Color — full-width text button */}
      {onClear && (
        <PopoverPrimitive.Close
          render={
            <button
              className="text-muted-foreground hover:bg-accent hover:text-accent-foreground text-2xs flex h-6 w-full items-center gap-1.5 rounded-sm px-1"
              onClick={onClear}
              type="button"
            />
          }
        >
          <span className="bg-popover border-border relative flex size-4 items-center justify-center rounded-sm border">
            <span className="bg-destructive absolute h-px w-[140%] rotate-[-45deg]" />
          </span>
          {clearLabel}
        </PopoverPrimitive.Close>
      )}

      {/* Preset grid */}
      <div
        className="grid gap-0.5"
        role="grid"
        style={{
          gridTemplateColumns: `repeat(${props.columns}, minmax(0, 1fr))`,
        }}
      >
        {presets.map((preset) => (
          <ColorSwatch
            key={preset.value}
            cssColor={swatchColor(preset)}
            isLight={looksLikeHex(preset.value) && isLightHex(preset.value)}
            label={preset.label}
            onClick={() => onSelect?.(preset.value)}
            selected={selectedValue === preset.value}
          />
        ))}
      </div>
    </div>
  );
};

// ---------------------------------------------------------------------------
// ColorPicker (public)
// ---------------------------------------------------------------------------

const ColorPicker = ({
  value,
  onSelect,
  presets,
  columns = 9,
  nativeButton = true,
  trigger,
  side = "bottom",
  align = "start",
  className,
  ...clear
}: ColorPickerProps) => (
  <PopoverPrimitive.Root>
    <PopoverPrimitive.Trigger
      data-slot="color-picker-trigger"
      nativeButton={nativeButton}
      render={trigger}
    />
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Positioner
        align={align}
        className={OVERLAY_LAYER_CLASS_NAMES.popup}
        side={side}
        sideOffset={4}
      >
        <PopoverPrimitive.Popup
          className={cn(
            "bg-popover text-popover-foreground shadow-popup before:shadow-edge origin-(--transform-origin) rounded-lg border p-2 transition-[scale,opacity] not-dark:bg-clip-padding before:pointer-events-none before:absolute before:inset-0 before:rounded-[calc(var(--radius-lg)-1px)] data-starting-style:opacity-0",
            ANCHORED_POPUP_MOTION.enter,
            className,
          )}
          data-slot="color-picker-popup"
        >
          <ColorPickerContent
            {...clear}
            columns={columns}
            onSelect={onSelect}
            presets={presets}
            value={value}
          />
        </PopoverPrimitive.Popup>
      </PopoverPrimitive.Positioner>
    </PopoverPrimitive.Portal>
  </PopoverPrimitive.Root>
);

export {
  ColorPicker,
  ColorPickerContent,
  DEFAULT_PRESETS,
  OPTION_PRESETS,
  type ColorPickerContentProps,
  type ColorPickerProps,
  type ColorPreset,
  type PresetColorName,
};
