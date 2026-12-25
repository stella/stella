import type { ReactNode } from "react";

import { FaceLabelPending } from "@stll/ui/control-face";
import { SettingsPanel, SettingsSection } from "@stll/ui/settings";
import { cn } from "@stll/ui/utils";

import { PendingText } from "@/components/pending-text";
import { SettingsFoldPending } from "@/routes/_protected.settings/-components/settings-fold.pending";

/*
 * The organization's AI instructions card, beside its pending phase: the
 * title and quiet line, the editor filling the surface (`min-h-40`, so the
 * editor that loads into it never changes the card's height), then one line
 * with the character count and the actions. The live card fills the slots
 * with the editor and its controls; the pending phase leaves the editor
 * empty and draws a bar on the count.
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
  /** The line that counts the characters, formatted. */
  lengthLine: ReactNode;
  /** Why the text cannot be saved, under the editor. */
  problem?: ReactNode;
  /** The actions at the end of the count's line. */
  children?: ReactNode;
  /** The closed details, or their face. */
  details: ReactNode;
};

/** The instructions card in both phases. */
export const OrganizationInstructionsCardFrame = ({
  lengthLine,
  children,
  descriptionId,
  details,
  editor,
  headingId,
  problem,
}: OrganizationInstructionsCardFrameProps) => (
  <SettingsSection
    description={
      <span id={descriptionId}>
        <PendingText
          barClassName="w-80 max-w-full"
          id="organization.aiInstructions.summary"
        />
      </span>
    }
    title={
      <span id={headingId}>
        <PendingText
          barClassName="w-36"
          id="organization.aiInstructions.title"
        />
      </span>
    }
  >
    <SettingsPanel inset="flush">
      <div
        aria-describedby={descriptionId}
        aria-labelledby={headingId}
        // The editor loads lazily into this box and fills it, so its
        // arrival never changes the card's height.
        className={cn("flex min-h-40 flex-col", INSTRUCTIONS_TEXT_INSET_CLASS)}
        role={editor === undefined ? undefined : "group"}
      >
        {editor}
      </div>
      <div className="flex min-h-11 flex-wrap items-center justify-end gap-2 px-4 pb-2">
        <p className="text-muted-foreground me-auto text-xs tabular-nums">
          {lengthLine}
        </p>
        {children}
      </div>
      {problem !== undefined && <div className="px-4 pb-3">{problem}</div>}
    </SettingsPanel>
    {details}
  </SettingsSection>
);

/** The instructions card while the settings load. */
export const OrganizationInstructionsCardPending = () => (
  <OrganizationInstructionsCardFrame
    details={<SettingsFoldPending />}
    lengthLine={<FaceLabelPending className="w-20" />}
  />
);
