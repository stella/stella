import type { ReactNode, Ref, RefObject } from "react";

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
  ref?: Ref<HTMLElement>;
  /** What the dictation does now; `null` while it has nothing to show. */
  stage: {
    label: string;
    phase: DotScopePhase;
    muted?: boolean | undefined;
  } | null;
  /** Every status the bubble will show. It is then as wide as the longest from
   *  the start; a bubble that fills its window needs none. */
  statuses?: readonly string[];
};

/** What a running dictation looks like. The window under the status icon and
 *  every picture of a dictation draw this one bubble. */
export const DictationBubble = ({
  children,
  className,
  film,
  label,
  loudnessRef,
  ref,
  stage,
  statuses,
}: DictationBubbleProps) => (
  <section
    ref={ref}
    aria-label={label}
    className={cn(
      "bg-background text-foreground rounded-xl border px-3 py-2 shadow-lg",
      className,
    )}
    data-film={film}
  >
    {stage === null ? null : (
      <div className="flex shrink-0 items-center justify-between gap-2">
        <p className="text-muted-foreground grid text-xs font-medium whitespace-nowrap">
          <span className="col-start-1 row-start-1">{stage.label}</span>
          {statuses?.map((status) => (
            <span
              aria-hidden="true"
              className="invisible col-start-1 row-start-1"
              key={status}
            >
              {status}
            </span>
          ))}
        </p>
        <DotScope
          className={cn(
            "min-w-0 shrink",
            film === undefined ? "h-6 w-[174px]" : "h-5 w-[108px]",
          )}
          loudnessRef={loudnessRef}
          muted={stage.muted}
          phase={stage.phase}
        />
      </div>
    )}
    {children}
  </section>
);
