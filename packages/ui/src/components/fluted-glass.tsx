import { cn } from "../lib/utils";

/** How much of the glass shows. */
const VARIANTS = {
  /** Quiet rays at the edges, clear in the middle where content sits. */
  calm: {
    dark: "opacity-[0.18]",
    light: "opacity-25",
    mask: "linear-gradient(to right, var(--foreground) 0%, var(--foreground) 14%, transparent 43%, transparent 62%, var(--foreground) 88%, var(--foreground) 100%)",
  },
  /** The rays across the whole surface, for a screen that opens or closes
   *  a flow. */
  heavy: { dark: "opacity-40", light: "opacity-64", mask: "none" },
} as const;

export type FlutedGlassVariant = keyof typeof VARIANTS;

/** The rays where the homepage hero draws them. */
const HOME = "translate(0%, 0%) scale(1, 1)";

/** A repeatable share from 0 to 1 for a placement and a salt, so the same
 *  screen always gets the same glass. */
const share = (placement: number, salt: number) => {
  const wave = Math.sin(placement * 12.9898 + salt * 78.233) * 43_758.5453;
  return wave - Math.floor(wave);
};

/** Shifts and stretches the rays; the scale always outgrows the shift, so
 *  no edge of them shows. */
const placementTransform = (placement: number) => {
  if (placement === 0) {
    return HOME;
  }
  const x = (share(placement, 1) - 0.5) * 20;
  const y = (share(placement, 2) - 0.5) * 12;
  const scaleX = 1.3 + share(placement, 3) * 0.5;
  const scaleY = 1.15 + share(placement, 4) * 0.25;
  return `translate(${x.toFixed(2)}%, ${y.toFixed(2)}%) scale(${scaleX.toFixed(3)}, ${scaleY.toFixed(3)})`;
};

type FlutedGlassProps = {
  /** The homepage hero's rays, `hero-dark.svg`. */
  darkSrc: string;
  /** The homepage hero's rays, `hero-light.svg`. */
  lightSrc: string;
  /** Which arrangement of the rays to show: 0 is the homepage's, and any
   *  other number its own. A change glides from one to the next. */
  placement?: number;
  variant?: FlutedGlassVariant;
};

/**
 * The brand's fluted blue glass behind a preview, from the homepage hero's
 * rays. Setup on the web and on the desktop share it; each app serves its
 * own copy of the rays. Fills its positioned parent, which holds `bg-muted`.
 */
export const FlutedGlass = ({
  darkSrc,
  lightSrc,
  placement = 0,
  variant = "calm",
}: FlutedGlassProps) => {
  const { dark, light, mask } = VARIANTS[variant];
  const transform = placementTransform(placement);
  const rays =
    "absolute inset-0 size-full transition-[transform,opacity] duration-1000 ease-out motion-reduce:transition-none";
  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 overflow-hidden"
      style={{ maskImage: mask, WebkitMaskImage: mask }}
    >
      <img
        alt=""
        className={cn(rays, "dark:hidden", light)}
        src={lightSrc}
        style={{ transform }}
      />
      <img
        alt=""
        className={cn(rays, "hidden dark:block", dark)}
        src={darkSrc}
        style={{ transform }}
      />
    </div>
  );
};
