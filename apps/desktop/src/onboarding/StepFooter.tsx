import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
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

/** One of the step's actions. It can only be held back with the reason: a
 *  save under way, or an answer only the person can give. */
export type StepAction = {
  label: string;
  onAct: () => void;
  waitingFor?: string | undefined;
};

type StepFooterProps = {
  /** Why Back cannot act right now, such as while the step saves. */
  backDisabledReason?: string | undefined;
  /** A quiet assurance, for whoever looks for one. */
  note?: string | undefined;
  onBack?: (() => void) | undefined;
  /** What comes next: every step has exactly one, always in this place;
   *  null only while the step has nothing to go on with yet. */
  primary: StepAction | null;
  /** The screens of a step with several. */
  screens?: ScreenProgress | undefined;
  /** The way around it, such as Skip. */
  secondary?: StepAction | null | undefined;
};

/** Back, the dots of a step with several screens, and the step's own
 *  actions: one footer for every setup screen. */
export const StepFooter = ({
  backDisabledReason,
  note,
  onBack,
  primary,
  screens,
  secondary,
}: StepFooterProps) => {
  const t = useTranslations("onboarding");
  return (
    <div className="mt-auto flex items-center gap-2 pt-5">
      {onBack ? (
        <Button
          className="-ms-3"
          disabled={backDisabledReason !== undefined}
          disabledReason={backDisabledReason}
          onClick={onBack}
          variant="ghost"
        >
          {t("back")}
        </Button>
      ) : null}
      {note === undefined ? null : (
        <p className="text-muted-foreground text-xs text-pretty">{note}</p>
      )}
      <div className="flex flex-1 items-center justify-center gap-1.5">
        {screens === undefined ? null : <ScreenDots screens={screens} />}
      </div>
      {secondary ? <ActionButton action={secondary} variant="ghost" /> : null}
      {primary === null ? null : (
        <ActionButton action={primary} variant="default" />
      )}
    </div>
  );
};

const ActionButton = ({
  action: { label, onAct, waitingFor },
  variant,
}: {
  action: StepAction;
  variant: "default" | "ghost";
}) => (
  <Button
    data-step-action={variant === "default" ? "primary" : "secondary"}
    disabled={waitingFor !== undefined}
    disabledReason={waitingFor}
    onClick={onAct}
    variant={variant}
  >
    {label}
  </Button>
);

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
