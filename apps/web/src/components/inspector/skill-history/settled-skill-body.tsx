import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { Skeleton } from "@stll/ui/skeleton";
import { cn } from "@stll/ui/utils";

type SettledSkillBodyProps = {
  children: ReactNode;
  /** Whether the editor stands and what may be done with it is known. */
  settled: boolean;
  /** The text on its way, which holds the panel at about its height. */
  text: string;
};

/**
 * Shows the instructions once they and their controls are complete. Until
 * then the editor loads out of sight and the panel keeps the room of the text
 * and of the composer below it, so nothing that docks to the panel's end can
 * stand on its header or move when the text arrives.
 */
export const SettledSkillBody = ({
  children,
  settled,
  text,
}: SettledSkillBodyProps) => {
  const t = useTranslations("common");
  return (
    <>
      {!settled && (
        <div
          className="relative min-h-64 flex-1 overflow-hidden pb-40"
          data-slot="skill-body-pending"
        >
          <span className="sr-only" role="status">
            {t("loading")}
          </span>
          <div
            aria-hidden
            className="invisible px-6 py-4 text-sm leading-relaxed wrap-break-word whitespace-pre-wrap"
          >
            {text}
          </div>
          <div
            aria-hidden
            className="absolute inset-x-6 top-4 flex flex-col gap-3"
          >
            <Skeleton className="h-4 w-2/5" />
            <Skeleton className="h-4 w-4/5" />
            <Skeleton className="h-4 w-3/5" />
          </div>
        </div>
      )}
      <div
        className={cn(
          settled ? "contents" : "invisible absolute inset-0 overflow-hidden",
        )}
        inert={!settled}
      >
        {children}
      </div>
    </>
  );
};
