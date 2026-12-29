import type { ReactNode } from "react";

import { SettingsRow } from "@stll/ui/settings";
import { cn } from "@stll/ui/utils";

import { PendingText } from "@/components/pending-text";

/*
 * The organization's AI instructions card, beside its pending phase: the
 * title and quiet line, then the editor filling the surface: about four
 * lines, growing with the text. The box keeps that height while the editor
 * loads into it. A line with the character count and the actions joins under
 * the editor once there is something to say or do. The pending phase leaves
 * the editor empty.
 */

/** The editor's text in line with the section's rows. Under
 *  `markdown-host-inset` the Markdown editor takes the inset over. */
const INSTRUCTIONS_TEXT_INSET_CLASS =
  "markdown-host-inset [--markdown-inset-block-start:0px] [--markdown-inset-inline:1rem]";

type OrganizationInstructionsCardFrameProps = {
  /** Ids that name the editor's group, in the live card. */
  headingId?: string | undefined;
  descriptionId?: string | undefined;
  /** The editor, inside its box. */
  editor?: ReactNode;
  /** The actions and the characters used, while either matters. */
  footer?: ReactNode;
  /** Why the text cannot be saved, under the editor. */
  problem?: ReactNode;
  /** A failed refetch's row. */
  children?: ReactNode;
};

/** The instructions card in both phases. */
export const OrganizationInstructionsCardFrame = ({
  children,
  descriptionId,
  editor,
  footer,
  headingId,
  problem,
}: OrganizationInstructionsCardFrameProps) => (
  <section aria-labelledby={headingId}>
    <span className="sr-only" id={headingId}>
      <PendingText id="organization.aiInstructions.title" />
    </span>
    <p id={descriptionId} className="text-muted-foreground px-4 pb-2 text-sm">
      <PendingText id="organization.aiInstructions.summary" />
    </p>
    <div
      aria-describedby={descriptionId}
      aria-labelledby={headingId}
      // The editor loads lazily into this box and fills it, so its
      // arrival never changes the card's height.
      className={cn("flex min-h-28 flex-col", INSTRUCTIONS_TEXT_INSET_CLASS)}
      role={editor === undefined ? undefined : "group"}
    >
      {editor}
    </div>
    {footer !== undefined && (
      <div className="flex min-h-11 flex-wrap items-center justify-end gap-2 px-4 pb-2">
        {footer}
      </div>
    )}
    {problem !== undefined && <div className="px-4 pb-3">{problem}</div>}
    {children}
  </section>
);

/** The instructions card while the settings load. */
export const OrganizationInstructionsCardPending = () => (
  <SettingsRow title={<PendingText id="organization.aiInstructions.title" />} />
);
