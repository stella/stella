import { useRef, useState } from "react";

import { useTranslations } from "use-intl";

import { BRAND_CLAIM } from "@stll/brand/claim";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { FlutedGlass } from "@stll/ui/fluted-glass";
import { StellaWordmarkLatin } from "@stll/ui/stella-wordmark";

import { useDesktopLanguage } from "../i18n";
import glassDark from "../shared/brand/onboarding-gradient-dark.svg";
import glassLight from "../shared/brand/onboarding-gradient-light.svg";
import "./opening.css";

type OpeningProps = {
  /** The first step is on view: the glass slides aside and is gone. */
  leaving: boolean;
  onContinue: () => void;
};

/** The first thing setup shows: the glass, the logo, one sentence and one
 *  button, each after the other. It explains nothing; the steps do. */
export const Opening = ({ leaving, onContinue }: OpeningProps) => {
  const t = useTranslations("onboarding");
  const language = useDesktopLanguage();
  const pane = useRef<HTMLDivElement>(null);
  const [gone, setGone] = useState(false);

  // Whoever presses anything has seen enough.
  useExternalSyncEffect(() => {
    const onPress = () => {
      hurry(pane.current);
    };
    window.addEventListener("keydown", onPress);
    window.addEventListener("pointerdown", onPress);
    return () => {
      window.removeEventListener("keydown", onPress);
      window.removeEventListener("pointerdown", onPress);
    };
  }, []);

  if (gone) {
    return null;
  }
  return (
    <div
      className="bg-background absolute inset-0 z-40 overflow-hidden"
      data-opening={leaving ? "leaving" : "shown"}
      inert={leaving}
      onTransitionEnd={({ currentTarget, propertyName, target }) => {
        if (target === currentTarget && propertyName === "opacity") {
          setGone(true);
        }
      }}
      ref={pane}
    >
      <div
        aria-hidden="true"
        className="bg-muted absolute inset-0"
        data-opening-glass=""
      >
        <div data-opening-light="" />
        <FlutedGlass
          darkSrc={glassDark}
          lightSrc={glassLight}
          variant="heavy"
        />
      </div>
      <div
        className="absolute inset-0 flex flex-col items-center justify-center px-12 text-center"
        data-opening-words=""
      >
        <LogoThroughGlass />
        <h1
          className="mt-8 max-w-2xl text-4xl font-light tracking-tight text-balance"
          data-opening-sentence=""
        >
          {BRAND_CLAIM[language]}
        </h1>
        <div className="mt-10" data-opening-action="">
          <Button
            data-step-action="primary"
            onClick={() => {
              if (!hurry(pane.current)) {
                onContinue();
              }
            }}
            size="lg"
          >
            {t("continue")}
          </Button>
        </div>
      </div>
    </div>
  );
};

const HURRIED_RATE = 8;

/** Plays the rest of the opening quickly. Answers whether anything was still
 *  to come, so a press meant to skip never also goes on. */
const hurry = (pane: HTMLElement | null) => {
  const running = (pane?.getAnimations({ subtree: true }) ?? []).filter(
    ({ effect, playState }) =>
      playState === "running" &&
      effect?.getComputedTiming().endTime !== Infinity,
  );
  for (const animation of running) {
    animation.updatePlaybackRate(HURRIED_RATE);
  }
  return running.length > 0;
};

/** How far each rib of the glass throws its slice of the logo, in percent of
 *  the logo's width; the slices meet as it comes into focus. */
const RIBS = [-4, 3, -2.5, 3.5, -3, 2.5, -4, 3, -3.5, 2, -3, 4] as const;

/** The logo behind fluted glass: sliced by the ribs and out of focus, then
 *  whole. */
const LogoThroughGlass = () => (
  <div className="relative h-16 w-61" data-opening-mark="" dir="ltr">
    {RIBS.map((shift, rib) => (
      <div
        className="absolute inset-0"
        key={shift}
        style={{
          clipPath: `inset(-10% ${(1 - (rib + 1) / RIBS.length) * 100}% -10% ${(rib / RIBS.length) * 100}%)`,
        }}
      >
        <div
          className="size-full motion-reduce:hidden"
          data-opening-rib=""
          style={{ translate: `${shift}%` }}
        >
          <StellaWordmarkLatin className="size-full" />
        </div>
      </div>
    ))}
    <StellaWordmarkLatin
      className="absolute inset-0 size-full"
      data-opening-whole=""
    />
  </div>
);
