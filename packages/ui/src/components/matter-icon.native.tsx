import { LayersIcon } from "lucide-react-native";
import { Text, useColorScheme, View } from "react-native";
import Svg, { Path } from "react-native-svg";
import { graphemeSegments } from "unicode-segmenter/grapheme";
import { useCSSVariable } from "uniwind";

import { resolveMatterColor } from "../lib/matter-colors";
import {
  ALL_MATTERS_STACK,
  MATTER_TILE_DARK_GROUND,
  MATTER_TILE_DARK_GROUND_PERCENT,
  MATTER_TILE_LIGHT_GROUND,
  MATTER_TILE_LIGHT_GROUND_PERCENT,
  type MatterIconContract,
  matterSoftStep,
  matterTileLetter,
  mixMatterTileBackground,
} from "./matter-icon.shared";

/**
 * Every palette option a matter can be painted in, as a class. uniwind keeps
 * only the theme variables some class uses, so naming each option here keeps
 * its colour resolvable from a matter's stored `var(--option-<name>)`.
 */
const MATTER_OPTION_CLASS_NAMES = {
  amber: "accent-option-amber accent-option-amber-soft",
  blue: "accent-option-blue accent-option-blue-soft",
  cyan: "accent-option-cyan accent-option-cyan-soft",
  emerald: "accent-option-emerald accent-option-emerald-soft",
  fuchsia: "accent-option-fuchsia accent-option-fuchsia-soft",
  gray: "accent-option-gray accent-option-gray-soft",
  green: "accent-option-green accent-option-green-soft",
  indigo: "accent-option-indigo accent-option-indigo-soft",
  lime: "accent-option-lime accent-option-lime-soft",
  orange: "accent-option-orange accent-option-orange-soft",
  purple: "accent-option-purple accent-option-purple-soft",
  red: "accent-option-red accent-option-red-soft",
  sky: "accent-option-sky accent-option-sky-soft",
  teal: "accent-option-teal accent-option-teal-soft",
  violet: "accent-option-violet accent-option-violet-soft",
  yellow: "accent-option-yellow accent-option-yellow-soft",
} as const;

const MUTED = "--color-muted-foreground";

/**
 * The theme variable a CSS colour from `resolveMatterColor` names
 * (`var(--option-blue)` is `--color-option-blue`), or null for a literal
 * colour such as a stored hex.
 */
const themeVariable = (css: string): string | null => {
  const option = /^var\(--option-([a-z]+)\)$/u.exec(css)?.[1];
  if (option === undefined) {
    return css.startsWith("var(") ? MUTED : null;
  }
  return option in MATTER_OPTION_CLASS_NAMES
    ? `--color-option-${option}`
    : MUTED;
};

/**
 * A theme variable's value as a colour. `currentColor` stands in only while
 * the theme has not resolved the variable, which a class in this file keeps
 * from happening.
 */
const asColour = (value: string | number | undefined): string =>
  typeof value === "string" ? value : "currentColor";

export type { MatterIdentity } from "./matter-icon.shared";

type MatterIconProps = MatterIconContract & { size?: number | undefined };

export const MatterIcon = (props: MatterIconProps) =>
  "matter" in props ? <MatterTile {...props} /> : <MatterLayers {...props} />;

const MatterTile = ({
  matter,
  locale,
  size = 16,
}: Extract<MatterIconContract, { matter: unknown }> & {
  size?: number | undefined;
}) => {
  const isDark = useColorScheme() === "dark";
  const swatch = resolveMatterColor(matter.id, matter.color);
  const variable = themeVariable(swatch);
  const soft = matterSoftStep(swatch);
  const [resolved, lightGround, darkGround, softStep] = useCSSVariable([
    variable ?? MUTED,
    MATTER_TILE_LIGHT_GROUND,
    MATTER_TILE_DARK_GROUND,
    soft === null ? MUTED : `--color${soft.slice(1)}`,
  ]);
  const mixed = mixMatterTileBackground({
    swatch: variable === null ? swatch : resolved,
    ground: isDark ? darkGround : lightGround,
    groundPercent: isDark
      ? MATTER_TILE_DARK_GROUND_PERCENT
      : MATTER_TILE_LIGHT_GROUND_PERCENT,
  });
  const backgroundColor =
    soft !== null && typeof softStep === "string" ? softStep : mixed;
  const foreground = isDark ? lightGround : darkGround;
  const segments =
    typeof Intl.Segmenter === "function"
      ? new Intl.Segmenter(locale, { granularity: "grapheme" }).segment(
          matter.name,
        )
      : graphemeSegments(matter.name);
  const letter = matterTileLetter(segments, locale);
  return (
    <View
      accessibilityElementsHidden
      className="bg-matter-tile-light dark:bg-matter-tile-dark"
      importantForAccessibility="no-hide-descendants"
      style={{
        alignItems: "center",
        backgroundColor,
        borderRadius: size * (5 / 24),
        height: size,
        justifyContent: "center",
        width: size,
      }}
    >
      {letter === null ? (
        <LayersIcon color={asColour(foreground)} size={size * (14 / 24)} />
      ) : (
        <Text
          allowFontScaling={false}
          className="text-matter-tile-dark dark:text-matter-tile-light"
          style={{
            color: typeof foreground === "string" ? foreground : undefined,
            fontSize: size * (15 / 24),
            fontWeight: "600",
          }}
        >
          {letter}
        </Text>
      )}
    </View>
  );
};

const MatterLayers = ({
  size = 16,
  variant,
}: Extract<MatterIconContract, { variant: unknown }> & {
  size?: number | undefined;
}) => {
  const [muted, ...stack] = useCSSVariable([
    MUTED,
    ...ALL_MATTERS_STACK.map(({ option }) => `--color-option-${option}`),
  ]);
  if (variant === "all") {
    return (
      <Svg
        accessible={false}
        fill="none"
        height={size}
        viewBox="0 0 24 24"
        width={size}
      >
        {ALL_MATTERS_STACK.map(({ d, option }, index) => (
          <Path
            d={d}
            key={option}
            stroke={asColour(stack[index])}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth={2}
          />
        ))}
      </Svg>
    );
  }
  return <LayersIcon accessible={false} color={asColour(muted)} size={size} />;
};
