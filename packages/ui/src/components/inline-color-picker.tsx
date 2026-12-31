"use client";
import { lazy, Suspense, useRef, useState } from "react";

import { CheckIcon, PlusIcon } from "../icons";
import { cn } from "../lib/utils";
import type { ColorPickerContentProps } from "./color-picker";
import {
  checkIconColorClassNames,
  isLightHex,
  looksLikeHex,
} from "./color-swatch";
import { Input } from "./input";
import { Popover, PopoverPopup, PopoverTrigger } from "./popover";

const HexColorPicker = lazy(async () => {
  const module = await import("./hex-color-picker");
  return { default: module.HexColorPicker };
});

type InlineProps = Extract<ColorPickerContentProps, { presentation: "inline" }>;
type InlineSize = NonNullable<InlineProps["size"]>;
type CustomColor = NonNullable<InlineProps["custom"]>;

const inlineSwatch = (size: InlineSize) =>
  cn(
    "ring-offset-popover relative grid shrink-0 place-items-center rounded-full border ring-offset-2 outline-none focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-64",
    size === "sm"
      ? "focus-visible:outline-ring enabled:[&:hover:not(:active)]:border-foreground-muted enabled:active:border-foreground size-5 focus-visible:outline-2 focus-visible:outline-offset-2"
      : "size-11 transition-transform hover:scale-105",
  );

const InlineCheck = ({
  size,
  cssColor,
}: {
  size: InlineSize;
  cssColor: string;
}) => {
  if (size === "default") {
    return (
      <CheckIcon className="bg-background/88 text-foreground pointer-events-none size-5 rounded-full p-0.5 shadow-sm" />
    );
  }
  if (!/^#[a-fA-F0-9]{6}$/u.test(cssColor)) {
    return (
      <CheckIcon
        className="pointer-events-none size-3.5 stroke-3"
        ref={(icon) => {
          if (!icon?.parentElement) {
            return;
          }
          // Resolve inherited variables and convert non-sRGB colours such as oklch.
          const canvas = document.createElement("canvas");
          canvas.width = 1;
          canvas.height = 1;
          const context = canvas.getContext("2d");
          if (context) {
            context.fillStyle = getComputedStyle(
              icon.parentElement,
            ).backgroundColor;
            context.fillRect(0, 0, 1, 1);
            const [red = 0, green = 0, blue = 0] = context.getImageData(
              0,
              0,
              1,
              1,
            ).data;
            icon.style.color = prefersBlackTick(red, green, blue)
              ? "var(--color-black)"
              : "var(--color-white)";
          }
        }}
      />
    );
  }
  const channel = (offset: number) =>
    Number.parseInt(cssColor.slice(offset, offset + 2), 16);
  return (
    <CheckIcon
      className={cn(
        "pointer-events-none size-3.5 stroke-3",
        checkIconColorClassNames[
          prefersBlackTick(channel(1), channel(3), channel(5))
            ? "light"
            : "dark"
        ],
      )}
    />
  );
};

const prefersBlackTick = (red: number, green: number, blue: number) => {
  // A disc would cover most of a compact swatch. Compare WCAG contrast
  // against both black and white using linear sRGB luminance.
  const channel = (component: number) => {
    const value = component / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  const luminance =
    0.2126 * channel(red) + 0.7152 * channel(green) + 0.0722 * channel(blue);
  const black = (luminance + 0.05) / 0.05;
  const white = 1.05 / (luminance + 0.05);
  return black >= white;
};

const isShortHex = (value: string) => /^[a-fA-F0-9]{3}$/u.test(value);
const expandHex = (value: string) => value.replace(/./gu, "$&$&");

const CustomColorControls = ({
  labels,
  hex,
  input,
  onChange,
}: {
  labels: CustomColor;
  hex: string;
  input: string;
  onChange: (value: string, commit?: boolean) => void;
}) => (
  <div className="flex flex-col gap-2" dir="ltr">
    <Suspense fallback={<div aria-hidden className="h-36" />}>
      <HexColorPicker color={hex} labels={labels} onChange={onChange} />
    </Suspense>
    <div className="flex items-center gap-2">
      <span className="text-muted-foreground text-xs">#</span>
      <Input
        aria-label={labels.customHex}
        aria-invalid={!looksLikeHex(input) && !isShortHex(input)}
        dir="ltr"
        onChange={(event) =>
          onChange(
            event.currentTarget.value,
            event.nativeEvent instanceof InputEvent &&
              event.nativeEvent.inputType === "insertFromPaste",
          )
        }
        size="sm"
        value={input}
      />
      <span
        className="size-6 shrink-0 rounded-sm border"
        style={{ backgroundColor: `#${hex}` }}
      />
    </div>
  </div>
);

const InlineCustomColor = ({
  labels,
  onSelect,
  presets,
  size,
  value,
}: Pick<InlineProps, "value" | "presets" | "onSelect"> & {
  labels: CustomColor;
  size: InlineSize;
}) => {
  const hex = value && looksLikeHex(value) ? value.toUpperCase() : undefined;
  const selected =
    hex !== undefined &&
    !presets.some((preset) => preset.value.toUpperCase() === hex);
  // A closing popup can stay mounted through the next open. Tie partial
  // edits to an open session so they never carry over to another palette.
  const [input, setInput] = useState<string | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const swatch = selected ? hex : labels.lastValue;
  const initial = swatch ?? hex ?? "000000";
  const close = () => {
    if (input && isShortHex(input)) {
      onSelect?.(expandHex(input));
    }
    setInput(null);
  };
  const change = (raw: string, commit = false) => {
    const inputValue = raw.trim().replace(/^#/u, "").toUpperCase();
    const next =
      commit && isShortHex(inputValue) ? expandHex(inputValue) : inputValue;
    setInput(next);
    if (looksLikeHex(next)) {
      onSelect?.(next);
    }
  };
  return (
    <Popover
      open={input !== null}
      onOpenChange={(next) => {
        if (!next) {
          close();
          return;
        }
        setInput(initial);
        if (swatch && !selected) {
          onSelect?.(swatch);
        }
      }}
    >
      <PopoverTrigger
        ref={trigger}
        aria-label={labels.more}
        aria-pressed={selected}
        className={cn(
          inlineSwatch(size),
          "border-foreground/25 text-muted-foreground",
          selected && "ring-ring ring-2",
        )}
        style={swatch ? { backgroundColor: `#${swatch}` } : undefined}
      >
        {!swatch && (
          <PlusIcon
            aria-hidden="true"
            className={size === "sm" ? "size-3" : "size-5"}
          />
        )}
        {selected && <InlineCheck size={size} cssColor={`#${hex}`} />}
      </PopoverTrigger>
      <PopoverPopup
        ref={popup}
        finalFocus={() => {
          const active = document.activeElement;
          if (active !== document.body && !popup.current?.contains(active)) {
            return false;
          }
          return labels.finalFocus?.current ?? trigger.current ?? true;
        }}
        onKeyDown={(event) => {
          if (
            event.key === "Enter" &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.nativeEvent.isComposing
          ) {
            event.preventDefault();
            event.stopPropagation();
            close();
          }
        }}
        align="end"
        aria-label={labels.more}
        className="w-56"
        data-slot="color-picker-custom-popup"
        padding="sm"
      >
        <CustomColorControls
          labels={labels}
          input={input ?? initial}
          hex={hex ?? initial}
          onChange={change}
        />
      </PopoverPopup>
    </Popover>
  );
};

const InlineColorPicker = ({
  value,
  presets,
  onSelect,
  size = "default",
  custom,
}: InlineProps) => (
  <div
    className={cn("flex items-center", size === "sm" ? "gap-2" : "gap-1")}
    data-slot="color-picker"
  >
    {presets.map((preset) => {
      const cssColor = preset.color ?? `#${preset.value}`;
      const selected = custom
        ? value?.toUpperCase() === preset.value.toUpperCase()
        : value === preset.value;
      return (
        <button
          key={preset.value}
          type="button"
          aria-label={preset.label}
          aria-pressed={selected}
          className={cn(
            inlineSwatch(size),
            selected
              ? "ring-ring border-transparent ring-2"
              : "border-border-subtle",
            !selected &&
              looksLikeHex(preset.value) &&
              isLightHex(preset.value) &&
              "border-border",
            size === "sm" && "border-foreground/25",
          )}
          style={{ backgroundColor: cssColor }}
          onClick={() => onSelect?.(preset.value)}
        >
          {selected && <InlineCheck size={size} cssColor={cssColor} />}
        </button>
      );
    })}
    {custom && (
      <InlineCustomColor
        labels={custom}
        value={value}
        onSelect={onSelect}
        presets={presets}
        size={size}
      />
    )}
  </div>
);
export default InlineColorPicker;
