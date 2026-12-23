import { createContext } from "react";

/**
 * How much of the chat the viewer floats over the document:
 *
 * - `active`: the live overlay, with its runtime and its history.
 * - `gated`: the same bar, in the same place, for a reader without an account.
 *   It sends nothing; pressing it asks for the account.
 * - `pending`: the live bar's placeholder, for a member whose chat has not
 *   loaded. It holds the live bar's place and offers nothing.
 * - `deferred`: no bar at all, for a surface that is not offering the chat,
 *   or whose conversation a docked tab on screen already offers.
 */
export const FILE_CHAT_OVERLAY_ACTIVATION = {
  active: "active",
  deferred: "deferred",
  gated: "gated",
  pending: "pending",
} as const;

export type FileChatOverlayActivation =
  (typeof FILE_CHAT_OVERLAY_ACTIVATION)[keyof typeof FILE_CHAT_OVERLAY_ACTIVATION];

// Scoped to one viewer. The first suggestion creates the bar's contents,
// so looking for its DOM node at queue time would miss that first batch.
export const FileReviewBarEntity = createContext<string | null>(null);
