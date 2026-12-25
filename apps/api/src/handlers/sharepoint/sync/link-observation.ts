/**
 * What a link should record after SharePoint reports on its item. Pure, so a
 * replayed report reaches the state the first one did and then changes
 * nothing.
 */
import { panic } from "better-result";

import {
  SHAREPOINT_FILE_LINK_STATUS,
  SHAREPOINT_LINK_LAST_CHECK,
  type SharepointFileLinkStatus,
  type SharepointLinkLastCheck,
} from "@stll/api-contract/sharepoint";

import {
  ITEM_READ_END,
  type ItemReadEnd,
  REMOTE_OBSERVATION,
  type RemoteItemObservation,
} from "@/api/handlers/sharepoint/sync/remote-item-reader";

/** The link fields an observation is judged against. */
export type ObservedLink = {
  status: SharepointFileLinkStatus;
  /** The item's ETag when the document last took its content. */
  remoteEtag: string;
  remoteCtag: string | null;
  /** The item's address in SharePoint at those tags. */
  webUrl: string;
  /** The newer ETag seen while the link is `remote_ahead` or `pull_failed`. */
  seenEtag: string | null;
};

export const LINK_CHANGE = {
  unchanged: "unchanged",
  ...SHAREPOINT_FILE_LINK_STATUS,
} as const;

/** The write an observation calls for, if any. */
export type LinkChange =
  | { type: typeof LINK_CHANGE.unchanged }
  /** The document holds the item's content, now at these tags and address. */
  | {
      type: typeof LINK_CHANGE.inSync;
      remoteEtag: string;
      remoteCtag: string | null;
      webUrl: string;
    }
  | { type: typeof LINK_CHANGE.remoteAhead; seenEtag: string }
  | { type: typeof LINK_CHANGE.remoteUnavailable }
  | { type: typeof LINK_CHANGE.accessLost };

/** The ETag the conditional read sends: the newest one the link has seen. */
export const knownEtagOf = ({ remoteEtag, seenEtag }: ObservedLink): string =>
  seenEtag ?? remoteEtag;

const UNCHANGED = { type: LINK_CHANGE.unchanged } as const;

export const observeLink = (
  link: ObservedLink,
  observation: RemoteItemObservation,
): LinkChange => {
  switch (observation.type) {
    case REMOTE_OBSERVATION.notModified:
      switch (link.status) {
        // Nothing changed: a newer file seen, pulled or not, keeps waiting.
        case SHAREPOINT_FILE_LINK_STATUS.inSync:
        case SHAREPOINT_FILE_LINK_STATUS.remoteAhead:
        case SHAREPOINT_FILE_LINK_STATUS.pullFailed:
        case SHAREPOINT_FILE_LINK_STATUS.pushBlocked:
        case SHAREPOINT_FILE_LINK_STATUS.pushRefused:
          return UNCHANGED;
        // The item is back, still at the content the document holds.
        case SHAREPOINT_FILE_LINK_STATUS.remoteUnavailable:
        case SHAREPOINT_FILE_LINK_STATUS.accessLost:
          return {
            type: LINK_CHANGE.inSync,
            remoteEtag: link.remoteEtag,
            remoteCtag: link.remoteCtag,
            webUrl: link.webUrl,
          };
        default:
          link.status satisfies never;
          return panic("Unhandled SharePoint link status");
      }
    case REMOTE_OBSERVATION.current:
      return awaitsWrite(link) ? UNCHANGED : observeCurrent(link, observation);
    case REMOTE_OBSERVATION.unavailable:
      return link.status === SHAREPOINT_FILE_LINK_STATUS.remoteUnavailable
        ? UNCHANGED
        : { type: LINK_CHANGE.remoteUnavailable };
    case REMOTE_OBSERVATION.accessLost:
      return link.status === SHAREPOINT_FILE_LINK_STATUS.accessLost
        ? UNCHANGED
        : { type: LINK_CHANGE.accessLost };
    default:
      observation satisfies never;
      return panic("Unhandled SharePoint item observation");
  }
};

type LinkAfterRead = { change: LinkChange; lastCheck: SharepointLinkLastCheck };

/**
 * What a link says after a check, for every way its read can end. A read
 * that saw nothing keeps the status and says the check missed.
 */
export const linkAfterRead = (
  link: ObservedLink,
  read: ItemReadEnd,
): LinkAfterRead => {
  switch (read.type) {
    case ITEM_READ_END.observed:
      return {
        change: observeLink(link, read.observation),
        lastCheck: SHAREPOINT_LINK_LAST_CHECK.read,
      };
    case ITEM_READ_END.failed:
    case ITEM_READ_END.throttled:
    case ITEM_READ_END.connectionRefused:
      return {
        change: UNCHANGED,
        lastCheck: SHAREPOINT_LINK_LAST_CHECK.missed,
      };
    default:
      read satisfies never;
      return panic("Unhandled SharePoint item read");
  }
};

/**
 * What the count of checks in a row that missed says: a background check and
 * one a member asked for both count there.
 */
export const lastCheckOf = (checkFailures: number): SharepointLinkLastCheck =>
  checkFailures === 0
    ? SHAREPOINT_LINK_LAST_CHECK.read
    : SHAREPOINT_LINK_LAST_CHECK.missed;

/**
 * A blocked write holds a newer document version the write path owns: a pull
 * now would bury it under SharePoint's file, so its retry meets the changed
 * file and is refused. A refused write already recorded its conflict, so
 * SharePoint's file is pulled over it and the refused version stays in the
 * document's history. A file that is gone still moves the link, since no
 * write can land on it.
 */
const awaitsWrite = ({ status }: ObservedLink): boolean =>
  status === SHAREPOINT_FILE_LINK_STATUS.pushBlocked;

export const sameContentTag = (stored: string | null, current: string | null) =>
  current !== null && current === stored;

/**
 * The item carries an ETag the link has not seen. With the content tag the
 * document already holds, only the item's metadata changed (a rename, a
 * move): the link stays in sync at the new ETag and address. Without a
 * content tag on either side, the new ETag counts as new content, which the
 * pull then compares by hash.
 */
const observeCurrent = (
  link: ObservedLink,
  {
    eTag,
    cTag,
    webUrl,
  }: Extract<
    RemoteItemObservation,
    { type: typeof REMOTE_OBSERVATION.current }
  >,
): LinkChange =>
  sameContentTag(link.remoteCtag, cTag)
    ? {
        type: LINK_CHANGE.inSync,
        remoteEtag: eTag,
        remoteCtag: cTag,
        webUrl: webUrl ?? link.webUrl,
      }
    : { type: LINK_CHANGE.remoteAhead, seenEtag: eTag };
