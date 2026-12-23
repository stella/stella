import { useId } from "react";
import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { ScrollArea, ScrollAreaContent } from "@stll/ui/scroll-area";
import { Switch } from "@stll/ui/switch";

/**
 * The pieces every one-choice-per-screen setup step is built from, so
 * Dictation and Activity look and read like the rest of setup: the screen's
 * cards, a switch card, facts, and the line that offers to read again. The
 * title is `SetupHeading` and a choice is `ChoiceGroup` (`@stll/ui`), as on
 * every surface. Where a screen is among the others shows in the footer's
 * dots (`StepFooter`).
 */

/** Above the title of a setup opened on its own after the tour, such as
 *  "New: dictation": what arrived. */
export const IntroductionLabel = ({ children }: { children: ReactNode }) => (
  <p className="text-muted-foreground mb-1.5 text-xs font-medium">{children}</p>
);

/**
 * The screen's cards, scrolling inside the window when they outgrow it.
 * The scroll clips at its edges, and a card draws its edge, its shadow and
 * its focus ring outside its box: the cards sit one inset in from every
 * edge, and the area reaches out by as much, so they line up with the title
 * and still show whole. Where cards wait past an edge, that edge fades.
 */
export const ScreenContent = ({ children }: { children: ReactNode }) => (
  <ScrollArea axis="vertical" className="-mx-1 mt-3 w-auto" scrollFade>
    <ScrollAreaContent className="flex flex-col gap-3 p-1">
      {children}
    </ScrollAreaContent>
  </ScrollArea>
);

/** A switch with its name and what it does, on a card of its own. */
export const SwitchCard = ({
  checked,
  description,
  disabled,
  onChange,
  title,
}: {
  checked: boolean;
  description: string;
  disabled?: boolean;
  onChange: (enabled: boolean) => void;
  title: string;
}) => {
  const id = useId();
  return (
    <div className="bg-card flex items-center justify-between gap-4 rounded-xl border px-4 py-3">
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium" id={`${id}-title`}>
          {title}
        </p>
        <p
          className="text-muted-foreground mt-1 text-sm leading-relaxed text-pretty"
          id={`${id}-description`}
        >
          {description}
        </p>
      </div>
      <Switch
        aria-describedby={`${id}-description`}
        aria-labelledby={`${id}-title`}
        checked={checked}
        disabled={disabled === true}
        onCheckedChange={onChange}
      />
    </div>
  );
};


/** The state could not be read: says so and offers to read again. */
export const Unread = ({ onReload }: { onReload: () => void }) => {
  const t = useTranslations("onboarding");
  return (
    <div className="flex items-center justify-between gap-4">
      <p className="text-destructive-foreground min-w-0 text-sm" role="alert">
        {t("errorLoad")}
      </p>
      <Button className="shrink-0" onClick={onReload} variant="outline">
        {t("tryAgain")}
      </Button>
    </div>
  );
};
