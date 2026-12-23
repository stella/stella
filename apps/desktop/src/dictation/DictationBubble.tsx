import type { ReactNode, RefObject } from "react";

import { cn } from "@stll/ui/utils";

import type { DotScopePhase } from "./dot-scope.logic";
import { DotScope } from "./DotScope";

type DictationBubbleProps = {
  children?: ReactNode;
  className?: string;
  /** The moment of a scripted dictation, for the picture that plays it. */
  film?: string;
  /** Names the bubble for a screen reader. */
  label?: string;
  /** The latest loudness in dBFS. */
  loudnessRef: RefObject<number>;
  /** What the dictation does now; `null` while it has nothing to show. */
  stage: { label: string; phase: DotScopePhase } | null;
};

/** What a running dictation looks like. The window under the status icon and
 *  every picture of a dictation draw this one bubble. */
export const DictationBubble = ({
  children,
  className,
  film,
  label,
  loudnessRef,
  stage,
}: DictationBubbleProps) => (
  <section
    aria-label={label}
    className={cn(
      "bg-background/95 text-foreground rounded-xl border px-3 py-2 shadow-lg backdrop-blur",
      className,
    )}
    data-film={film}
  >
    {stage === null ? null : (
      <div className="flex items-center justify-between gap-2">
        <p className="text-muted-foreground text-xs font-medium">
          {stage.label}
        </p>
        <DotScope
          className="shrink-0"
          loudnessRef={loudnessRef}
          phase={stage.phase}
        />
      </div>
    )}
    {children}
  </section>
);
