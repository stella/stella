import type {
  ComponentProps,
  ComponentType,
  ReactNode,
  Ref,
  SVGProps,
} from "react";

import { SetupStage } from "@stll/ui/setup-frame";
import { StellaWordmarkLatin } from "@stll/ui/stella-wordmark";
import { cn } from "@stll/ui/utils";

import { ThemeLanguagePickerPending } from "@/components/theme-language-picker.pending";

import { onboardingGlass } from "./onboarding-steps.logic";
import type { OnboardingStep } from "./onboarding-steps.logic";

/** A picture grows with its stage, so it leads on a large screen too. */
export const GROWING_PICTURE_CLASS_NAME =
  "@xl:zoom-125 @2xl:zoom-150 @4xl:zoom-175 @6xl:zoom-210";

/** A picture of one group: in the middle of the stage, or on a phone from its
 *  top and off its lower edge. */
export const OnboardingPicture = ({
  children,
  width = "max-w-100",
}: {
  children: ReactNode;
  width?: string | undefined;
}) => (
  <div className="absolute inset-x-6 top-6 bottom-0 flex flex-col items-center md:inset-y-0 md:justify-center">
    <div
      className={cn(
        "flex w-full flex-col gap-3",
        GROWING_PICTURE_CLASS_NAME,
        width,
      )}
    >
      {children}
    </div>
  </div>
);

type OnboardingLayoutShellProps = {
  children: ReactNode;
  glass: Pick<ComponentProps<typeof SetupStage>, "placement" | "variant">;
  /** First on the screen at every width: where the person is in setup, or on
   *  a screen of its own whose screen it is. */
  header: ReactNode;
  /** The product at work on what the step asks. */
  picture: ReactNode;
  /** What scrolls: the text, and on a phone the picture with it. */
  scrolledRef?: Ref<HTMLDivElement>;
};

const COLUMN_CLASS_NAME = "mx-auto w-full max-w-115";

/**
 * An onboarding step: where the person is, the picture, and the text with its
 * answer, in the order a screen reader hears them. On a wide window the
 * picture stands beside the two others and only the text scrolls, where a step
 * is taller than the window. On a phone the picture scrolls away with the text,
 * so an open keyboard leaves room for the field.
 */
export const OnboardingLayoutShell = ({
  children,
  glass,
  header,
  picture,
  scrolledRef,
}: OnboardingLayoutShellProps) => (
  <div
    className="relative flex h-dvh flex-col overflow-hidden"
    data-slot="onboarding-layout"
  >
    <div className="shrink-0 px-6 pt-[max(--spacing(4),var(--safe-area-top))] pb-3 md:w-1/2 md:px-12 md:pt-[10svh] md:pb-10 lg:px-20">
      <div className={COLUMN_CLASS_NAME}>{header}</div>
    </div>
    {/* A field that gets the focus comes to stand clear of the actions, with
        its label. Without a position of its own, so that on a wide window the
        picture is placed on the page and stays while the text scrolls. */}
    <div
      className="flex min-h-0 flex-1 scroll-pt-12 scroll-pb-24 flex-col overflow-y-auto md:w-1/2"
      ref={scrolledRef}
    >
      <SetupStage
        {...glass}
        className="h-[32svh] shrink-0 md:absolute md:inset-y-0 md:end-0 md:h-auto md:w-1/2"
      >
        {picture}
      </SetupStage>
      <div className="flex shrink-0 grow flex-col px-6 pt-4 [--setup-foot:max(--spacing(6),var(--safe-area-bottom))] md:min-h-0 md:shrink md:basis-0 md:px-12 md:pt-0 md:[--setup-foot:--spacing(10)] lg:px-20">
        <div className={cn(COLUMN_CLASS_NAME, "flex min-h-0 flex-1 flex-col")}>
          {children}
        </div>
      </div>
    </div>
  </div>
);

/** What assistive technology finds as the page, in every one of its states. */
export const SetupMain = ({ children }: { children: ReactNode }) => (
  <main className="min-w-0 flex-1">{children}</main>
);

export type SetupPageShellProps = {
  children: ReactNode;
  /** Which light of the glass the page stands in, as the step of that name. */
  light: OnboardingStep;
  /** Unset while the page loads. */
  picker?: ReactNode;
  picture: ReactNode;
  wordmark?: ComponentType<SVGProps<SVGSVGElement>>;
};

/** A setup page of its own, such as an invitation: with no steps to show, it
 *  says whose page it is, and how it looks and speaks. */
export const SetupPageShell = ({
  children,
  light,
  picker,
  picture,
  wordmark: Wordmark = StellaWordmarkLatin,
}: SetupPageShellProps) => (
  <SetupMain>
    <OnboardingLayoutShell
      glass={onboardingGlass(light)}
      header={
        <div className="flex items-center justify-between gap-3">
          <Wordmark className="text-foreground h-5 w-auto" />
          {picker ?? <ThemeLanguagePickerPending />}
        </div>
      }
      picture={picture}
    >
      {children}
    </OnboardingLayoutShell>
  </SetupMain>
);
