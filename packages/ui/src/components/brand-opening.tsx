import { useRef, useState } from "react";

import { useExternalSyncEffect } from "../effects/effects";
import { FlutedGlass } from "./fluted-glass";
import { StellaWordmark } from "./stella-wordmark";

type BrandOpeningProps = {
  locale?: string | undefined;
  /** The brand's one sentence, in the reader's language. */
  claim: string;
  /** The first step is on view: the glass slides aside and is gone. */
  leaving: boolean;
  /** The sentence has been on view long enough to read. */
  onOpened: () => void;
};

/** The animations in brand-opening.css whose ends move the opening on: it has
 *  been read, and it has left. */
const WHOLE_OPENING = "opening-whole-length";
const LEAVES = "opening-leaves";

/** The first thing someone sees of stella, once: the glass, the logo and one
 *  sentence, each after the other, and then it opens onto the first step. It
 *  asks for nothing, so it has no button; a press only brings that step
 *  sooner. Fills its positioned parent, a window or a narrow pane. */
export const BrandOpening = ({
  claim,
  locale,
  leaving,
  onOpened,
}: BrandOpeningProps) => {
  const pane = useRef<HTMLDivElement>(null);
  const [gone, setGone] = useState(false);
  // Back from the first step, it is on view again and plays from its start.
  const over = gone && leaving;

  // Whoever presses anything has seen enough.
  useExternalSyncEffect(() => {
    if (over) {
      return undefined;
    }
    const onPress = () => {
      hurry(pane.current);
    };
    // A screen reader's own keys start with one of these.
    const onKey = ({ altKey, ctrlKey, metaKey, shiftKey }: KeyboardEvent) => {
      if (!altKey && !ctrlKey && !metaKey && !shiftKey) {
        onPress();
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("pointerdown", onPress);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("pointerdown", onPress);
    };
  }, [over]);

  if (over) {
    return null;
  }
  return (
    <div
      className="bg-background @container absolute inset-0 z-40 overflow-hidden"
      data-opening={leaving ? "leaving" : "shown"}
      inert={leaving}
      onAnimationEnd={({ animationName }) => {
        if (animationName === WHOLE_OPENING) {
          onOpened();
        } else if (animationName === LEAVES) {
          setGone(true);
        }
      }}
      onAnimationStart={({ animationName }) => {
        if (animationName === WHOLE_OPENING) {
          setGone(false);
        }
      }}
      ref={pane}
    >
      <div
        aria-hidden="true"
        className="bg-muted absolute inset-0"
        data-opening-glass=""
      >
        <FlutedGlass variant="heavy" />
      </div>
      <div
        className="absolute inset-0 flex flex-col items-center justify-center px-6 text-center @lg:px-12"
        data-opening-words=""
      >
        <LogoThroughGlass locale={locale} />
        <h1
          className="mt-6 max-w-3xl text-4xl font-light tracking-tight text-balance @lg:text-6xl"
          data-opening-sentence=""
        >
          {claim}
        </h1>
      </div>
    </div>
  );
};

const HURRIED_RATE = 8;

/** Plays the rest of the opening quickly. */
const hurry = (pane: HTMLElement | null) => {
  const running = (pane?.getAnimations({ subtree: true }) ?? []).filter(
    ({ effect, playState }) =>
      playState === "running" &&
      effect?.getComputedTiming().endTime !== Infinity,
  );
  for (const animation of running) {
    animation.updatePlaybackRate(HURRIED_RATE);
  }
};

/** The ribs of the glass, side by side over the logo. Each throws its slice
 *  by `shift`, in percent of the logo's width; the slices meet as the logo
 *  comes into focus. */
const RIBS = [-4, 3, -2.5, 3.5, -3, 2.5, -4, 3, -3.5, 2, -3, 4].map(
  (shift, rib, { length }) => ({
    shift,
    slice: `inset(-10% ${(1 - (rib + 1) / length) * 100}% -10% ${(rib / length) * 100}%)`,
  }),
);

/** The logo behind fluted glass: sliced by the ribs and out of focus, then
 *  whole. */
const LogoThroughGlass = ({ locale }: Pick<BrandOpeningProps, "locale">) => (
  <div
    className="relative h-12 w-46 @lg:h-16 @lg:w-61"
    data-opening-mark=""
    dir="ltr"
  >
    {RIBS.map(({ shift, slice }) => (
      <div className="absolute inset-0" key={slice} style={{ clipPath: slice }}>
        <div
          className="size-full motion-reduce:hidden"
          data-opening-rib=""
          style={{ translate: `${shift}%` }}
        >
          <StellaWordmark locale={locale} className="size-full" />
        </div>
      </div>
    ))}
    <StellaWordmark
      locale={locale}
      className="absolute inset-0 size-full"
      data-opening-whole=""
    />
  </div>
);
