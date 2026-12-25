import { paletteColorOf } from "../lib/option-color";

export type MatterIdentity = { id: string; color: string | null; name: string };

export type MatterIconContract =
  | { matter: MatterIdentity; locale?: string | undefined }
  | { variant: "none" | "all" };

/**
 * The soft step of a palette colour from `resolveMatterColor`
 * (`var(--option-blue)` is `--option-blue-soft`), or null for a colour picked
 * before the palette existed, which is mixed with a neutral ground instead.
 */
export const matterSoftStep = (swatch: string): string | null => {
  const name = /^var\(--option-([a-z]+)\)$/u.exec(swatch)?.[1];
  return name !== undefined && paletteColorOf(name) !== null
    ? `--option-${name}-soft`
    : null;
};

// These neutral grounds mute the swatch and keep even custom black (light
// mode) or white (dark mode) above AA at the tile's small size.
export const MATTER_TILE_LIGHT_GROUND_PERCENT = 55;
export const MATTER_TILE_DARK_GROUND_PERCENT = 65;
export const MATTER_TILE_LIGHT_GROUND = "--color-matter-tile-light";
export const MATTER_TILE_DARK_GROUND = "--color-matter-tile-dark";

export const matterTileBackground = ({
  swatch,
  ground,
  groundPercent,
}: {
  swatch: string;
  ground: string;
  groundPercent: number;
}) => `color-mix(in srgb, ${swatch}, var(${ground}) ${groundPercent}%)`;

const HEX_DIGITS = "0123456789abcdef";

const hexByte = (pair: string) => {
  const lower = pair.toLowerCase();
  return (
    HEX_DIGITS.indexOf(lower.charAt(0)) * 16 +
    HEX_DIGITS.indexOf(lower.charAt(1))
  );
};

/** Native theme variables are normalized to RGB hex when resolved. */
export const mixMatterTileBackground = ({
  swatch,
  ground,
  groundPercent,
}: {
  swatch: number | string | undefined;
  ground: number | string | undefined;
  groundPercent: number;
}) => {
  if (typeof ground !== "string" || !/^#[0-9a-f]{6}$/iu.test(ground)) {
    return undefined;
  }
  if (typeof swatch !== "string" || !/^#[0-9a-f]{6}$/iu.test(swatch)) {
    return ground;
  }
  const groundWeight = groundPercent / 100;
  const channels = [1, 3, 5].map((offset) => {
    const source = hexByte(swatch.slice(offset, offset + 2));
    const neutral = hexByte(ground.slice(offset, offset + 2));
    const mixed = Math.round(
      source * (1 - groundWeight) + neutral * groundWeight,
    );
    return mixed.toString(16).padStart(2, "0");
  });
  return `#${channels.join("")}`;
};

const LETTER_OR_DIGIT = /[\p{L}\p{Nd}]/u;

export const matterTileLetter = (
  segments: Iterable<{ segment: string }>,
  locale?: string,
) => {
  for (const { segment } of segments) {
    if (LETTER_OR_DIGIT.test(segment)) {
      return segment.toLocaleUpperCase(locale);
    }
  }
  return null;
};

/** The three planes of the "all matters" glyph, top to bottom, in their tints. */
export const ALL_MATTERS_STACK = [
  {
    d: "M12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83z",
    option: "red",
  },
  {
    d: "M2 12a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 12",
    option: "blue",
  },
  {
    d: "M2 17a1 1 0 0 0 .58.91l8.6 3.91a2 2 0 0 0 1.65 0l8.58-3.9A1 1 0 0 0 22 17",
    option: "green",
  },
] as const;
