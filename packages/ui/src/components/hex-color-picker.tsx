/**
 * Hex color picker — saturation/brightness square + hue strip.
 *
 * Adapted from react-colorful (MIT, Copyright 2020 Vlad Shilov).
 * https://github.com/omgovich/react-colorful
 *
 * Changes from upstream:
 * - Trimmed to hex-only (no RGB/HSL/alpha variants)
 * - Dropped React.memo, useMemo, useCallback (React Compiler handles this)
 * - Converted CSS classes to Tailwind
 * - Merged small utility files into one module
 * - Strict TypeScript (no `any`, no enums)
 * - Arrow functions per project conventions
 */

"use client";

import type * as React from "react";
import { useState } from "react";

import { containedEventHandler } from "../hooks/use-contained-handler";

// Types

type HsvColor = { h: number; s: number; v: number };
type RgbColor = { r: number; g: number; b: number };
type Interaction = { left: number; top: number };

/** The picker's accessible names, in the consumer's language. */
type HexColorPickerLabels = {
  /** Names the saturation and brightness area. */
  area: string;
  /** Speaks the area's position, e.g. "Saturation 40%, brightness 80%". */
  areaValue: (value: { brightness: number; saturation: number }) => string;
  /** Names the hue strip. */
  hue: string;
};

type HexColorPickerProps = {
  color: string;
  onChange: (hex: string) => void;
  labels: HexColorPickerLabels;
};

// Math helpers

const clamp = (n: number, min = 0, max = 1) => Math.min(max, Math.max(min, n));

const hexToRgb = (h: string): RgbColor => ({
  r: Number.parseInt(h.slice(0, 2), 16),
  g: Number.parseInt(h.slice(2, 4), 16),
  b: Number.parseInt(h.slice(4, 6), 16),
});

const rgbToHsv = ({ r, g, b }: RgbColor): HsvColor => {
  const max = Math.max(r, g, b);
  const delta = max - Math.min(r, g, b);
  let hh = 0;
  if (delta !== 0) {
    if (max === r) {
      hh = (g - b) / delta;
    } else if (max === g) {
      hh = 2 + (b - r) / delta;
    } else {
      hh = 4 + (r - g) / delta;
    }
  }
  return {
    h: Math.round(60 * (hh < 0 ? hh + 6 : hh)),
    s: Math.round(max ? (delta / max) * 100 : 0),
    v: Math.round((max / 255) * 100),
  };
};

const hexToHsv = (hex: string): HsvColor => rgbToHsv(hexToRgb(hex));

const hsvToRgb = ({ h, s, v }: HsvColor): RgbColor => {
  const hNorm = (h / 360) * 6;
  const sNorm = s / 100;
  const vNorm = v / 100;
  const hFloor = Math.floor(hNorm);
  const bVal = vNorm * (1 - sNorm);
  const cVal = vNorm * (1 - (hNorm - hFloor) * sNorm);
  const dVal = vNorm * (1 - (1 - hNorm + hFloor) * sNorm);
  const mod = hFloor % 6;

  const rLookup = [vNorm, cVal, bVal, bVal, dVal, vNorm];
  const gLookup = [dVal, vNorm, vNorm, cVal, bVal, bVal];
  const bLookup = [bVal, bVal, dVal, vNorm, vNorm, cVal];

  return {
    r: Math.round((rLookup[mod] ?? 0) * 255),
    g: Math.round((gLookup[mod] ?? 0) * 255),
    b: Math.round((bLookup[mod] ?? 0) * 255),
  };
};

const formatHexByte = (n: number): string => {
  const hex = n.toString(16);
  return hex.padStart(2, "0");
};

const rgbToHex = ({ r, g, b }: RgbColor): string =>
  `#${formatHexByte(r)}${formatHexByte(g)}${formatHexByte(b)}`;

const hsvToHex = (hsv: HsvColor): string => rgbToHex(hsvToRgb(hsv));

// Keep the chosen hue when the colour passes through grey or black.
const useColorManipulation = (
  color: string,
  onChange: (hex: string) => void,
): [HsvColor, (params: Partial<HsvColor>) => void] => {
  const [local, setLocal] = useState(() => ({
    color,
    hsv: hexToHsv(color),
  }));

  const hsv = color === local.color ? local.hsv : hexToHsv(color);

  const handleChange = (params: Partial<HsvColor>) => {
    const next = { ...hsv, ...params };
    const hex = hsvToHex(next).slice(1).toUpperCase();
    setLocal({ color: hex, hsv: next });
    if (hex !== color) {
      onChange(hex);
    }
  };

  return [hsv, handleChange];
};

// Interactive — pointer/touch/keyboard interaction engine

const InteractiveArea = ({
  onMove,
  onKey,
  children,
  ...rest
}: {
  onMove: (interaction: Interaction) => void;
  onKey: (offset: Interaction) => void;
  children: React.ReactNode;
  "aria-label": string;
  "aria-valuenow": number;
  "aria-valuetext"?: string;
  "aria-valuemax": number;
  "aria-valuemin": number;
}) => {
  const move = (event: React.PointerEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    onMove({
      left: clamp((event.clientX - rect.left) / rect.width),
      top: clamp((event.clientY - rect.top) / rect.height),
    });
  };
  return (
    <div
      aria-label={rest["aria-label"]}
      aria-valuetext={rest["aria-valuetext"]}
      aria-valuenow={rest["aria-valuenow"]}
      aria-valuemin={rest["aria-valuemin"]}
      aria-valuemax={rest["aria-valuemax"]}
      className="absolute inset-0 touch-none rounded-[inherit] outline-none focus-visible:inset-ring-2 focus-visible:inset-ring-(--color-white)"
      onKeyDown={(event) => {
        const offset = KEY_OFFSETS[event.key];
        if (offset) {
          event.preventDefault();
          onKey(offset);
        }
      }}
      onPointerDown={containedEventHandler(
        (event: React.PointerEvent<HTMLDivElement>) => {
          if (event.button !== 0 || !event.isPrimary) {
            return;
          }
          event.currentTarget.focus();
          event.currentTarget.setPointerCapture(event.pointerId);
          move(event);
        },
      )}
      onPointerMove={containedEventHandler(
        (event: React.PointerEvent<HTMLDivElement>) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            move(event);
          }
        },
      )}
      role="slider"
      tabIndex={0}
    >
      {children}
    </div>
  );
};

const KEY_OFFSETS: Readonly<Record<string, Interaction | undefined>> = {
  ArrowLeft: { left: -0.05, top: 0 },
  ArrowRight: { left: 0.05, top: 0 },
  ArrowUp: { left: 0, top: -0.05 },
  ArrowDown: { left: 0, top: 0.05 },
};

// Pointer — draggable circle

const Pointer = ({
  left,
  top = 0.5,
  color,
}: {
  left: number;
  top?: number;
  color: string;
}) => (
  <div
    className="pointer-events-none absolute z-1 size-7 -translate-1/2 rounded-full border-2 border-(--color-white) shadow-md"
    style={{ top: `${top * 100}%`, left: `${left * 100}%` }}
  >
    <div
      className="absolute inset-0 rounded-full"
      style={{ backgroundColor: color }}
    />
  </div>
);

// Saturation — 2D brightness/saturation square

const Saturation = ({
  hsv,
  labels,
  onChange,
}: {
  hsv: HsvColor;
  labels: HexColorPickerLabels;
  onChange: (params: Partial<HsvColor>) => void;
}) => {
  const handleMove = (interaction: Interaction) => {
    onChange({
      s: interaction.left * 100,
      v: 100 - interaction.top * 100,
    });
  };

  const handleKey = (offset: Interaction) => {
    onChange({
      s: clamp(hsv.s + offset.left * 100, 0, 100),
      v: clamp(hsv.v - offset.top * 100, 0, 100),
    });
  };

  return (
    <div
      className="relative grow rounded-t-lg"
      style={{
        backgroundColor: hsvToHex({
          h: hsv.h,
          s: 100,
          v: 100,
        }),
        backgroundImage:
          "linear-gradient(to top, var(--color-black), transparent), linear-gradient(to right, var(--color-white), transparent)",
      }}
    >
      <InteractiveArea
        aria-label={labels.area}
        aria-valuemax={100}
        aria-valuemin={0}
        aria-valuenow={Math.round(hsv.s)}
        aria-valuetext={labels.areaValue({
          brightness: Math.round(hsv.v),
          saturation: Math.round(hsv.s),
        })}
        onKey={handleKey}
        onMove={handleMove}
      >
        <Pointer
          color={hsvToHex(hsv)}
          left={hsv.s / 100}
          top={1 - hsv.v / 100}
        />
      </InteractiveArea>
    </div>
  );
};

// Hue — horizontal hue strip

const HueStrip = ({
  hue,
  label,
  onChange,
}: {
  hue: number;
  label: string;
  onChange: (params: Partial<HsvColor>) => void;
}) => {
  const handleMove = (interaction: Interaction) => {
    onChange({ h: 360 * interaction.left });
  };

  const handleKey = (offset: Interaction) => {
    onChange({ h: clamp(hue + (offset.left - offset.top) * 360, 0, 360) });
  };

  return (
    <div
      className="relative h-6 rounded-b-lg"
      style={{
        background: `linear-gradient(to right, ${[0, 60, 120, 180, 240, 300, 360].map((h) => hsvToHex({ h, s: 100, v: 100 })).join(", ")})`,
      }}
    >
      <InteractiveArea
        aria-label={label}
        aria-valuemax={360}
        aria-valuemin={0}
        aria-valuenow={Math.round(hue)}
        onKey={handleKey}
        onMove={handleMove}
      >
        <Pointer
          color={hsvToHex({ h: hue, s: 100, v: 100 })}
          left={hue / 360}
        />
      </InteractiveArea>
    </div>
  );
};

const HexColorPicker = ({ color, onChange, labels }: HexColorPickerProps) => {
  const [hsv, updateHsv] = useColorManipulation(color, onChange);

  return (
    <div
      dir="ltr"
      className="relative flex h-36 w-full flex-col overflow-hidden rounded-lg select-none"
    >
      <Saturation hsv={hsv} labels={labels} onChange={updateHsv} />
      <HueStrip hue={hsv.h} label={labels.hue} onChange={updateHsv} />
    </div>
  );
};

export { HexColorPicker, type HexColorPickerLabels };
