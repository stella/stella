// The pieces of a setup picture that both renderers draw: the web's
// (./setup-stage.tsx) and React Native's (./setup-stage.native.tsx). Setup
// shows the product at work on the brand's glass, so every piece on it is
// solid: a panel that let the rays through would take the text's contrast.

import type { ReactNode } from "react";

/** A solid piece on the glass. */
export const SETUP_SURFACE_CLASS_NAME =
  "bg-background dark:border-border rounded-xl shadow-lg dark:border";

/** The one mark for "this happened": a check on a quiet green round. */
export const SETUP_DONE_MARK_CLASS_NAME =
  "bg-success/16 flex size-8 shrink-0 items-center justify-center rounded-full";

export type SetupSurfaceContract = {
  children?: ReactNode;
  className?: string | undefined;
};

export type SetupDoneContract = {
  className?: string | undefined;
  /** What just happened, in the product's own words. */
  label: string;
};
