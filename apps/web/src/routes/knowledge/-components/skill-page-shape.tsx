import type { ReactNode } from "react";

import { SKILL_FILE_NAME } from "@stll/skills/format";
import { BidiText } from "@stll/ui/bidi-text";
import { cn } from "@stll/ui/utils";

/*
 * The boxes a skill's page is made of, shared by the page and its loading view,
 * so what is read lands where its place was held. Nothing here reads a
 * provider: the server paints the loading view before any of them mounts.
 */

/** The page's cards, one under the other. */
export const SKILL_EDITOR_COLUMN_CLASS = "max-w-4xl gap-5 px-6 py-5";

/** One card of the page. */
export const SKILL_EDITOR_CARD_CLASS = "overflow-hidden rounded-xl border";

/** The description's line, first in the instructions' card. */
export const SKILL_DESCRIPTION_CLASS =
  "text-muted-foreground flex border-b px-6 py-3 text-sm leading-relaxed";

/** The skill's controls, on one line. */
export const SKILL_HEADER_CONTROLS_CLASS = "flex min-w-0 items-center gap-1";

/** A phone's top bar has no room for the skill's controls beside its name. */
export const SkillPhoneHeader = ({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) => (
  <div
    className={cn("flex shrink-0 justify-end border-b px-4 py-1.5", className)}
    data-slot="skill-editor-identity"
  >
    {children}
  </div>
);

/** The skill's instructions, named for people and by their file. */
export const SkillInstructionsTitle = ({
  children,
}: {
  children: ReactNode;
}) => (
  <>
    {children}
    <BidiText className="text-muted-foreground font-normal">
      {SKILL_FILE_NAME}
    </BidiText>
  </>
);

type SkillFileCardHeaderProps = {
  /** What can be done with the file, at the end of the line. */
  action: ReactNode;
  children: ReactNode;
};

/** Names the file in the card; the page's own header is the skill's. */
export const SkillFileCardHeader = ({
  action,
  children,
}: SkillFileCardHeaderProps) => (
  <div className="flex min-h-10 items-center gap-2 border-b px-3 py-1">
    <p className="text-foreground flex min-w-0 flex-1 items-baseline gap-2 text-sm font-medium">
      {children}
    </p>
    {action}
  </div>
);
