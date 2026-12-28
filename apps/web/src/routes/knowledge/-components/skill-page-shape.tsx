import type { ReactNode } from "react";

import { BidiText } from "@stll/ui/bidi-text";
import { cn } from "@stll/ui/utils";

/*
 * The boxes a skill's page is made of, shared by the page and its loading view,
 * so what is read lands where its place was held. Nothing here reads a
 * provider: the server paints the loading view before any of them mounts.
 */

/** How wide the page's cards are, and the notices above them. */
export const SKILL_EDITOR_WIDTH_CLASS = "max-w-2xl px-6";

/** The page's cards, one under the other. */
export const SKILL_EDITOR_COLUMN_CLASS = `${SKILL_EDITOR_WIDTH_CLASS} gap-5 py-5`;

/** What the page says of the skill before its text. */
export const SKILL_OVERVIEW_CLASS = `mx-auto flex w-full flex-col gap-8 pt-10 pb-5 ${SKILL_EDITOR_WIDTH_CLASS}`;

/** The skill’s icon over what it does. */
export const SKILL_OVERVIEW_TITLE_CLASS = "flex flex-col gap-4";

/** Reserve the picker's height for readers and while loading. */
export const SKILL_OVERVIEW_ICON_CLASS = "flex h-9 items-center sm:h-8";

/** One card of the page. */
export const SKILL_EDITOR_CARD_CLASS = "overflow-hidden rounded-xl border";

/**
 * The inset the instructions' card gives its description and its text. Under
 * `markdown-host-inset` the Markdown editor takes it over.
 */
export const SKILL_TEXT_INSET_CLASS =
  "markdown-host-inset [--markdown-inset-block-start:0px] [--markdown-inset-inline:0.75rem] sm:[--markdown-inset-block-start:2rem] sm:[--markdown-inset-inline:3rem]";

/** The description's line, first in the instructions' card. */
export const SKILL_DESCRIPTION_CLASS =
  "text-muted-foreground flex border-b px-[var(--markdown-inset-inline)] py-3 text-sm leading-relaxed";

/** The skill's controls, on one line as high as its small buttons. */
export const SKILL_HEADER_CONTROLS_CLASS =
  "flex min-h-8 min-w-0 items-center gap-1 sm:min-h-7";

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

type SkillInstructionsTitleProps = {
  children: ReactNode;
  /** The file's name, or the bar that holds its place. */
  file: ReactNode;
};

/** The skill's instructions, named for people and by their file. */
export const SkillInstructionsTitle = ({
  children,
  file,
}: SkillInstructionsTitleProps) => (
  <>
    {children}
    <BidiText className="text-muted-foreground font-normal">{file}</BidiText>
  </>
);

/** Marks what the skill does, the page's first title. */
export const SKILL_TITLE_SLOT = "skill-title";

/** Marks the name of the file in the card, the first title once one is open. */
export const SKILL_FILE_TITLE_SLOT = "skill-file-title";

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
    {/* Takes the focus only when a part of the page above it has left. */}
    <p
      className="text-foreground flex min-w-0 flex-1 items-baseline gap-2 text-sm font-medium outline-none"
      data-slot={SKILL_FILE_TITLE_SLOT}
      tabIndex={-1}
    >
      {children}
    </p>
    {action}
  </div>
);
