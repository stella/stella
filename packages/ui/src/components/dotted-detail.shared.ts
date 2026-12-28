import type { ReactNode } from "react";

export type DottedDetailContract = {
  /**
   * The words on the page, already translated. They are the button's
   * accessible name, and they state the fact a reader needs to decide: who
   * wrote it, what it costs, what is at risk. Only the detail waits in the
   * card.
   */
  children: ReactNode;
  /** The card's one bold line. */
  title: ReactNode;
  /** One or two short lines under it. */
  detail: ReactNode;
  /** Names the kind of detail on the trigger, for styles and tests. */
  "data-slot"?: string | undefined;
};
