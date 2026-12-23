import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { cn } from "@stll/ui/utils";

import { SkillBodyPending } from "@/components/inspector/skill-history/skill-body.pending";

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
        <SkillBodyPending text={text}>
          <span className="sr-only" role="status">
            {t("loading")}
          </span>
        </SkillBodyPending>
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
