import { createContext, useContext } from "react";
import type { PropsWithChildren } from "react";

import { LayersIcon } from "../icons";
import { resolveMatterColor } from "../lib/matter-colors";
import { cn } from "../lib/utils";
import {
  ALL_MATTERS_STACK,
  MATTER_TILE_DARK_GROUND,
  MATTER_TILE_DARK_GROUND_PERCENT,
  MATTER_TILE_LIGHT_GROUND,
  MATTER_TILE_LIGHT_GROUND_PERCENT,
  type MatterIconContract,
  matterSoftStep,
  matterTileBackground,
  matterTileLetter,
} from "./matter-icon.shared";

export type { MatterIdentity } from "./matter-icon.shared";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const MatterIconLocaleContext = createContext<string | undefined>(undefined);

export const MatterIconLocaleProvider = ({
  children,
  locale,
}: PropsWithChildren<{ locale: string }>) => (
  <MatterIconLocaleContext value={locale}>{children}</MatterIconLocaleContext>
);

export const MatterIcon = (props: MatterIconProps) => {
  const uiLocale = useContext(MatterIconLocaleContext);
  if ("matter" in props) {
    const { matter } = props;
    const locale = props.locale ?? uiLocale;
    const letter = matterTileLetter(graphemes.segment(matter.name), locale);
    const swatch = resolveMatterColor(matter.id, matter.color);
    const lightBackground = matterTileBackground({
      swatch,
      ground: MATTER_TILE_LIGHT_GROUND,
      groundPercent: MATTER_TILE_LIGHT_GROUND_PERCENT,
    });
    const darkBackground = matterTileBackground({
      swatch,
      ground: MATTER_TILE_DARK_GROUND,
      groundPercent: MATTER_TILE_DARK_GROUND_PERCENT,
    });
    const soft = matterSoftStep(swatch);
    return (
      <svg
        aria-hidden="true"
        // Its letter is a picture: a selection across it holds only the name.
        className={cn("size-4 select-none", props.className)}
        data-slot="matter-tile"
        lang={locale}
        style={{
          color: `light-dark(var(${MATTER_TILE_DARK_GROUND}), var(${MATTER_TILE_LIGHT_GROUND}))`,
        }}
        viewBox="0 0 24 24"
      >
        <rect
          fill={
            soft === null
              ? `light-dark(${lightBackground}, ${darkBackground})`
              : `var(${soft})`
          }
          height={24}
          rx={5}
          width={24}
        />
        {letter === null ? (
          <LayersIcon
            className="size-[14px]"
            height={14}
            width={14}
            x={5}
            y={5}
          />
        ) : (
          <text
            dominantBaseline="central"
            fill="currentColor"
            fontSize={15}
            fontWeight={600}
            textAnchor="middle"
            x={12}
            y={12}
          >
            {letter}
          </text>
        )}
      </svg>
    );
  }

  // "All matters": three stacked planes in fixed palette tints (not
  // currentColor), so the affordance reads as "the whole set" rather than any
  // one matter, wherever it appears (picker rows, section headers).
  if (props.variant === "all") {
    return (
      <svg
        aria-hidden="true"
        className={cn(props.className)}
        fill="none"
        viewBox="0 0 24 24"
      >
        {ALL_MATTERS_STACK.map(({ d, option }) => (
          <path
            d={d}
            key={option}
            stroke={`var(--option-${option})`}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="2"
          />
        ))}
      </svg>
    );
  }

  // "No matter" affordance. Deliberately paints no matter colour: the
  // glyph inherits currentColor so it composes with its surroundings
  // (muted picker rows, section headers). Callers add
  // `text-muted-foreground` via className where a muted look is wanted.
  return <LayersIcon aria-hidden="true" className={cn(props.className)} />;
};

type MatterIconProps = { className?: string | undefined } & MatterIconContract;

// Stable component reference for config-driven renderers (the primary nav,
// the onboarding sidebar preview) that store an icon component and render
// it as `<Icon className={...} />`. Paints the muted mono glyph so the
// matters entry reads like its neighbouring nav icons (search, chat,
// contacts) rather than singling itself out with the tri-plane colour;
// a specific matter still gets its colour wherever one is actually named.
export const MattersNavIcon = ({
  className,
}: {
  className?: string | undefined;
}) => <MatterIcon className={className} variant="none" />;
