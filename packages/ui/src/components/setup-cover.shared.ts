// The contract of the first screen on a narrow surface, shared by its web
// renderer (./setup-cover.tsx, an add-in's pane) and React Native's
// (./setup-cover.native.tsx, a phone). What `conventions-ux` asks of a setup
// screen is required here: a picture, a title, the line that says what the
// person gains, and exactly one main action.

import type { ReactNode } from "react";

import type { SetupAction } from "./setup-screen.shared";

export type SetupCoverContract = {
  /** What the whole cover stands on, such as the sign-in's sky. It fills its
   *  positioned parent. */
  backdrop: ReactNode;
  /** What stays quiet under the main action: other ways in, the terms. */
  children?: ReactNode;
  /** Above the picture: whose screen this is. */
  header: ReactNode;
  /** What went wrong, or changed, right above the action that answers it. It
   *  stands where the reason does: whoever reads it has read the reason. */
  notice?: ReactNode;
  /** The product at work, above the text. */
  picture: ReactNode;
  primary: SetupAction;
  reason: string;
  title: string;
};
