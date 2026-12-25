import { panic } from "better-result";

import { toolUse } from "@/components/catalogue/native-tool-label";
import type { CatalogueDisplayEntry } from "@/lib/knowledge/catalogue-types";

/** The web search is switched on in the chat itself, not named in a message. */
const WEB_SEARCH_SLUG = "web-search";

type AddedEntry = Pick<
  CatalogueDisplayEntry,
  | "binding"
  | "chatSkillId"
  | "enabled"
  | "installedConnectorSlug"
  | "kind"
  | "slug"
>;

/** The services the viewer connected, by slug, as far as they are known. */
export type ConnectedServices =
  | { status: "loading" }
  | { status: "failed"; retry: () => void }
  | { status: "known"; slugs: ReadonlySet<string> };

export type AddedEntryOfferOptions = {
  /** Whether the viewer may start chats; the button itself knows about AI. */
  canChat: boolean;
  /** Whether the viewer may connect services at all. */
  canConnect: boolean;
  /** Whether the server said a chat has every tool this skill needs. */
  chatCanRun: boolean;
  connectedServices: ConnectedServices;
  entry: AddedEntry;
};

export type AddedEntryOffer =
  | { type: "chat" }
  | { type: "connect" }
  | { type: "pending" }
  | { type: "retry"; retry: () => void }
  | { type: "state"; state: "notConnected" | "off" | "on" };

/**
 * What an entry the organization added offers this viewer. The organization
 * adds a service once, but each member signs in to it on their own and a chat
 * reads only the viewer's own connections, so an unconnected service leads to
 * signing in, never to a chat that lacks it.
 */
export const addedEntryOffer = ({
  canChat,
  canConnect,
  chatCanRun,
  connectedServices,
  entry,
}: AddedEntryOfferOptions): AddedEntryOffer => {
  const state = {
    type: "state",
    state: entry.enabled === false ? "off" : "on",
  } as const;
  switch (entry.kind) {
    case "mcp":
      if (connectedServices.status === "loading") {
        return { type: "pending" };
      }
      if (connectedServices.status === "failed") {
        return { type: "retry", retry: connectedServices.retry };
      }
      if (
        !connectedServices.slugs.has(entry.installedConnectorSlug ?? entry.slug)
      ) {
        return canConnect
          ? { type: "connect" }
          : { type: "state", state: "notConnected" };
      }
      return canChat ? { type: "chat" } : state;
    case "skill":
      // A skill kept to a matter or a client runs only in a chat there, and
      // this page opens a chat without a matter.
      return canChat &&
        chatCanRun &&
        entry.chatSkillId !== null &&
        entry.binding === null
        ? { type: "chat" }
        : state;
    case "native-tool":
      return canChat &&
        entry.slug !== WEB_SEARCH_SLUG &&
        toolUse(entry) !== "document"
        ? { type: "chat" }
        : state;
    default:
      return panic(entry.kind satisfies never);
  }
};
