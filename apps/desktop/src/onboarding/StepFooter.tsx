import { useTranslations } from "use-intl";

import { SetupFooter } from "@stll/ui/setup-screen";
import type { SetupAction } from "@stll/ui/setup-screen";
import { cn } from "@stll/ui/utils";

/** Where a step that sets a feature up one choice per screen is among its
 *  screens. */
export type ScreenProgress = {
  /** Names the screens, such as "Dictation". */
  label: string;
  /** Each screen's name, in order. */
  names: readonly string[];
  position: number;
};

type StepFooterProps = {
  /** Why Back cannot act right now, such as while the step saves. */
  backDisabledReason?: string | undefined;
  onBack?: (() => void) | undefined;
  /** What comes next: every step has exactly one, always in this place;
   *  null only while the step has nothing to go on with yet. */
  primary: SetupAction | null;
  /** The screens of a step with several. */
  screens?: ScreenProgress | undefined;
  /** The way around it, such as Skip. */
  secondary?: SetupAction | null | undefined;
};

/** Back, the dots of a step with several screens, and the step's own
 *  actions: one footer for every setup screen. */
export const StepFooter = ({
  backDisabledReason,
  onBack,
  primary,
  screens,
  secondary,
}: StepFooterProps) => {
  const t = useTranslations("onboarding");
  return (
    <SetupFooter
      back={
        onBack
          ? { label: t("back"), onAct: onBack, waitingFor: backDisabledReason }
          : undefined
      }
      primary={primary}
      secondary={secondary}
    >
      {screens === undefined ? null : <ScreenDots screens={screens} />}
    </SetupFooter>
  );
};

/** One dot per screen, the current one in full ink. */
const ScreenDots = ({
  screens: { label, names, position },
}: {
  screens: ScreenProgress;
}) => {
  const t = useTranslations("onboarding");
  return (
    <nav aria-label={label}>
      <span className="sr-only">
        {t("progress", { current: position + 1, total: names.length })}
      </span>
      <ol className="flex items-center gap-1.5">
        {names.map((name, index) => (
          <li
            aria-current={index === position ? "step" : undefined}
            className={cn(
              "size-1.5 rounded-full",
              index === position ? "bg-foreground" : "bg-muted-foreground/48",
            )}
            data-slot="step"
            key={name}
          >
            <span className="sr-only">{name}</span>
          </li>
        ))}
      </ol>
    </nav>
  );
};
