import { createContext } from "react";

export const CHAT_SURFACE_PRESENCE = {
  /** On the page: the next send describes what this surface shows. */
  shown: "shown",
  /** Kept mounted after another surface took its place on the page. */
  released: "released",
} as const;

export type ChatSurfacePresence =
  (typeof CHAT_SURFACE_PRESENCE)[keyof typeof CHAT_SURFACE_PRESENCE];

/** Provided by a host that keeps a chat surface mounted off the page. */
export const ChatSurfacePresenceContext = createContext<ChatSurfacePresence>(
  CHAT_SURFACE_PRESENCE.shown,
);
